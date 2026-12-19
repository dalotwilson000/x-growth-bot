import 'dotenv/config';
import { dayKey } from './dayKey.mjs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const DAY = dayKey();

function shingles(text, size = 5) {
  const tokens = String(text).toLowerCase().replace(/https?:\/\/\S+/g, ' ').match(/[a-z0-9']+/g) || [];
  if (tokens.length < size) return new Set(tokens.length ? [tokens.join(' ')] : []);
  const result = new Set();
  for (let i = 0; i <= tokens.length - size; i++) result.add(tokens.slice(i, i + size).join(' '));
  return result;
}

export function similarity(a, b) {
  const aa = shingles(a);
  const bb = shingles(b);
  if (!aa.size || !bb.size) return 0;
  let overlap = 0;
  for (const phrase of aa) if (bb.has(phrase)) overlap++;
  return overlap / Math.min(aa.size, bb.size);
}

function hash(text) {
  return createHash('sha256').update(text.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
}

function sourcePool(research) {
  const seen = new Set();
  const pool = [];
  for (const group of research.output || []) {
    for (const item of group.items || []) {
      if (!item.text || !item.url || seen.has(item.id || item.url)) continue;
      seen.add(item.id || item.url);
      pool.push({
        id: item.id,
        author: item.author,
        url: item.url,
        text: item.text,
        published_at: item.published_at,
        likes: item.likes || 0,
        verification: item.verification,
      });
    }
  }
  return pool;
}

export function validate(originals, replies, policy, sources) {
  const errors = [];
  const seenHashes = new Set();
  const sourceById = new Map(sources.map((s) => [String(s.id), s]));
  const categoryCounts = {};

  if (originals.length !== policy.dailyOriginals) {
    errors.push(`Expected ${policy.dailyOriginals} original posts, received ${originals.length}`);
  }
  if (replies.length !== policy.dailyReplyDrafts) {
    errors.push(`Expected ${policy.dailyReplyDrafts} reply drafts, received ${replies.length}`);
  }

  for (const post of originals) {
    categoryCounts[post.category] = (categoryCounts[post.category] || 0) + 1;
    if (!post.text?.trim()) errors.push('Original post has empty text');
    if ([...(post.text || '')].length > policy.publishing.maxCharacters) {
      errors.push(`Original post exceeds ${policy.publishing.maxCharacters} characters: ${post.text}`);
    }
    const digest = hash(post.text || '');
    if (seenHashes.has(digest)) errors.push(`Duplicate original post: ${post.text}`);
    seenHashes.add(digest);

    if (post.category === 'faith' && !post.text?.trim().endsWith('?')) {
      errors.push(`Faith post must end with a question: ${post.text}`);
    }
    if (['trump', 'breaking', 'human_trafficking'].includes(post.category)) {
      const sourceIds = post.sourceIds || [];
      // An evergreen post makes no current-event claim, so it does not need a
      // source. It is only acceptable if its text contains no time-sensitive
      // marker - otherwise it is an unsourced news claim and must be rejected.
      const CURRENT_EVENT_MARKERS = [
        '\btoday\b', '\byesterday\b', '\bthis week\b', '\bthis morning\b',
        '\bthis afternoon\b', '\btonight\b', '\blast night\b', '\bjust (?:announced|signed|said|reported)\b',
        '\bbreaking\b', '\bjust in\b', '\brecently\b', '\bthis (?:month|year|week)\b',
        '\baccording to\b', '\breported\b', '\bannounced\b', '\bconfirmed\b',
        '\bthe president (?:said|signed|announced)\b', '\bthis administration\b',
      ];
      const text_lower = (post.text || '').toLowerCase();
      const hasMarker = CURRENT_EVENT_MARKERS.some((re) => new RegExp(re, 'i').test(text_lower));
      const isEvergreen = post.sourceMatch === 'evergreen' && !hasMarker;
      if (!sourceIds.length && !isEvergreen) {
        errors.push(`Current-event post has no sourceIds: ${post.text}`);
      }
      const selected = sourceIds.map((id) => sourceById.get(String(id))).filter(Boolean);
      if (selected.length !== sourceIds.length) errors.push(`Post references an unknown source: ${post.text}`);

      // SUPPORT CHECK: the cited source must actually contain the claim's
      // key terms. A loosely-matched source (the author script's "relaxed"
      // fallback) can otherwise attach an unrelated article to a specific
      // claim, which is misattribution.
      if (selected.length) {
        const STOP = new Set([
          'the', 'and', 'for', 'that', 'this', 'with', 'from', 'has', 'was', 'were', 'are', 'you',
          'your', 'they', 'their', 'there', 'here', 'what', 'when', 'which', 'while', 'about', 'into',
          'than', 'then', 'them', 'these', 'those', 'over', 'under', 'just', 'like', 'some', 'more',
          'most', 'much', 'very', 'will', 'would', 'could', 'should', 'can', 'not', 'but', 'all',
          'who', 'why', 'how', 'its', 'his', 'her', 'our', 'out', 'own', 'said', 'says', 'say',
        ]);
        const contentWords = (post.text || '')
          .toLowerCase()
          .match(/[a-z]{4,}/g) || [];
        const distinctive = [...new Set(contentWords)].filter((w) => !STOP.has(w));
        const sourceText = selected.map((s) => `${s.text || ''} ${s.author || ''}`.toLowerCase()).join(' ');
        const supported = distinctive.some(
          (word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(sourceText)
        );
        if (!supported && distinctive.length >= 3) {
          errors.push(`Cited source does not support the post's claims: ${post.text}`);
        }
      }
      if (selected.some((s) => !s.verification?.eligibleForCurrentEvents)) {
        errors.push(`Post uses a source that is not eligible for current-event claims: ${post.text}`);
      }
      if (post.category === 'breaking' && selected.length < policy.publishing.minimumIndependentSourcesForBreakingNews) {
        // An evergreen post asserts no breaking news, so the two-source rule
        // does not apply to it.
        if (!isEvergreen) {
          errors.push(`Breaking post needs at least ${policy.publishing.minimumIndependentSourcesForBreakingNews} eligible sources: ${post.text}`);
        }
      }
    }
    for (const source of sources) {
      if (similarity(post.text || '', source.text) > policy.publishing.maximumSourceSimilarity) {
        errors.push(`Post is too similar to ${source.author}: ${post.text}`);
        break;
      }
    }
  }

  for (const [category, expected] of Object.entries(policy.categoryMix)) {
    if ((categoryCounts[category] || 0) !== expected) {
      errors.push(`Category ${category}: expected ${expected}, received ${categoryCounts[category] || 0}`);
    }
  }

  return errors;
}

async function chat(messages) {
  const base = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.LLM_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.LLM_MODEL,
      messages,
      response_format: { type: 'json_object' },
      temperature: 0.72,
    }),
  });
  if (!response.ok) throw new Error(`LLM request failed (${response.status}): ${await response.text()}`);
  const body = await response.json();
  const content = body.choices?.[0]?.message?.content;
  if (!content) throw new Error('LLM returned no content');
  return JSON.parse(content);
}

