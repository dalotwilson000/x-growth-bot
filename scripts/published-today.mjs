// Exit code 0 if at least one post has already been published for the current
// local content day, 1 otherwise.
//
// The supervisor uses this to avoid regenerating a day's content AFTER that
// day has started publishing. Regenerating mid-day would throw away the
// posts that were already queued for later in the day.
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { dayKey } from '../src/dayKey.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ledgerPath = path.join(ROOT, 'data', 'published.jsonl');
const timeZone = process.env.TIMEZONE || 'America/Los_Angeles';

const localDay = (iso) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
};

const today = dayKey();
let count = 0;
if (existsSync(ledgerPath)) {
  const lines = (await readFile(ledgerPath, 'utf8')).split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.published_at && localDay(row.published_at) === today) count += 1;
    } catch {
      // ignore malformed rows
    }
  }
}
console.log(`[published-today] ${today}: ${count} post(s) already published`);
process.exit(count > 0 ? 0 : 1);
