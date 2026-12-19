// Validate a content file against the same merged source pool the authoring
// script uses (the last few research snapshots), not just the current day's
// file. Research snapshots age out, so a post may legitimately cite a source
// captured yesterday.
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { validate } from '../src/generate.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const day = process.argv[2] || new Date().toISOString().slice(0, 10);
const contentPath = path.join(ROOT, 'data', 'daily', `content-${day}.json`);
const content = JSON.parse(await readFile(contentPath, 'utf8'));
const policy = JSON.parse(await readFile(path.join(ROOT, 'config', 'policy.json'), 'utf8'));

const dailyDir = path.join(ROOT, 'data', 'daily');
// Use the same pool the authoring step used: the four most recent snapshots
// at or before the day being validated. Taking the four newest files
// regardless of the day makes a past day's content reference sources the
// validator has never seen.
const snapshots = (await readdir(dailyDir))
  .filter((f) => /^research-\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .filter((f) => f <= `research-${day}.json`)
  .sort()
  .reverse()
  .slice(0, 4);

const sources = [];
const seen = new Set();
for (const file of snapshots) {
  const research = JSON.parse(await readFile(path.join(dailyDir, file), 'utf8'));
  for (const group of research.output || []) {
    for (const item of group.items || []) {
      if (!item?.id || seen.has(String(item.id))) continue;
      seen.add(String(item.id));
      sources.push(item);
    }
  }
}

const errors = validate(content.originals, content.replies, policy, sources);
content.validation_errors = errors;
const { writeFile } = await import('node:fs/promises');
await writeFile(contentPath, JSON.stringify(content, null, 2));
console.log(`Validated ${contentPath}`);
console.log(`sources in pool: ${sources.length} (from ${snapshots.join(', ')})`);
console.log(`VALIDATION ERRORS: ${errors.length}`);
for (const error of errors.slice(0, 15)) console.log(' -', error);
process.exit(errors.length ? 1 : 0);
