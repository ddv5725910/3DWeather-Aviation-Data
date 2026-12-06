import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';

const MAX_ATTEMPTS = 5;
const WRITE_DELAY_MS = 1500;
const MAX_WAIT_MS = 300_000;

export function expectedNames(manifest) {
  const assets = manifest?.assets;
  const names = ['faaAirports', 'ourAirports', 'ourRunways', 'navaids'].map(key => assets?.[key]);
  for (const key of ['airspace', 'airportMap']) {
    const group = assets?.[key];
    if (!Array.isArray(group?.keys) || group.keys.length === 0 ||
        typeof group.template !== 'string' || !group.template.includes('{key}')) {
      throw new Error('Invalid manifest asset group: ' + key);
    }
    names.push(...group.keys.map(k => group.template.replace('{key}', () => k)));
  }
  if (names.some(n => typeof n !== 'string' || !/^[a-zA-Z0-9_-]+\.js$/.test(n)) ||
      new Set(names).size !== names.length || names.length >= 1000) {
    throw new Error('Invalid or duplicate manifest asset names');
  }
  return names.sort();
}

export function retryDelay(response, detail, attempt, now = Date.now()) {
  const { status, headers } = response;
  const remaining = headers.get('x-ratelimit-remaining');
  const retryAfter = headers.get('retry-after');
  const rateLimited = status === 429 || (status === 403 &&
    (remaining === '0' || retryAfter !== null || /secondary rate limit|abuse detection/i.test(detail)));
  if (!rateLimited && !(status >= 500 && status <= 599)) return null;
  const after = retryAfter === null ? 0 : /^\d+(?:\.\d+)?$/.test(retryAfter)
    ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
  const reset = remaining === '0' && headers.get('x-ratelimit-reset') !== null
    ? Number(headers.get('x-ratelimit-reset')) * 1000 - now + 1000 : 0;
  const exponential = (rateLimited ? 60_000 : 5_000) * 2 ** attempt;
  const fallback = rateLimited && (after > 0 || reset > 0) ? 0 : exponential;
  return Math.max(WRITE_DELAY_MS, Number.isFinite(after) ? after : 0,
    Number.isFinite(reset) ? reset : 0, fallback);
}

export function matches(asset, wanted) {
  return asset?.state === 'uploaded' && asset.name === wanted.name &&
    asset.size === wanted.size && (!asset.digest || asset.digest === wanted.digest);
}

export function verifyAssets(expected, actual) {
  const byName = new Map(actual.map(asset => [asset.name, asset]));
  const invalid = expected.filter(wanted => !matches(byName.get(wanted.name), wanted));
  if (invalid.length) throw new Error('Release assets missing or invalid: ' + invalid.map(a => a.name).join(', '));
  if (byName.size !== expected.length || actual.length !== expected.length) {
    throw new Error('Unexpected or duplicate release assets');
  }
}

