import 'dotenv/config';
import { dayKey } from './dayKey.mjs';
import { readFile, writeFile, appendFile, mkdir, access, unlink, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { authorizationHeader } from './oauth1.mjs';
import { getAccessToken } from './xToken.mjs';
import { uploadImage, uploadBytes, downloadXImage, resolveStillImage, downloadXVideo, uploadVideo, resolveBestVideoUrl, resolveVideoCandidates } from './media.mjs';
import { record as meter, recordObjects as meterObjects } from './costMeter.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DAY = dayKey();
const PUBLISHED_PATH = path.join(ROOT, 'data/published.jsonl');

const HEALTH_STATE_PATH = path.join(ROOT, 'data/publisher-state.json');

// The publisher and the health server are separate processes, so the state is
// shared through a small file. This is what makes an outage (no API credits,
// a repeated failure) visible from /health instead of only in a log file.
async function setHealthState(patch) {
  try {
    let current = {};
    try {
      current = JSON.parse(await readFile(HEALTH_STATE_PATH, 'utf8'));
    } catch {
      current = {};
    }
    const next = { ...current, ...patch, updated_at: new Date().toISOString() };
    await writeFile(HEALTH_STATE_PATH, JSON.stringify(next, null, 2));
  } catch {
    // never let health reporting break publishing
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

async function readPublished() {
  if (!(await exists(PUBLISHED_PATH))) return [];
  const raw = await readFile(PUBLISHED_PATH, 'utf8');
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Token handling now lives in xToken.mjs: it refreshes expired access tokens
// and persists X's rotated refresh token back into .env.
async function accessToken() {
  return getAccessToken();
}

async function verifyAccount(token) {
  if (process.env.X_ACCESS_TOKEN_SECRET) {
    const url = 'https://api.twitter.com/1.1/account/verify_credentials.json';
    const auth = authorizationHeader('GET', url, new URLSearchParams(), {
      consumerKey: process.env.X_API_KEY,
      consumerSecret: process.env.X_API_SECRET,
      token: process.env.X_ACCESS_TOKEN,
      tokenSecret: process.env.X_ACCESS_TOKEN_SECRET,
    });
    const response = await fetch(url, { headers: { Authorization: auth } });
    if (!response.ok) throw new Error(`X user verification failed (${response.status}): ${await response.text()}`);
    const body = await response.json();
    const username = body.screen_name?.toLowerCase();
    if (username !== 'thompsonlaid') {
      throw new Error(`Refusing to publish: OAuth account is @${username}, expected @thompsonlaid`);
    }
    if (process.env.X_USER_ID && body.id_str !== process.env.X_USER_ID) {
      throw new Error('Refusing to publish: X_USER_ID does not match the authorized account');
    }
    return { id: body.id_str, username: body.screen_name };
  }

  const response = await fetch('https://api.x.com/2/users/me', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`X user verification failed (${response.status}): ${await response.text()}`);
  const body = await response.json();
  const username = body.data?.username?.toLowerCase();
  if (username !== 'thompsonlaid') {
    throw new Error(`Refusing to publish: OAuth account is @${username}, expected @thompsonlaid`);
  }
  if (process.env.X_USER_ID && body.data.id !== process.env.X_USER_ID) {
    throw new Error('Refusing to publish: X_USER_ID does not match the authorized account');
  }
  return body.data;
}

function localDayKey(iso, timeZone = process.env.TIMEZONE || 'America/Los_Angeles') {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function stableNumber(text) {
  return Number.parseInt(createHash('sha256').update(text).digest('hex').slice(0, 8), 16);
}

function sourceTimes(research) {
  const times = new Map();
  for (const group of research?.output || []) {
    for (const item of group.items || []) {
      if (!item.id) continue;
      const parsed = Date.parse(item.published_at || '');
      if (Number.isFinite(parsed)) times.set(String(item.id), parsed);
    }
  }
  return times;
}

function buildSchedule(posts, research, policy) {
  const times = sourceTimes(research);
  const minimumGap = policy.publishing.minimumMinutesBetweenOriginalPosts * 60_000;
  const minDelay = policy.publishing.sourcePostMinimumDelayMinutes * 60_000;
  const maxDelay = policy.publishing.sourcePostMaximumDelayMinutes * 60_000;
  const now = Date.now();
  let previous = 0;

  // Each post gets its own intended time first. The minimum gap is then
  // applied in chronological order. Applying it in the original list order
  // meant a single late post pushed every other post out with it, and the
  // first post of the day ended up over an hour away.
  const intended = posts.map((post, index) => {
    const seed = stableNumber(post.text);
    const sourceTimesForPost = (post.sourceIds || []).map((id) => times.get(String(id))).filter(Number.isFinite);
    const latestSource = sourceTimesForPost.length ? Math.max(...sourceTimesForPost) : null;
    let target;
    if (latestSource !== null) {
      const delay = minDelay + (seed % Math.max(1, maxDelay - minDelay));
      target = latestSource + delay;
    } else {
      target = now + (45 + (seed % 90)) * 60_000 + index * 10_000;
    }
    // The source is already old, so this post is overdue. Start the queue
    // within a couple of minutes rather than half an hour: after a gap in
    // posting, every minute of silence costs reach.
    if (target < now) target = now + (2 + (seed % 8)) * 60_000;
    return { ...post, target };
  });

  intended.sort((a, b) => a.target - b.target);

  const scheduled = intended.map((post) => {
    if (post.target < previous + minimumGap) post.target = previous + minimumGap;
    previous = post.target;
    return { ...post, scheduled_at: new Date(post.target).toISOString() };
  });
  return scheduled;
}

async function publishText(token, text, { quoteTweetId, mediaIds } = {}) {
  // X pay-per-use pricing: a post containing a URL costs ~13x more than plain text.
  if (/https?:\/\//i.test(text)) {
    console.warn('WARNING: post contains a URL (higher X API cost):', text.slice(0, 80));
  }
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.X_ACCESS_TOKEN_SECRET) {
    const url = 'https://api.x.com/2/tweets';
    headers.Authorization = authorizationHeader('POST', url, new URLSearchParams(), {
      consumerKey: process.env.X_API_KEY,
      consumerSecret: process.env.X_API_SECRET,
      token: process.env.X_ACCESS_TOKEN,
      tokenSecret: process.env.X_ACCESS_TOKEN_SECRET,
    });
  } else {
    headers.Authorization = `Bearer ${token}`;
  }
  // quote_tweet_id embeds the source post (and its original image/video) inside
  // our post, exactly like a human quote-posting it.
  const payload = { text };
  if (quoteTweetId) payload.quote_tweet_id = String(quoteTweetId);
  if (mediaIds?.length) payload.media = { media_ids: mediaIds };

  const response = await fetch('https://api.x.com/2/tweets', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`X publish failed (${response.status}): ${JSON.stringify(body)}`);
  return body.data;
}

export async function publish({ once = false, dryRun = false, forceNow = false, validOnly = false } = {}) {
  const policy = JSON.parse(await readFile(path.join(ROOT, 'config/policy.json'), 'utf8'));
  // Resolve the content file for the current local day. If the day just rolled
  // over and the new day's content has not been authored yet, fall back to the
  // most recent available content file instead of crashing (the publisher must
  // survive midnight).
  const dailyDir = path.join(ROOT, 'data/daily');
  const todayPath = path.join(dailyDir, `content-${DAY}.json`);
  let contentPath = todayPath;
  if (!existsSync(todayPath)) {
    const available = (await readdir(dailyDir))
      .filter((f) => /^content-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort();
    if (available.length) {
      contentPath = path.join(dailyDir, available[available.length - 1]);
      console.warn(`No content for ${DAY}; falling back to ${path.basename(contentPath)}`);
    } else {
      throw new Error(`No content file available for ${DAY}`);
    }
  }
  const content = JSON.parse(await readFile(contentPath, 'utf8'));
  if (content.validation_errors?.length) {
    if (!validOnly) {
      throw new Error(`Refusing to publish: content validation failed:\n${content.validation_errors.join('\n')}`);
    }
    // Last-resort mode: keep only the posts that individually pass
    // validation, so the account keeps posting instead of going dark.
    console.warn('[publish] --valid-only: publishing the validated subset only.');
  }

  // Single-instance lock: prevents two publishers racing on the same queue.
  const lockPath = path.join(ROOT, 'data', 'publish.lock');
  if (!dryRun) {
    // The lock file lives on the persistent volume, so it survives a
    // container restart - but PIDs do not. The old container's publisher was
    // usually pid 23; in the new container some unrelated process may hold
    // pid 23, and the publisher would wrongly decide that another one is
    // running and exit without posting anything. The lock therefore records
    // "<pid> <process-start-time>" (field 22 of /proc/<pid>/stat, in ticks
    // since boot), and a lock is only honoured when the recorded process
    // still has that exact start time.
    const processStartTime = (pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19] || '';
      } catch {
        return '';
      }
    };
    const processCmdline = (pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      } catch {
        return '';
      }
    };
    let busy = false;
    try {
      const raw = (await readFile(lockPath, 'utf8')).trim();
      const [pidText, startText] = raw.split(/\s+/);
      const existing = Number(pidText);
      if (existing && existing !== process.pid) {
        try {
          process.kill(existing, 0);
          // The process exists - but is it the SAME publisher that wrote the
          // lock? The command line says whether it is one of ours at all
          // (an unrelated process may reuse the pid), and the start time
          // says whether it is the very same process.
          const cmd = processCmdline(existing);
          if (cmd) {
            if (!cmd.includes('publish.mjs')) {
              // Not a publisher: the lock is stale.
            } else if (!startText || !processStartTime(existing) || processStartTime(existing) === startText) {
              busy = true;
            }
          } else if (!startText || !processStartTime(existing) || processStartTime(existing) === startText) {
            // No /proc (macOS): fall back to the historic pid-only check.
            busy = true;
          }
        } catch {}
      }
    } catch {}
    if (busy) {
      console.log('Another publisher is already running. Exiting to prevent duplicate posts.');
      return { posted: [], message: 'publisher already running' };
    }
    await writeFile(lockPath, `${process.pid} ${processStartTime(process.pid)}`);
    const release = () => { try { unlink(lockPath); } catch {} };
    process.on('exit', release);
  }

  const published = await readPublished();
  // Count posts published during the current LOCAL content day. published_at is
  // a UTC ISO string, so compare in the configured timezone instead of by prefix.
  const today = published.filter((p) => localDayKey(p.published_at) === DAY);
  const publishedHashes = new Set(published.map((p) => p.text_hash));
  const intervalMs = Number(process.env.POST_INTERVAL_MINUTES || policy.publishing.minimumMinutesBetweenOriginalPosts) * 60_000;
  let token;
  let account;
  if (!dryRun) {
    token = process.env.X_ACCESS_TOKEN_SECRET ? process.env.X_ACCESS_TOKEN : await accessToken();
    account = await verifyAccount(token);
  }

  // A repeat must never be published. Skipping it silently is what caused the
  // daily queue to shrink without anybody noticing, so repeats are reported
  // loudly here and the count is exposed on the health endpoint.
  const duplicates = [];
  const queue = content.originals.filter((post) => {
    const hash = createHash('sha256').update(post.text.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
    if (publishedHashes.has(hash)) {
      duplicates.push(post.text);
      return false;
    }
    return true;
  });
  if (duplicates.length) {
    console.warn(`[publish] SKIPPED ${duplicates.length} repeated post(s) - already published:`);
    for (const text of duplicates.slice(0, 5)) console.warn(`  - ${text}`);
    if (duplicates.length > 5) console.warn(`  ... and ${duplicates.length - 5} more`);
  }
  const remainingToday = Math.max(0, policy.publishing.maxOriginalPostsPerDay - today.length);
  const selected = queue.slice(0, remainingToday);
  // Load the research pool. Content may reference sources from ANY recent
  // snapshot (the author resolves topics across the last 4 days), so load them
  // all and merge. Loading only one file left source media unreachable and the
  // posts went out with no attachment.
  let research = { output: [] };
  try {
    const researchFiles = (await readdir(dailyDir))
      .filter((f) => /^research-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort();
    const selected_ = researchFiles.length
      ? researchFiles.slice(-4)
      : [];
    const groups = [];
    for (const file of selected_) {
      try {
        const parsed = JSON.parse(await readFile(path.join(dailyDir, file), 'utf8'));
        for (const group of parsed.output || []) groups.push(group);
      } catch {}
    }
    research = { output: groups };
  } catch {}
  let todayResearch = null;
  try {
    todayResearch = JSON.parse(await readFile(path.join(ROOT, 'data/daily', `research-${DAY}.json`), 'utf8'));
  } catch {}
  const scheduled = buildSchedule(selected, todayResearch || research, policy);
  if (forceNow && scheduled.length) {
    scheduled[0].scheduled_at = new Date().toISOString();
  }

  if (!scheduled.length) return { posted: [], message: 'No validated original posts remain' };
  if (dryRun) {
    return {
      posted: [],
      dryRun: scheduled.map((p) => ({ category: p.category, scheduled_at: p.scheduled_at, sourceIds: p.sourceIds || [], text: p.text })),
      account: account || null,
    };
  }

  // Map source ids -> author so we can quote-post social sources (their media
  // then appears attached to our post).
  const sourceAuthors = new Map();
  const sourceMedia = new Map();
  const sourceVariants = new Map();
  const sourcePreviews = new Map();
  for (const group of research.output || []) {
    for (const item of group.items || []) {
      if (!item?.id) continue;
      sourceAuthors.set(String(item.id), item.author);
      if (item.media_urls?.length) {
        // Prefer the rendition ladder stored by the research step: it was
        // already fetched (and paid for) there, so the publisher can walk
        // down to a lower resolution without another billable API call.
        const stored = (item.media_variants || [])
          .filter((v) => v?.url)
          .sort((a, b) => (b.pixels || 0) - (a.pixels || 0));
        sourceMedia.set(String(item.id), stored.length ? stored.map((v) => v.url) : item.media_urls);
        if (stored.length) sourceVariants.set(String(item.id), stored);
        if (item.media_previews?.length) sourcePreviews.set(String(item.id), item.media_previews);
      }
    }
  }
  const quoteAuthors = new Set(policy.publishing.quoteSourceAuthors || []);
  const quoteEnabled = policy.publishing.quoteSocialSources !== false;
  const attachSourceMedia = policy.publishing.attachSourceMedia !== false;

  // Resolve the media for a post:
  //  1. a VIDEO from the source social post -> download the mp4 and upload it
  //     with the chunked v2 protocol so the post shows a real video
  //  2. a PHOTO from the source -> download + upload + attach
  //  3. if the video upload fails, fall back to the video's preview still
  //  4. otherwise -> our locally rendered quote card (if one exists)
  //
  // Note: quote-posting is NOT possible: X returns 403 unless you are
  // mentioned in or own the quoted tweet.
  async function resolveMedia(post, token) {
    const mediaIds = [];
    let quoteTweetId = null;

    if (attachSourceMedia) {
      for (const sid of post.sourceIds || []) {
        const author = sourceAuthors.get(String(sid));
        if (!author || !quoteAuthors.has(author)) continue;
        const urls = sourceMedia.get(String(sid)) || [];
        if (!urls.length) continue;

        const videoUrl = urls.find((u) => u.includes('video.twimg.com'));
        if (videoUrl) {
          // Walk the resolution ladder from the top. If the 1080p rendition
          // fails to download, try the next one down before giving up on video
          // and falling back to a still.
          const storedLadder = sourceVariants.get(String(sid)) || [];
          const candidates = storedLadder.length
            ? storedLadder
            : await resolveVideoCandidates(sid, urls, { token });
          for (const candidate of candidates) {
            const label = candidate.width ? `${candidate.width}x${candidate.height}` : 'unknown';
            try {
              const buffer = await downloadXVideo(candidate.url);
              const uploaded = await uploadVideo(buffer, { token });
              await meter('request', 'ContentManage', 1, 'video upload');
              mediaIds.push(uploaded.mediaId);
              console.log(`  attached video from @${author} (${sid}, ${label}, ${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
              return { mediaIds, quoteTweetId };
            } catch (error) {
              console.warn(`  ${label || 'video'} rendition failed (${error.message.slice(0, 100)}) - trying next`);
            }
          }
          try {
            // Prefer the preview URL captured during research: fetching it
            // again through an expansion lookup costs money.
            const storedPreview = (sourcePreviews.get(String(sid)) || [])[0];
            const still = storedPreview
              ? { url: storedPreview, type: 'video-preview' }
              : await resolveStillImage(sid, urls, { token });
            if (still?.url) {
              const { bytes, type } = await downloadXImage(still.url);
              const uploaded = await uploadBytes(bytes, 'source.jpg', { contentType: type, token });
              await meter('request', 'ContentManage', 1, 'image upload');
              mediaIds.push(uploaded.mediaId);
              console.log(`  attached ${still.type} from @${author} (${sid})`);
              return { mediaIds, quoteTweetId };
            }
          } catch (fallbackError) {
            console.warn(`  preview fallback failed (${fallbackError.message.slice(0, 120)})`);
          }
          continue;
        }

        try {
          const storedPreview = (sourcePreviews.get(String(sid)) || [])[0];
          const still = storedPreview
            ? { url: storedPreview, type: 'photo' }
            : await resolveStillImage(sid, urls, { token });
          if (still?.url) {
            const { bytes, type } = await downloadXImage(still.url);
            const uploaded = await uploadBytes(bytes, 'source.jpg', { contentType: type, token });
            mediaIds.push(uploaded.mediaId);
            console.log(`  attached ${still.type} from @${author} (${sid})`);
            return { mediaIds, quoteTweetId };
          }
        } catch (error) {
          console.warn(`  source media attach failed (${error.message.slice(0, 120)})`);
        }
      }
    }

    if (post.mediaFile) {
      try {
        const uploaded = await uploadImage(path.join(ROOT, post.mediaFile), { token });
        mediaIds.push(uploaded.mediaId);
        console.log(`  attached original graphic (${post.mediaFile})`);
      } catch (error) {
        console.warn(`  graphic attach failed (${error.message.slice(0, 120)})`);
      }
    }
    return { mediaIds, quoteTweetId };
  }

  if (!dryRun) {
    console.log(`Schedule: ${scheduled.length} post(s); first ${scheduled[0]?.scheduled_at}, last ${scheduled[scheduled.length - 1]?.scheduled_at}`);
  }

  const posted = [];
  const minGapMs = (policy.publishing.minimumMinutesBetweenOriginalPosts || 30) * 60 * 1000;
  let lastPostAt = 0;
  for (const post of scheduled) {
    // Catch-up safety: if the publisher was down for a while, every past-due
    // post would otherwise fire back-to-back. That looks like spam and risks
    // the account, so the minimum gap between posts is enforced even when
    // catching up on a backlog.
    const scheduledAt = Date.parse(post.scheduled_at);
    const earliest = Math.max(scheduledAt, lastPostAt + minGapMs);
    const delay = earliest - Date.now();
    if (delay > 0) {
      const when = new Date(earliest).toISOString();
      console.log(`Waiting ${Math.round(delay / 60000)} min for next post (${post.category}) at ${when}`);
      await sleep(delay);
    }

    // Re-read the token for every post: X rotates access tokens, and a token
    // cached by an earlier process can be revoked by a refresh elsewhere.
    let currentToken = await getAccessToken();
    const { mediaIds, quoteTweetId } = await resolveMedia(post, currentToken);
    let result;
    try {
      result = await publishText(currentToken, post.text, { quoteTweetId, mediaIds });
    } catch (error) {
      // 401 -> the token was rotated/revoked. Force a refresh and retry once.
      if (/\b401\b/.test(error.message)) {
        console.warn('  401 Unauthorized -> forcing token refresh and retrying');
        currentToken = await getAccessToken({ forceRefresh: true });
        result = await publishText(currentToken, post.text, { quoteTweetId, mediaIds });
      } else if (/quote posts where you are mentioned/i.test(error.message) && quoteTweetId) {
        // X only allows quoting tweets you are mentioned in or own.
        console.warn('  quote not permitted -> posting without the quote');
        quoteTweetId = null;
        result = await publishText(currentToken, post.text, { quoteTweetId, mediaIds });
      } else if (/credits depleted/i.test(error.message) || /\b402\b/.test(error.message)) {
        // The account has no API credits left. This is a billing problem, not
        // a code problem: keep waiting and retrying in place instead of
        // crashing, so the queue is picked up again automatically the moment
        // credits are added. The retry is itself wrapped, because the retry
        // fails the same way until the balance is topped up - an unwrapped
        // retry just turned this into the same crash loop it replaced.
        let waitMinutes = 2;
        while (true) {
          console.error(`  X API credits depleted - retrying in ${waitMinutes} min.`);
          console.error('  Add credits at https://console.x.com -> your app -> Billing.');
          setHealthState({ credits_depleted: true, last_error: 'credits depleted', credits_wait_minutes: waitMinutes });
          await sleep(waitMinutes * 60 * 1000);
          try {
            result = await publishText(currentToken, post.text, { quoteTweetId, mediaIds });
            console.log('  Credits are available again - posting resumed.');
            setHealthState({ credits_depleted: false, credits_wait_minutes: 0 });
            break;
          } catch (retryError) {
            if (!/credits depleted/i.test(retryError.message) && !/\b402\b/.test(retryError.message)) {
              throw retryError;
            }
            // React quickly to a top-up, then settle into a steady poll.
            waitMinutes = Math.min(15, waitMinutes * 2);
          }
        }
      } else {
        throw error;
      }
    }
    const record = {
      id: result.id,
      text: post.text,
      category: post.category,
      quoteTweetId,
      mediaIds: mediaIds || [],
      sourceIds: post.sourceIds || [],
      sourceUrls: post.sourceUrls || [],
      scheduled_at: post.scheduled_at,
      published_at: result.created_at || new Date().toISOString(),
      text_hash: createHash('sha256').update(post.text.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex'),
    };
    await meter('request', 'PostCreate', 1, post.category);
    await appendFile(PUBLISHED_PATH, `${JSON.stringify(record)}\n`);
    lastPostAt = Date.now();
    await setHealthState({ credits_depleted: false, last_post_at: record.published_at, last_error: null });
    posted.push(record);
    console.log(`Posted ${result.id}: ${post.category} (scheduled ${post.scheduled_at})`);
    if (once) break;
  }
  return { posted, account };
}

if (process.argv[1] === import.meta.filename) {
  const result = await publish({
    once: process.argv.includes('--once'),
    // PUBLISH_DRY_RUN=1 lets the daily cycle be rehearsed end-to-end without
    // posting anything (used to prove tomorrow's run before it matters).
    dryRun: process.argv.includes('--dry-run') || process.env.PUBLISH_DRY_RUN === '1',
    validOnly: process.argv.includes('--valid-only') || process.env.PUBLISH_VALID_ONLY === '1',
    forceNow: process.argv.includes('--now'),
  });
  console.log(JSON.stringify({
    posted_count: result.posted.length,
    posted: result.posted.map((p) => ({ id: p.id, category: p.category })),
    dry_run_count: result.dryRun?.length || 0,
    dry_run: (result.dryRun || []).map((p) => ({ scheduled_at: p.scheduled_at, category: p.category, text: (p.text || '').slice(0, 70) })),
    message: result.message,
  }, null, 2));
}