export async function generate() {
  if (!process.env.LLM_API_KEY || !process.env.LLM_MODEL) {
    throw new Error('Set LLM_API_KEY and LLM_MODEL in .env before generating content');
  }
  const policy = JSON.parse(await readFile(path.join(ROOT, 'config/policy.json'), 'utf8'));
  const researchPath = path.join(ROOT, 'data/daily', `research-${DAY}.json`);
  const research = JSON.parse(await readFile(researchPath, 'utf8'));
  const sources = sourcePool(research);

  const eligible = sources.filter((s) => s.verification?.eligibleForCurrentEvents);
  const prompt = {
    original_count: policy.dailyOriginals,
    reply_draft_count: policy.dailyReplyDrafts,
    category_mix: policy.categoryMix,
    voice: policy.voice,
    rules: [
      'Return strict JSON with keys originals and replies.',
      'Each original must have category, text, sourceIds, and sourceUrls.',
      'Each reply draft must have sourceUrl, sourceId, sourceAuthor, sourceText, text, and rationale.',
      'Do not copy source wording. Write original commentary in the target account voice.',
      'For current events, state attribution when the fact comes from a source post.',
      'Do not publish an unconfirmed developing story.',
      'Do not use conspiracy allegations as facts.',
      'Faith posts must end in a genuine question and contain no unsupported factual claims.',
      'Breaking posts need at least two distinct eligible sourceIds.',
      'Do not include hashtags unless essential. Do not use engagement bait.',
      'Every original post must be at most 280 characters.',
    ],
    eligible_sources: eligible,
    reply_sources: sources.sort((a, b) => (b.likes || 0) - (a.likes || 0)).slice(0, 80),
  };

  let originals = [];
  let replies = [];
  let errors = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const correction = attempt === 1 ? '' : `\n\nPrevious validation errors:\n${errors.join('\n')}\nCorrect every error and return the complete JSON object again.`;
    const result = await chat([
      {
        role: 'system',
        content: 'You are an editorial assistant for a conservative Christian Republican X account. Produce original, factual, natural posts. Never fabricate quotes or events.',
      },
      { role: 'user', content: JSON.stringify(prompt) + correction },
    ]);
    originals = result.originals || [];
    replies = result.replies || [];
    errors = validate(originals, replies, policy, sources);
    if (!errors.length) break;
  }
  await mkdir(path.join(ROOT, 'data/daily'), { recursive: true });
  const outputPath = path.join(ROOT, 'data/daily', `content-${DAY}.json`);
  await writeFile(outputPath, JSON.stringify({
    date: DAY,
    target: policy.targetAccount,
    generated_at: new Date().toISOString(),
    originals,
    replies,
    validation_errors: errors,
  }, null, 2));
  return { outputPath, originals, replies, errors };
}

if (process.argv[1] === import.meta.filename) {
  const result = await generate();
  console.log(JSON.stringify({
    output: result.outputPath,
    originals: result.originals.length,
    replies: result.replies.length,
    validation_errors: result.errors,
  }, null, 2));
  if (result.errors.length) process.exitCode = 1;
}
