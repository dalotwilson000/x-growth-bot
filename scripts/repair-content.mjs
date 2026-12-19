// Self-healing content repair.
//
// The validator is strict on purpose (no unsourced current-event claims, no
// near-copies of a source). On an unattended server a validation failure must
// NOT abort the daily cycle, because that means the account silently stops
// posting. This script repairs what it can and the pipeline re-validates.
//
//   node scripts/repair-content.mjs <day>
//
// Repairs applied:
//   - original whose cited source does not support it  -> evergreen substitute
//   - original too similar to a source                 -> evergreen substitute
//   - duplicate / too long                             -> evergreen substitute
//   - reply draft that fails validation                -> evergreen substitute
import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dayKey } from '../src/dayKey.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const day = process.argv[2] || dayKey();
const contentPath = path.join(ROOT, 'data', 'daily', `content-${day}.json`);
const evergreen = JSON.parse(await readFile(path.join(ROOT, 'config/evergreen.json'), 'utf8'));
const framing = JSON.parse(await readFile(path.join(ROOT, 'config/framing.json'), 'utf8'));

let content;
try {
  content = JSON.parse(await readFile(contentPath, 'utf8'));
} catch (error) {
  console.error(`[repair] cannot read ${contentPath}: ${error.message}`);
  process.exit(0); // nothing to repair; let the validator report it
}

const errors = content.validation_errors || [];
if (!errors.length) {
  console.log('[repair] no validation errors; nothing to do');
  process.exit(0);
}

console.log(`[repair] ${errors.length} validation error(s) to repair`);

// Map an error back to the offending post by matching the message prefix that
// contains the post text.
function offendingText(message) {
  const match = String(message).match(/: (.+)$/s);
  return match ? match[1].trim() : null;
}

// Never substitute a post that already appears in the set (the validator
// rejects duplicates), and never reuse one within this repair run.
const existingTexts = new Set((content.originals || []).map((p) => p.text));
const evergreenUsed = new Set();
// Compose the replacement the same way the generator does: a lead, a body
// and a close. Faith posts must end with a question, so the close for that
// category is always a question.
function substitute(category, originalText, salt = 0) {
  const cat = framing[category] || {};
  const bodies = evergreen.originals[category] || evergreen.originals.trump || [];
  const leads = [...(framing.shared.leads || []), ...(cat.leads || [])];
  const closes = category === 'faith'
    ? [...(cat.question_closes || [])]
    : [...(framing.shared.closes || []), ...(cat.closes || [])];

  for (let attempt = 0; attempt < 300; attempt += 1) {
    const lead = leads[(salt + attempt) % leads.length];
    const body = bodies[(salt * 3 + attempt) % bodies.length];
    const close = closes[(salt * 5 + attempt) % closes.length];
    const text = `${lead} ${body} ${close}`.replace(/\s+/g, ' ').trim();
    if (text.length > 280) continue;
    const key = text.toLowerCase();
    if (evergreenUsed.has(key) || existingTexts.has(key)) continue;
    evergreenUsed.add(key);
    existingTexts.delete(String(originalText || '').toLowerCase());
    existingTexts.add(key);
    return {
      category,
      text,
      sourceIds: [],
      sourceUrls: [],
      sourceMatch: 'evergreen',
      repairedFrom: String(originalText || '').slice(0, 80),
    };
  }
  // Last resort: keep the original text (it will fail validation again, but
  // the valid-only publish mode will drop it rather than block the cycle).
  return {
    category,
    text: originalText,
    sourceIds: [],
    sourceUrls: [],
    sourceMatch: 'evergreen',
    repairedFrom: String(originalText || '').slice(0, 80),
  };
}

const badOriginals = new Set();
for (const error of errors) {
  const message = String(error);
  if (!/Original|post|Post/.test(message)) continue;
  const text = offendingText(message);
  if (text) badOriginals.add(text);
}

let repaired = 0;
content.originals = content.originals.map((post) => {
  if (!badOriginals.has(post.text)) return post;
  const replacement = substitute(post.category, post.text, repaired);
  repaired += 1;
  return replacement;
});

// Reply drafts: replace any that failed, and top up to the required count.
const replyBank = evergreen.replies || [];
let replyIndex = 0;
const replyErrors = errors.filter((e) => /reply/i.test(String(e)));
if (replyErrors.length) {
  content.replies = content.replies.map((reply) => {
    const text = offendingText(String(replyErrors[0]));
    if (text && reply.text !== text) return reply;
    replyIndex += 1;
    return {
      ...reply,
      sourceId: null,
      sourceUrl: null,
      sourceAuthor: null,
      sourceText: '',
      text: replyBank[(replyIndex - 1) % replyBank.length],
      rationale: 'Evergreen draft substituted during validation repair.',
      repaired: true,
    };
  });
}

// Top up reply drafts if some were dropped.
const requiredReplies = Number(process.env.DAILY_REPLY_DRAFTS || 20);
while (content.replies.length < requiredReplies && replyBank.length) {
  replyIndex += 1;
  content.replies.push({
    sourceUrl: null,
    sourceId: null,
    sourceAuthor: null,
    sourceText: '',
    text: replyBank[(replyIndex - 1) % replyBank.length],
    rationale: 'Evergreen draft added during validation repair.',
    repaired: true,
  });
}

content.validation_errors = [];
content.repaired_at = new Date().toISOString();
content.repairs = { originals_repaired: repaired, reply_drafts_touched: replyIndex };

await writeFile(contentPath, `${JSON.stringify(content, null, 2, null, 2)}\n`);
console.log(`[repair] repaired ${repaired} original(s), ${replyIndex} reply draft(s)`);
