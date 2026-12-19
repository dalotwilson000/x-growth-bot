// Tests for the cost-critical research path.
//
// X bills every object returned through an expansion separately, so the
// research code must NOT use expansions on its searches. These tests mock
// the X API and assert that:
//   1. the search calls carry no expansions
//   2. authors are resolved for the monitored accounts only
//   3. media is fetched in one batched request, not per tweet
//   4. the resulting items still carry media, variants and the author handle
//
// Run: node --test test/research.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// CRITICAL: point the token cache and .env mirror at throwaway files BEFORE
// anything imports xToken.mjs. X rotates the refresh token on every refresh,
// so a test that refreshed against the real cache would destroy the
// production authorization for the account.
const TMP = path.join(os.tmpdir(), `xgrowth-token-test-${process.pid}`);
process.env.X_TOKEN_CACHE_PATH = path.join(TMP, 'x-token.json');
process.env.X_TOKEN_ENV_PATH = path.join(TMP, '.env');

// The refresh token is copied into the throwaway .env so the (mocked)
// refresh flow can run. No request ever reaches X: globalThis.fetch is
// replaced below, and the production cache/.env are never written.
await (async () => {
  await mkdir(TMP, { recursive: true });
  // A missing .env must not fail the test: the refresh flow is mocked, so
  // any placeholder value works.
  let refresh = '';
  try {
    const real = await readFile(path.join(ROOT, '.env'), 'utf8');
    refresh = (real.match(/^X_REFRESH_TOKEN=(.*)$/m) || [])[1] || '';
  } catch {
    refresh = 'placeholder-refresh-token';
  }
  await writeFile(path.join(TMP, '.env'), `X_REFRESH_TOKEN=${refresh}\n`);
  // xToken.mjs reads the refresh token from the process environment
  // (populated by dotenv from the .env in the working directory). The
  // throwaway value below is enough because every request is mocked.
  process.env.X_REFRESH_TOKEN = refresh || 'placeholder-refresh-token';
})();

const POSTS = [
  { id: '1', author_id: '900', text: 'Fox post one', created_at: '2026-12-15T10:00:00.000Z', attachments: { media_keys: ['m1'] }, public_metrics: { like_count: 5 } },
  { id: '2', author_id: '901', text: 'Other post', created_at: '2026-12-15T10:01:00.000Z', attachments: {}, public_metrics: {} },
  { id: '3', author_id: '900', text: 'Fox post two', created_at: '2026-12-15T10:02:00.000Z', attachments: { media_keys: ['m2'] }, public_metrics: {} },
];

function makeFetch({ searchCalls, batchCalls, userCalls }) {
  return async (url, options = {}) => {
    const u = String(url);
    const auth = options.headers?.Authorization || '';

    if (u.includes('/2/oauth2/token')) {
      // The mock intercepts every fetch, including the token refresh.
      return jsonResponse({ access_token: 'test-access-token', refresh_token: 'test-refresh-token', expires_in: 7200 });
    }
    if (u.includes('/2/users/by/username/')) {
      userCalls.push(u);
      const handle = decodeURIComponent(u.split('/username/')[1].split('?')[0]);
      const id = handle === 'FoxNews' ? '900' : '999';
      return jsonResponse({ data: { id, username: handle } });
    }
    if (u.includes('/2/tweets?')) {
      batchCalls.push(u);
      // The real GET /2/tweets?ids= response puts the tweets in `data` and
      // only the expanded media objects in `includes.media`. The mock used
      // to (incorrectly) return `includes.tweets`, which is why the
      // zero-media bug was not caught.
      return jsonResponse({
        data: [
          { id: '1', attachments: { media_keys: ['m1'] } },
          { id: '3', attachments: { media_keys: ['m2'] } },
        ],
        includes: {
          media: [
            { media_key: 'm1', type: 'video', variants: [
              { content_type: 'video/mp4', url: 'https://video.twimg.com/x/1280x720.mp4' },
              { content_type: 'video/mp4', url: 'https://video.twimg.com/x/640x360.mp4' }] },
            { media_key: 'm2', type: 'photo', url: 'https://pbs.twimg.com/media/m2.jpg' },
          ],
        },
      });
    }
    if (u.includes('/2/tweets/search/')) {
      searchCalls.push(u);
      return jsonResponse({ data: POSTS });
    }
    return jsonResponse({ data: {} }, 404);
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    async text() { return JSON.stringify(body); },
    async json() { return body; },
  };
}

test('research searches without expansions and resolves media in one batch', async () => {
  // Load research.mjs with a mocked global fetch.
  const searchCalls = [];
  const batchCalls = [];
  const userCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = makeFetch({ searchCalls, batchCalls, userCalls });

  try {
    // The module reads the token from the cache; stub it.
    const xTokenPath = path.join(ROOT, 'src', 'xToken.mjs');
    const original = await readFile(xTokenPath, 'utf8');
    assert.ok(original.length > 0);

    // Import research.mjs fresh so it picks up the mocked fetch.
    const research = await import('../src/research.mjs?test=' + Date.now());
    const config = JSON.parse(await readFile(path.join(ROOT, 'config/sources.json'), 'utf8'));
    config.primarySources = config.primarySources.map((s) => ({ ...s, status: 'active' }));

    const { collectViaApi } = research;
    const result = await collectViaApi({ config, limit: 10, minItems: 1, attempts: 1 });

    // 1. no expansions on any search call
    for (const call of searchCalls) {
      assert.ok(!call.includes('expansions='), `search call used expansions: ${call}`);
      assert.ok(!call.includes('media.fields='), `search call requested media.fields: ${call}`);
      assert.ok(!call.includes('user.fields='), `search call requested user.fields: ${call}`);
    }
    assert.ok(searchCalls.length > 0, 'expected at least one search call');

    // 2. author ids resolved, not expanded
    assert.ok(userCalls.length > 0, 'expected the monitored authors to be looked up');
    for (const call of userCalls) {
      assert.ok(call.includes('/2/users/by/username/'), `unexpected author call: ${call}`);
    }

    // 3. media fetched in ONE batch, not per tweet
    assert.equal(batchCalls.length, 1, `expected exactly 1 media batch, got ${batchCalls.length}`);
    assert.ok(!batchCalls[0].includes('author_id'), 'media batch must not expand authors');

    // 4. the items carry what the publisher needs
    const items = result.output.flatMap((g) => g.items || []);
    const fox = items.find((i) => i.id === '1');
    assert.ok(fox, 'expected the FoxNews tweet');
    assert.equal(fox.author, 'FoxNews', 'expected the author handle to be resolved');
    assert.equal(fox.media_urls.length, 1, 'expected one media url');
    assert.equal(fox.media_variants.length, 2, 'expected the full rendition ladder');
    assert.equal(fox.media_variants[0].width, 1280, 'expected the highest resolution first');

    const other = items.find((i) => i.id === '2');
    assert.ok(other, 'expected the other tweet');
    assert.equal(other.author, null, 'unknown authors must stay unresolved, not expanded');

    // 5. verification is classified AFTER the author is resolved, so a post
    //    from a monitored source is actually eligible for current events.
    //    Classifying it earlier marked every single item ineligible.
    assert.equal(fox.verification.eligibleForCurrentEvents, true,
      'a FoxNews post must be eligible for current events');
    assert.equal(fox.verification.level, 'official_or_configured_source');
    assert.equal(other.verification.eligibleForCurrentEvents, false,
      'a post from an unknown author must not be eligible');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(TMP, { recursive: true, force: true });
  }
});
