import 'dotenv/config';
import { dayKey } from './dayKey.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const DAY = dayKey();
const MIN_SEARCH_GAP_MS = 12_000;

export async function runAgentReach(args, timeout = 90_000) {
  const { stdout } = await execFileAsync('agent-reach', args, {
    timeout,
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export function normalizeItems(payload) {
  return (payload.items || []).map((item) => {
    const raw = item.raw || {};
    const author = item.author || raw.author || null;
    const text = item.text || raw.text || '';
    return {
      id: raw.id || item.url?.match(/status\/(\d+)/)?.[1] || null,
      author,
      url: item.url || raw.url || null,
      published_at: item.published_at || raw.created_at || null,
      text,
      likes: Number(raw.likes || 0),
      views: Number(raw.views || 0),
      has_media: Boolean(raw.has_media),
      media_urls: raw.media_urls || [],
    };
  });
}

export function classifyVerification(item, config) {
  const official = new Set(
    [...config.officialVerificationAccounts, ...config.primarySources.filter((s) => s.status === 'active').map((s) => s.handle)]
  );
  if (!item.author) return { level: 'unverified', eligibleForCurrentEvents: false };
  if (official.has(item.author)) {
    return { level: 'official_or_configured_source', eligibleForCurrentEvents: true };
  }
  return { level: 'attribution_only', eligibleForCurrentEvents: false };
}

// ---------------------------------------------------------------------------
// X API backend (server-friendly: no local browser session required)
// ---------------------------------------------------------------------------

import { record, recordObjects } from './costMeter.mjs';

const API_SEARCH = 'https://api.x.com/2/tweets/search/recent';
const API_LOOKUP = 'https://api.x.com/2/tweets/search/all';

// X bills every object returned through an expansion separately, at the
// standard rate for that resource: a post costs $0.005, a USER costs $0.01,
// media $0.005. Searching with `expansions=attachments.media_keys,author_id`
// turned every 30-result search into 30 posts + 30 users + N media objects,
// which is what burned the balance.
//
// The search therefore asks for NO expansions: the tweets stay in `data` and
// are covered by the single request charge. The media and the authors are
// then resolved in two small batched calls for only the handful of tweets
// that are actually going to be used.
async function apiSearch(query, { token, limit = 30, api = 'recent' }) {
  const base = api === 'all' ? API_LOOKUP : API_SEARCH;
  const params = new URLSearchParams({
    query,
    max_results: String(Math.min(Math.max(limit, 10), 100)),
    'tweet.fields': 'created_at,author_id,attachments,public_metrics',
  });
  const response = await fetch(`${base}?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`X search failed (${response.status}): ${body.slice(0, 160)}`);
  }
  const body = await response.json();
  await record('request', 'Read', 1, `search ${api}: ${query.slice(0, 40)}`);
  const mediaByKey = new Map((body.includes?.media || []).map((m) => [m.media_key, m]));

  const items = (body.data || []).map((tweet) => {
    const mediaUrls = [];
    // The full rendition ladder is kept so the publisher can walk down to a
    // lower resolution if the top one fails to download, WITHOUT making
    // another (billable) API call for the variant list.
    const mediaVariants = [];
    for (const key of tweet.attachments?.media_keys || []) {
      const media = mediaByKey.get(key);
      if (!media) continue;
      // Prefer the highest-resolution mp4 rendition so the publisher can
      // attach a full-HD video without a second lookup.
      const variants = (media.variants || [])
        .filter((v) => (v.content_type || '').startsWith('video/mp4'))
        .map((v) => ({ url: v.url, width: resolutionWidth(v.url), height: resolutionHeight(v.url), pixels: resolutionPixels(v.url) }))
        .sort((a, b) => b.pixels - a.pixels);
      if (variants.length) {
        mediaUrls.push(variants[0].url);
        mediaVariants.push(...variants);
      } else if (media.url) mediaUrls.push(media.url);
      else if (media.preview_image_url) mediaUrls.push(media.preview_image_url);
    }
    return {
      id: tweet.id,
      author: null,   // resolved later, in one batched lookup
      authorId: tweet.author_id || null,
      attachmentsMediaKeys: tweet.attachments?.media_keys || [],
      url: `https://x.com/i/status/${tweet.id}`,
      published_at: tweet.created_at || null,
      text: tweet.text || '',
      likes: Number(tweet.public_metrics?.like_count || 0),
      views: Number(tweet.public_metrics?.impression_count || 0),
      has_media: mediaUrls.length > 0,
      media_urls: mediaUrls,
      media_variants: mediaVariants,
    };
  });
  return { items, nextToken: body.meta?.next_token || null };
}

function resolutionSize(url) {
  const match = String(url || '').match(/\/(\d+)x(\d+)\./);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : { width: 0, height: 0 };
}
function resolutionWidth(url) { return resolutionSize(url).width; }
function resolutionHeight(url) { return resolutionSize(url).height; }

function resolutionPixels(url) {
  const match = String(url).match(/\/avc1\/(\d+)x(\d+)\//);
  return match ? Number(match[1]) * Number(match[2]) : 0;
}

// Collect via the official X API. This needs only the OAuth token, so it runs
// on any always-on host with no local browser session.
// Resolve the author handles for the monitored accounts only.
//
// The publisher only ever attaches media for a small allowlist of accounts,
// so there is no reason to expand the author of every tweet in the pool: one
// lookup per monitored account per run is enough to map author_id -> handle,
// and everything else can stay unknown.
async function resolveMonitoredAuthors(config, { token }) {
  const primary = (config.primarySources || [])
    .filter((s) => s.status === 'active')
    .map((s) => s.handle);
  // The official verification accounts are resolved as well, otherwise their
  // tweets come back with author=null and can never be treated as eligible
  // sources (breaking-news posts need two eligible sources).
  const official = (config.officialVerificationAccounts || []).filter(Boolean);
  const handles = [...new Set([...primary, ...official])];
  const map = new Map();
  for (const handle of handles) {
    try {
      const response = await fetch(
        `https://api.x.com/2/users/by/username/${encodeURIComponent(handle)}?user.fields=username`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) continue;
      const body = await response.json();
      await record('request', 'Read', 1, `author lookup ${handle}`);
      if (body.data?.id) map.set(String(body.data.id), body.data.username || handle);
    } catch {
      // a missing author mapping is not fatal
    }
  }
  console.log(`[research] resolved ${map.size} author id(s): ${[...map.values()].join(', ')}`);
  return map;
}

// Fetch the media (and the full rendition ladder) for a bounded set of tweets
// in ONE request. Expanding 15 tweets costs 15 posts + their media, which is
// cents rather than dollars - but it is still billed, so the set is kept
// small and limited to the accounts whose media may be attached.
async function resolveMedia(tweetIds, { token }) {
  const mediaByTweet = new Map();
  if (!tweetIds.length) return mediaByTweet;

  const wanted = tweetIds.slice(0, 100);
  const params = new URLSearchParams({
    ids: wanted.join(','),
    expansions: 'attachments.media_keys',
    'media.fields': 'type,variants,width,height,url,preview_image_url',
    'tweet.fields': 'attachments',
  });
  const response = await fetch(`https://api.x.com/2/tweets?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    console.warn(`  media lookup failed (HTTP ${response.status})`);
    return mediaByTweet;
  }
  const body = await response.json();
  await record('request', 'Read', 1, 'media batch');
  // GET /2/tweets?ids=... returns the tweets in `data`; only the expanded
  // media objects live in `includes.media`. Reading `includes.tweets`
  // (which never exists here) silently resolved zero media.
  const expandedTweets = body.data || body.includes?.tweets || [];
  const expandedMedia = body.includes?.media || [];
  await recordObjects('event', 'Post', expandedTweets.length, 'media batch expansion');
  await recordObjects('event', 'User', 0, 'no author expansion');
  await recordObjects('event', 'Media', expandedMedia.length, 'media batch expansion');
  const mediaByKey = new Map(expandedMedia.map((m) => [m.media_key, m]));
  for (const tweet of expandedTweets) {
    const urls = [];
    const variants = [];
    const previews = [];
    for (const key of tweet.attachments?.media_keys || []) {
      const media = mediaByKey.get(key);
      if (!media) continue;
      const ladder = (media.variants || [])
        .filter((v) => (v.content_type || '').startsWith('video/mp4'))
        .map((v) => ({ url: v.url, width: resolutionWidth(v.url), height: resolutionHeight(v.url), pixels: resolutionPixels(v.url) }))
        .sort((a, b) => b.pixels - a.pixels);
      if (ladder.length) {
        urls.push(ladder[0].url);
        variants.push(...ladder);
      } else if (media.url) urls.push(media.url);
      else if (media.preview_image_url) urls.push(media.preview_image_url);
      // The preview still is stored too, so the publisher can fall back to it
      // without paying for an expansion lookup.
      if (media.preview_image_url) previews.push(media.preview_image_url);
      else if (media.type === 'photo' && media.url) previews.push(media.url);
    }
    mediaByTweet.set(String(tweet.id), { media_urls: urls, media_variants: variants, media_previews: previews });
  }
  console.log(`  media resolved for ${mediaByTweet.size}/${wanted.length} tweet(s) in 1 request`);
  return mediaByTweet;
}

export async function collectViaApi({ config, limit = 30, minItems = 40, attempts = 3 } = {}) {
  const { getAccessToken } = await import('./xToken.mjs');

  const queries = [
    ...config.searchQueries,
    ...config.primarySources.filter((s) => s.status === 'active').map((s) => `from:${s.handle}`),
  ];

  // A transient network failure used to produce an EMPTY research file for
  // the whole day, which silently degraded the content to recycled sources.
  // Now a thin result is treated as a failure and retried with a backoff.
  let output = [];
  let errors = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    output = [];
    errors = [];
    let token;
    try {
      token = await getAccessToken();
    } catch (error) {
      errors.push({ query: '*', error: `token unavailable: ${error.message}` });
      console.warn(`[research] attempt ${attempt}/${attempts}: token unavailable (${error.message.slice(0, 80)})`);
    }

    if (token) {
      for (const query of queries) {
        try {
          const { items } = await apiSearch(query, { token, limit });
          output.push({
            query,
            captured_at: new Date().toISOString(),
            // Verification is classified LATER, once the author ids have
            // been resolved. Classifying here marked every item ineligible
            // because item.author is still null at this point.
            items: items.map((item) => ({ ...item, query })),
          });
        } catch (error) {
          errors.push({ query, error: error.message });
        }
        // Respect the X rate limit (300 req / 15 min on this app).
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
    }

    const itemCount = output.reduce((sum, group) => sum + (group.items?.length || 0), 0);
    if (itemCount >= minItems) {
      if (attempt > 1) console.log(`[research] recovered on attempt ${attempt}: ${itemCount} items`);

      // Resolve authors and media in two batched calls rather than expanding
      // every tweet. This is the difference between a few cents and several
      // dollars per run.
      const allItems = output.flatMap((group) => group.items || []);
      const authorMap = await resolveMonitoredAuthors(config, { token });
      for (const item of allItems) {
        if (item.authorId && authorMap.has(String(item.authorId))) {
          item.author = authorMap.get(String(item.authorId));
        }
        // Now that the author is known, classify the item properly.
        item.verification = classifyVerification(item, config);
      }

      const monitored = new Set((config.primarySources || [])
        .filter((s) => s.status === 'active')
        .map((s) => s.handle));
      const mediaTargets = allItems
        .filter((item) => item.author && monitored.has(item.author) && (item.attachmentsMediaKeys || []).length)
        .map((item) => item.id);
      // keep it bounded: only the most recent candidates per account
      const bounded = [];
      const perAccount = new Map();
      for (const item of allItems.filter((i) => mediaTargets.includes(i.id))) {
        const count = perAccount.get(item.author) || 0;
        if (count < 8) { bounded.push(item.id); perAccount.set(item.author, count + 1); }
      }
      const mediaMap = await resolveMedia(bounded, { token });
      for (const item of allItems) {
        const resolved = mediaMap.get(String(item.id));
        if (resolved) {
          item.media_urls = resolved.media_urls;
          item.media_variants = resolved.media_variants;
          item.media_previews = resolved.media_previews || [];
          item.has_media = resolved.media_urls.length > 0;
        }
      }
      break;
    }

    // A depleted credit balance is a billing problem, not a transient one.
    // Retrying it just burns time: fail fast with a clear message instead.
    const billingIssue = errors.some((e) => /credits depleted|\b402\b/i.test(e.error || ''));
    if (billingIssue) {
      console.error('[research] X API credits are depleted - add credits at https://console.x.com -> your app -> Billing.');
      break;
    }
    console.warn(`[research] attempt ${attempt}/${attempts} returned only ${itemCount} items (need ${minItems})`);
    if (attempt < attempts) {
      const wait = attempt * 60 * 1000;
      console.log(`[research] retrying in ${wait / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  const itemCount = output.reduce((sum, group) => sum + (group.items?.length || 0), 0);
  if (itemCount < minItems) {
    console.error(`[research] WARNING: only ${itemCount} items collected. The day's content will rely on older research.`);
  }
  return { output, errors };
}

export async function collect({ refresh = false } = {}) {
  const config = JSON.parse(await readFile(path.join(ROOT, 'config/sources.json'), 'utf8'));
  await mkdir(path.join(ROOT, 'data/daily'), { recursive: true });
  const output = [];
  const errors = [];

  // Prefer the API backend: it works on a server and needs no browser session.
  if (process.env.RESEARCH_BACKEND !== 'agent-reach') {
    try {
      const api = await collectViaApi({ config });
      if (api.output.length) {
        output.push(...api.output);
        errors.push(...api.errors);
      } else {
        errors.push({ query: '*', error: 'API research returned nothing; falling back to agent-reach' });
      }
    } catch (error) {
      errors.push({ query: '*', error: `API research failed: ${error.message}` });
    }
    if (output.length) return mergeIntoSnapshot({ config, output, errors });
  }

  for (const query of config.searchQueries) {
    if (!refresh && output.some((r) => r.query === query)) continue;
    try {
      const payload = await runAgentReach(['twitter', 'search', query, '--limit', '30']);
      if (!payload.ok) throw new Error(payload.error?.message || 'agent-reach search failed');
      const items = normalizeItems(payload).map((item) => ({
        ...item,
        query,
        verification: classifyVerification(item, config),
      }));
      output.push({ query, captured_at: new Date().toISOString(), items });
    } catch (error) {
      errors.push({ query, error: error.message });
    }
    await new Promise((resolve) => setTimeout(resolve, MIN_SEARCH_GAP_MS));
  }

  for (const source of config.primarySources.filter((s) => s.status === 'active')) {
    const query = `from:${source.handle}`;
    try {
      const payload = await runAgentReach(['twitter', 'tweets', source.handle, '--limit', '30']);
      if (!payload.ok) throw new Error(payload.error?.message || 'agent-reach tweets failed');
      const items = normalizeItems(payload).map((item) => ({
        ...item,
        query,
        verification: classifyVerification(item, config),
      }));
      output.push({ query, captured_at: new Date().toISOString(), items });
    } catch (error) {
      errors.push({ query, error: error.message });
    }
    await new Promise((resolve) => setTimeout(resolve, MIN_SEARCH_GAP_MS));
  }

  return mergeIntoSnapshot({ config, output, errors });
}

// Merge with any existing snapshot for the same day so a later run never
// discards sources that are still needed for attribution (older posts age
// out of the live queries).
async function mergeIntoSnapshot({ config, output, errors }) {
  const reportPath = path.join(ROOT, 'data/daily', `research-${DAY}.json`);
  let merged = { date: DAY, target: config.targetAccount, output: [], errors: [] };
  try {
    const existing = JSON.parse(await readFile(reportPath, 'utf8'));
    if (existing?.output?.length) merged = existing;
  } catch {}

  const byQuery = new Map(merged.output.map((group) => [group.query, group]));
  for (const group of output) {
    const prior = byQuery.get(group.query);
    if (!prior) {
      byQuery.set(group.query, group);
      continue;
    }
    const seen = new Set((prior.items || []).map((i) => String(i.id || i.url)));
    const fresh = (group.items || []).filter((i) => !seen.has(String(i.id || i.url)));
    prior.items = [...(prior.items || []), ...fresh];
    prior.captured_at = group.captured_at;
  }
  merged.output = [...byQuery.values()];
  merged.errors = [...(merged.errors || []), ...errors];

  await writeFile(reportPath, JSON.stringify(merged, null, 2));
  const report = merged;
  return { reportPath, report };
}

if (process.argv[1] === import.meta.filename) {
  const result = await collect({ refresh: process.argv.includes('--refresh') });
  console.log(JSON.stringify({
    report: result.reportPath,
    queries: result.report.output.length,
    items: result.report.output.reduce((n, r) => n + r.items.length, 0),
    errors: result.report.errors,
  }, null, 2));
}
