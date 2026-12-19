// Media upload for the X API v2.
// POST https://api.x.com/2/media/upload  (multipart/form-data)
//   media: raw file bytes
//   media_category: tweet_image
// Returns {media_id, media_key} which is passed to POST /2/tweets as
// media.media_ids. Image uploads themselves are not billed; only the post is.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getAccessToken } from './xToken.mjs';

export async function uploadImage(filePath, { mediaCategory = 'tweet_image', token } = {}) {
  const bytes = await readFile(filePath);
  return uploadBytes(bytes, path.basename(filePath), { mediaCategory, token });
}

// Download an image hosted by X (pbs.twimg.com) so it can be re-attached to our
// own post. Video media cannot be re-uploaded this way; those posts are
// quote-posted instead so the original video plays inline.
export async function downloadXImage(url) {
  const full = url.includes('pbs.twimg.com/media/') ? `${url.split('?')[0]}?name=orig` : url;
  const response = await fetch(full, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' },
  });
  if (!response.ok) throw new Error(`Image download failed (${response.status}): ${full}`);
  const type = response.headers.get('content-type') || 'image/jpeg';
  return { bytes: Buffer.from(await response.arrayBuffer()), type };
}

export async function uploadBytes(bytes, filename = 'image.jpg', { mediaCategory = 'tweet_image', token, contentType } = {}) {
  const bearer = token || (await getAccessToken());
  const form = new FormData();
  form.append('media_category', mediaCategory);
  form.append('media', new Blob([bytes], { type: contentType || 'image/jpeg' }), filename);

  const response = await fetch('https://api.x.com/2/media/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}` },
    body: form,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`X media upload failed (${response.status}): ${text}`);
  }
  const body = JSON.parse(text);
  const data = body.data || body;
  const mediaId = data.media_id || data.id;
  if (!mediaId) throw new Error(`X media upload returned no media_id: ${text.slice(0, 200)}`);
  return { mediaId: String(mediaId), mediaKey: data.media_key, expiresAt: data.expires_at };
}


// Fetch a tweet's media via the API. X forbids quoting posts you were not
// mentioned in or do not own, so video sources are handled by downloading the
// video's preview image instead of quote-posting.
export async function fetchTweetMedia(tweetId, { token } = {}) {
  const bearer = token || (await getAccessToken());
  const url = `https://api.x.com/2/tweets/${tweetId}`
    + '?expansions=attachments.media_keys&media.fields=type,preview_image_url,url';
  const response = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` } });
  if (!response.ok) return [];
  const body = await response.json();
  return body.includes?.media || [];
}

// The best downloadable still image for a tweet: a photo URL, or the preview
// image of a video.
export async function resolveStillImage(tweetId, mediaUrls, { token } = {}) {
  const direct = (mediaUrls || []).find((u) => u.includes('pbs.twimg.com/media/'));
  if (direct) return { url: direct, type: 'photo' };
  const media = await fetchTweetMedia(tweetId, { token });
  const video = media.find((m) => m.type === 'video' && m.preview_image_url);
  if (video) return { url: video.preview_image_url, type: 'video-preview' };
  const photo = media.find((m) => m.type === 'photo' && m.url);
  if (photo) return { url: photo.url, type: 'photo' };
  return null;
}


// ---------------------------------------------------------------------------
// Video uploads (chunked v2 flow)
// ---------------------------------------------------------------------------

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB (safe for multipart append)

// Download a video hosted on X (video.twimg.com) so it can be re-uploaded as
// our own tweet_video attachment.
//
// 1080p renditions are 20-30 MB and take 30-60 s to fetch, so the transfer is
// streamed straight to disk (never held in memory) and retried with backoff
// against the flaky CDN.
export async function downloadXVideo(url, { attempts = 3, destDir = null } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' },
      });
      if (!response.ok) throw new Error(`Video download failed (${response.status})`);
      if (!response.body) throw new Error('Video download returned no body');

      if (!destDir) {
        return Buffer.from(await response.arrayBuffer());
      }

      const { mkdir, createWriteStream } = await import('node:fs/promises');
      const { createReadStream } = await import('node:fs');
      const { pipeline } = await import('node:stream/promises');
      await mkdir(destDir, { recursive: true });
      const file = path.join(destDir, `video-${Date.now()}.mp4`);
      await pipeline(response.body, createWriteStream(file));
      const { stat } = await import('node:fs/promises');
      const { size } = await stat(file);
      return { path: file, size };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const wait = attempt * 4000;
        console.warn(`  video download attempt ${attempt}/${attempts} failed (${error.message.slice(0, 80)}); retrying in ${wait / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }
  throw lastError;
}

