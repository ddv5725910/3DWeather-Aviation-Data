import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { expectedNames, makeApi, publish, retryDelay, verifyAssets } from '../scripts/publish-base-release.mjs';

const repo = 'owner/repo';
const tag = 'aviation-base-123-1';
const manifest = { datasetId: tag, releaseBaseUrl: 'https://github.com/owner/repo/releases/download/' + tag + '/',
  assets: { faaAirports: 'faa.js', ourAirports: 'our.js', ourRunways: 'runways.js', navaids: 'navaids.js',
    airspace: { keys: ['a'], template: 'airspace-{key}.js' },
    airportMap: { keys: ['b'], template: 'airport-map-{key}.js' } } };
const response = (status, body, headers) => new Response(status === 204 ? null :
  typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const bytes = Buffer.from('test');
const item = { name: 'faa.js', size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
const release = { id: 1, tag_name: tag, prerelease: true };
const uploaded = { ...item, state: 'uploaded' };

test('uses every manifest asset, rejects duplicate and path-like names', () => {
  assert.deepEqual(expectedNames(manifest), ['airport-map-b.js','airspace-a.js','faa.js','navaids.js','our.js','runways.js']);
  for (const keys of [['a', 'a'], ['../a'], []]) {
    const copy = structuredClone(manifest);
    copy.assets.airspace.keys = keys;
    assert.throws(() => expectedNames(copy));
  }
});

test('honors retry-after, rate-limit reset and secondary fallback; does not retry permissions', () => {
  assert.equal(retryDelay(response(429, '', { 'retry-after': '100' }), '', 0), 100000);
  assert.equal(retryDelay(response(403, '', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '170' }), '', 0, 100000), 71000);
  assert.equal(retryDelay(response(403, ''), 'secondary rate limit', 1), 120000);
  assert.equal(retryDelay(response(403, ''), 'Resource not accessible', 0), null);
});

test('validates name, uploaded status, exact size, and digest when supplied', () => {
  verifyAssets([item], [uploaded]);
  verifyAssets([item], [{...uploaded, digest: null}]);
  for (const actual of [[], [{...uploaded, size: 0}], [{...uploaded, digest: 'bad'}],
    [{...uploaded, state: 'starter'}], [uploaded, uploaded]]) assert.throws(() => verifyAssets([item], actual));
});

test('uploads serially; never returns success with a partial release', async () => {
  let active = 0;
  const observed = [];
  const waits = [];
  const api = {
    findOrCreateRelease: async () => release,
    async upload(_release, candidate) {
      assert.equal(active++, 0);
      await Promise.resolve();
      active--;
      observed.push({ ...candidate, state: 'uploaded' });
    },
    listAssets: async () => observed.slice(0, -1),
  };
  const args = { manifest, readAsset: async () => bytes, api, tag, repo, wait: async delay => waits.push(delay) };
  await assert.rejects(publish(args), /missing or invalid/);
  assert.equal(observed.length, 6);
  assert.deepEqual(waits, Array(6).fill(1500));
  observed.length = 0;
  api.listAssets = async () => observed;
  assert.equal(await publish(args), 6);
});

test('preflights missing local assets and cross-release manifests before release creation', async () => {
  const api = { findOrCreateRelease: async () => assert.fail('should not create a release') };
  const args = { manifest, api, tag, repo, readAsset: async () => Buffer.alloc(0) };
  await assert.rejects(publish(args), /Empty asset/);
  await assert.rejects(publish({...args, tag: 'wrong'}), /target immutable release/);
});

test('retries the observed 403 then verifies the uploaded asset', async () => {
  const replies = [response(403, 'You have exceeded a secondary rate limit'),
    response(200, []), response(201, uploaded)];
  const waits = [];
  const api = makeApi({repo, token: 'dummy', fetcher: async () => replies.shift(), wait: async ms => waits.push(ms), warn() {}});
  await api.upload(release, item, bytes);
  assert.deepEqual(waits, [60000]);
  assert.equal(replies.length, 0);
});

test('recovers the identical upload after an ambiguous network failure', async () => {
  let calls = 0;
  const api = makeApi({repo, token: 'dummy', fetcher: async () => {
    if (++calls === 1) throw new Error('lost response');
    return response(200, [uploaded]);
  }, wait: async () => {}});
  await api.upload(release, item, bytes);
  assert.equal(calls, 2);
});

test('cleans an empty starter after 502 without clobbering a complete asset', async () => {
  const replies = [response(502, 'bad gateway'),
    response(200, [{ ...uploaded, state: 'starter', size: 0, id: 7 }]),
    response(204), response(201, uploaded)];
  const calls = [];
  const api = makeApi({repo, token: 'dummy', fetcher: async (url, options) => {
    calls.push([new URL(url).pathname, options.method]);
    return replies.shift();
  }, wait: async () => {}, warn() {}});
  await api.upload(release, item, bytes);
  assert.deepEqual(calls.map(([,method]) => method), ['POST', undefined, 'DELETE', 'POST']);
  assert.match(calls[2][0], /assets\/7$/);
});

test('lists more than one page and stops at the end', async () => {
  const pages = [Array.from({length: 100}, (_, id) => ({id})), [{id: 100}]];
  const api = makeApi({repo, token: 'dummy', fetcher: async () => response(200, pages.shift())});
  assert.equal((await api.listAssets(release)).length, 101);
});

test('stops on a forbidden upload and on an unreasonably long rate-limit wait', async () => {
  for (const first of [response(403, 'Resource not accessible'), response(429, '', {'retry-after':'999'})]) {
    const api = makeApi({repo, token: 'dummy', fetcher: async () => first, wait: async () => assert.fail('must not wait'), warn() {}});
    await assert.rejects(api.upload(release, item, bytes), /HTTP (403|429)/);
  }
});
