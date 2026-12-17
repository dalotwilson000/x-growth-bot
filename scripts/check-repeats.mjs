// Hard gate: no post may ever be repeated.
//
// Checks two things:
//   1. Within today's content: no duplicate text.
//   2. Across all history: no text has ever been authored before.
//
// The history file is append-only, so this catches a repeat even if the
// earlier post was never published (for example because the account was
// offline). This is what guarantees the account can run for weeks without
// repeating itself, with or without a hosted deployment.
//
// Usage: node scripts/check-repeats.mjs [day]
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dayKey } from '../src/dayKey.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const day = process.argv[2] || dayKey();
const contentPath = path.join(ROOT, 'data', 'daily', `content-${day}.json`);
const historyPath = path.join(ROOT, 'data', 'content-history.jsonl');

if (!existsSync(contentPath)) {
  console.error(`[repeats] no content file for ${day}`);
  process.exit(1);
}

const content = JSON.parse(await readFile(contentPath, 'utf8'));
const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
const hash = (text) => createHash('sha256').update(normalize(text)).digest('hex');

const errors = [];

// 1. Within today's file.
const seenToday = new Map();
for (const post of [...(content.originals || []), ...(content.replies || [])]) {
  const key = hash(post.text);
  if (seenToday.has(key)) {
    errors.push(`Duplicate within ${day}: ${post.text}`);
  }
  seenToday.set(key, post.text);
}

// 2. Against everything ever authored.
const history = new Map();
if (existsSync(historyPath)) {
  const lines = (await readFile(historyPath, 'utf8')).split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row.text) continue;
      history.set(hash(row.text), { text: row.text, day: row.day });
    } catch {
      // ignore malformed history lines
    }
  }
}

// The history includes today's own rows, so skip rows written for today.
const repeats = [];
for (const post of [...(content.originals || []), ...(content.replies || [])]) {
  const key = hash(post.text);
  const prior = history.get(key);
  if (prior && prior.day !== day) {
    repeats.push(`Repeated from ${prior.day}: ${post.text}`);
  }
}
errors.push(...repeats);

// 3. Report the historical size so the operator can see the runway.
const total = history.size;

if (errors.length) {
  console.error(`[repeats] ${errors.length} repeat(s) found:`);
  for (const error of errors.slice(0, 20)) console.error(` - ${error}`);
  process.exit(1);
}

console.log(`[repeats] OK - ${seenToday.size} posts today, ${total} texts in history, 0 repeats`);

// Persist today's texts into the history if they are not there yet.
const existing = new Set();
for (const line of existsSync(historyPath) ? (await readFile(historyPath, 'utf8')).split('\n') : []) {
  if (!line.trim()) continue;
  try {
    const row = JSON.parse(line);
    if (row.text) existing.add(hash(row.text));
  } catch {
    // ignore
  }
}
const rows = [];
for (const post of content.originals || []) {
  const key = hash(post.text);
  if (existing.has(key)) continue;
  existing.add(key);
  rows.push({
    day,
    text: post.text,
    category: post.category,
    sourceIds: post.sourceIds || [],
    sourceMatch: post.sourceMatch || 'unknown',
  });
}
for (const reply of content.replies || []) {
  const key = hash(reply.text);
  if (existing.has(key)) continue;
  existing.add(key);
  rows.push({
    day,
    text: reply.text,
    category: 'reply',
    sourceIds: reply.sourceId ? [reply.sourceId] : [],
    sourceMatch: 'reply',
  });
}
if (rows.length) {
  await writeFile(historyPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { flag: 'a' });
  console.log(`[repeats] added ${rows.length} texts to history`);
}