export async function publish({ manifest, readAsset, api, tag, repo, wait = sleep }) {
  if (manifest?.datasetId !== tag ||
      manifest.releaseBaseUrl !== 'https://github.com/' + repo + '/releases/download/' + tag + '/') {
    throw new Error('Manifest does not point to the target immutable release');
  }
  const names = expectedNames(manifest);
  // Preflight all local inputs before creating the release.
  const expected = [];
  for (const name of names) {
    const bytes = await readAsset(name);
    if (!bytes.length) throw new Error('Empty asset: ' + name);
    expected.push({ name, size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') });
  }
  const release = await api.findOrCreateRelease(tag);
  for (const item of expected) {
    await wait(WRITE_DELAY_MS);
    await api.upload(release, item, await readAsset(item.name));
  }
  verifyAssets(expected, await api.listAssets(release));
  return expected.length;
}

export function makeApi({ repo, token, commit, fetcher = fetch, wait = sleep, warn = console.warn }) {
  const endpoint = 'https://api.github.com/repos/' + repo;
  async function request(label, url, options = {}, reconcile) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let response;
      try {
        response = await fetcher(url, {
          ...options, redirect: 'error', signal: AbortSignal.timeout(60_000),
          headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token,
            'x-github-api-version': '2022-11-28', ...options.headers },
        });
      } catch (error) {
        if (attempt === MAX_ATTEMPTS - 1) throw new Error(label + ': request failed', { cause: error });
        await wait(5_000 * 2 ** attempt);
        const recovered = await reconcile?.();
        if (recovered) return recovered;
        continue;
      }
      if (response.ok) return response.status === 204 ? true : response.json();
      const detail = await response.text();
      const pause = retryDelay(response, detail, attempt);
      if (pause !== null && attempt < MAX_ATTEMPTS - 1 && pause <= MAX_WAIT_MS) {
        warn(label + ': HTTP ' + response.status + '; retrying after ' + Math.ceil(pause / 1000) + 's');
        await wait(pause);
        const recovered = await reconcile?.();
        if (recovered) return recovered;
        continue;
      }
      const error = new Error(label + ': HTTP ' + response.status + ': ' + detail.slice(0, 250));
      error.status = response.status;
      if (response.status === 422 && reconcile) {
        const recovered = await reconcile();
        if (recovered) return recovered;
      }
      throw error;
    }
  }
  const findRelease = async tag => {
    try {
      return await request('Read release', endpoint + '/releases/tags/' + encodeURIComponent(tag));
    } catch (error) {
      if (error.status !== 404) throw error;
      return null;
    }
  };
  const listAssets = async release => {
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await request('List release assets', endpoint + '/releases/' + release.id + '/assets?per_page=100&page=' + page);
      if (!Array.isArray(rows)) throw new Error('Unexpected release assets response');
      all.push(...rows);
      if (rows.length < 100) return all;
    }
    throw new Error('Release asset pagination limit reached');
  };
  return {
    listAssets,
    async findOrCreateRelease(tag) {
      const release = await findRelease(tag) ?? await request('Create release', endpoint + '/releases', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tag_name: tag, target_commitish: commit, name: 'Aviation base data ' + tag,
          body: 'Immutable FAA and OurAirports base snapshots generated by GitHub Actions.', prerelease: true }),
      }, () => findRelease(tag));
      if (!Number.isSafeInteger(release.id) || release.tag_name !== tag || !release.prerelease) {
        throw new Error('Unexpected target release');
      }
      return release;
    },
    async upload(release, item, bytes) {
      if (bytes.length !== item.size || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== item.digest) {
        throw new Error('Local file changed during publication: ' + item.name);
      }
      const asset = await request('Upload ' + item.name,
        'https://uploads.github.com/repos/' + repo + '/releases/' + release.id + '/assets?name=' + encodeURIComponent(item.name),
        { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes },
        async () => {
          const found = (await listAssets(release)).find(a => a.name === item.name);
          if (!found) return null;
          if (found.state === 'starter' && found.size === 0 && Number.isSafeInteger(found.id)) {
            // GitHub may leave an empty starter asset after a 502.
            await wait(WRITE_DELAY_MS);
            try {
              await request('Remove incomplete upload', endpoint + '/releases/assets/' + found.id, { method: 'DELETE' });
            } catch (error) {
              if (error.status !== 404) throw error;
            }
            await wait(WRITE_DELAY_MS);
            return null;
          }
          if (!matches(found, item)) throw new Error('Non-matching asset in attempt-specific release: ' + item.name);
          return found;
        });
      if (!matches(asset, item)) throw new Error('GitHub returned unexpected asset metadata: ' + item.name);
    },
  };
}

async function main() {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_SHA: commit, TAG: tag } = process.env;
  if (!token || !/^[a-f0-9]{40}$/.test(commit ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^aviation-base-\d+-\d+$/.test(tag ?? '')) {
    throw new Error('Missing or invalid release configuration');
  }
  const dir = resolve(process.argv[2] ?? 'dist/base');
  const readAsset = name => readFile(resolve(dir, name));
  const sandbox = {};
  runInNewContext(await readAsset('aviation-base-manifest.js').then(b => b.toString('utf8')), sandbox, { timeout: 1000 });
  const count = await publish({ manifest: sandbox.AVIATION_BASE_MANIFEST, readAsset,
    api: makeApi({ repo, token, commit }), tag, repo });
  console.log('Verified ' + count + ' immutable release assets for ' + tag);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