// Upload an mp4 using the v2 chunked protocol:
//   POST /2/media/upload/initialize  -> media_id
//   POST /2/media/upload/{id}/append  -> one request per 4 MB chunk
//   POST /2/media/upload/{id}/finalize
//   GET  /2/media/upload?command=STATUS&media_id=... (until processed)
export async function uploadVideo(source, { token, mediaCategory = 'tweet_video', filename = 'video.mp4' } = {}) {
  const bearer = token || (await getAccessToken());
  const headers = { Authorization: `Bearer ${bearer}` };

  // Accept either a Buffer or a { path, size } descriptor on disk.
  let buffer = source;
  if (source && typeof source === 'object' && source.path) {
    const { readFile } = await import('node:fs/promises');
    buffer = await readFile(source.path);
  }
  if (!buffer?.length) throw new Error('Empty video payload');

  const initResponse = await fetch('https://api.x.com/2/media/upload/initialize', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      media_type: 'video/mp4',
      total_bytes: buffer.length,
      media_category: mediaCategory,
    }),
  });
  const initText = await initResponse.text();
  if (!initResponse.ok) throw new Error(`Video INIT failed (${initResponse.status}): ${initText.slice(0, 200)}`);
  const mediaId = JSON.parse(initText).data.id;

  let segmentIndex = 0;
  for (let offset = 0; offset < buffer.length; offset += CHUNK_SIZE) {
    const chunk = buffer.subarray(offset, Math.min(offset + CHUNK_SIZE, buffer.length));
    const form = new FormData();
    form.append('segment_index', String(segmentIndex));
    form.append('media', new Blob([chunk], { type: 'video/mp4' }), `${filename}.part${segmentIndex}`);
    const appendResponse = await fetch(`https://api.x.com/2/media/upload/${mediaId}/append`, {
      method: 'POST',
      headers,
      body: form,
    });
    if (!appendResponse.ok) {
      throw new Error(`Video APPEND failed (${appendResponse.status}): ${(await appendResponse.text()).slice(0, 200)}`);
    }
    segmentIndex += 1;
  }

  const finalizeResponse = await fetch(`https://api.x.com/2/media/upload/${mediaId}/finalize`, {
    method: 'POST',
    headers,
  });
  const finalizeText = await finalizeResponse.text();
  if (!finalizeResponse.ok) throw new Error(`Video FINALIZE failed (${finalizeResponse.status}): ${finalizeText.slice(0, 200)}`);
  const finalize = JSON.parse(finalizeText);

  // Wait for transcoding to finish; a media_id that is still "pending" is
  // rejected by POST /2/tweets.
  let processing = finalize.data?.processing_info;
  let attempts = 0;
  while (processing && processing.state !== 'succeeded' && processing.state !== 'failed' && attempts < 30) {
    const wait = processing.check_after_secs || 2;
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    const statusResponse = await fetch(`https://api.x.com/2/media/upload?command=STATUS&media_id=${mediaId}`, { headers });
    const statusText = await statusResponse.text();
    if (!statusResponse.ok) throw new Error(`Video STATUS failed (${statusResponse.status}): ${statusText.slice(0, 200)}`);
    processing = JSON.parse(statusText).data?.processing_info;
    attempts += 1;
  }
  if (processing?.state === 'failed') throw new Error('Video processing failed');

  return { mediaId, processingState: processing?.state || 'succeeded' };
}


// ---------------------------------------------------------------------------
// Video quality: pick the highest-resolution variant
// ---------------------------------------------------------------------------

// The scraper only ever captures the 480x270 rendition (the one embedded in
// the tweet HTML). The media object exposes the full ladder under `variants`,
// typically 480x270 / 640x360 / 1280x720 (sometimes 1920x1080).
function resolutionFromUrl(url) {
  const match = url.match(/\/vid\/avc1\/(\d+)x(\d+)\//);
  if (match) return { width: Number(match[1]), height: Number(match[2]) };
  const m3u8 = url.match(/\/avc1\/(\d+)x(\d+)\//);
  if (m3u8) return { width: Number(m3u8[1]), height: Number(m3u8[2]) };
  return { width: 0, height: 0 };
}

// Fetch every downloadable mp4 rendition of a tweet's video, highest first.
export async function fetchVideoVariants(tweetId, { token } = {}) {
  const bearer = token || (await getAccessToken());
  const response = await fetch(
    `https://api.x.com/2/tweets/${tweetId}?expansions=attachments.media_keys&media.fields=type,variants,width,height,duration_ms`,
    { headers: { Authorization: `Bearer ${bearer}` } }
  );
  if (!response.ok) {
    // Do not hide this: a 402 here means the variant lookup is being billed
    // and failed, which is why the publisher silently fell back to a lower
    // quality rendition.
    console.warn(`  variant lookup failed (HTTP ${response.status})`);
    return [];
  }
  const body = await response.json();
  const out = [];
  for (const media of body.includes?.media || []) {
    if (media.type !== 'video') continue;
    for (const variant of media.variants || []) {
      if (!variant.content_type || !variant.content_type.startsWith('video/mp4')) continue;
      const { width, height } = resolutionFromUrl(variant.url);
      out.push({ url: variant.url, width, height, pixels: width * height });
    }
  }
  out.sort((a, b) => b.pixels - a.pixels);
  return out;
}

// Ordered candidate list of mp4 renditions for a source tweet, highest first.
// The scraped URL is appended as a final fallback.
export async function resolveVideoCandidates(tweetId, fallbackUrls = [], { token } = {}) {
  const bearer = token || (await getAccessToken());
  const candidates = [];
  try {
    const variants = await fetchVideoVariants(tweetId, { token: bearer });
    for (const variant of variants) {
      if (!candidates.some((c) => c.url === variant.url)) candidates.push(variant);
    }
    if (variants.length) {
      console.log(`  video ladder: ${variants.map((v) => `${v.width}x${v.height}`).join(', ')}`);
    }
  } catch (error) {
    console.warn(`  variant lookup failed (${error.message.slice(0, 100)})`);
  }
  const scraped = fallbackUrls.find((u) => u.includes('video.twimg.com'));
  if (scraped && !candidates.some((c) => c.url === scraped)) {
    candidates.push({ url: scraped, width: 0, height: 0 });
  }
  return candidates;
}

// Highest-quality mp4 for a source tweet, with the scraped URL as fallback.
export async function resolveBestVideoUrl(tweetId, fallbackUrls = [], { token } = {}) {
  const candidates = await resolveVideoCandidates(tweetId, fallbackUrls, { token });
  const best = candidates[0];
  if (best) console.log(`  using ${best.width ? `${best.width}x${best.height}` : 'scraped rendition'}`);
  return best?.url || null;
}
