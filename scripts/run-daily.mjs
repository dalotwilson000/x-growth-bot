import 'dotenv/config';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { dayKey } from '../src/dayKey.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function run(script, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', script), ...args], {
      stdio: 'inherit',
      env: process.env,
      ...opts,
    });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${script} exited with ${code}`)));
  });
}

function runPython(args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [path.join(ROOT, 'scripts', 'author-content.py'), ...args], {
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`author-content.py exited with ${code}`)));
  });
}

const day = dayKey();
console.log(`[daily] content day: ${day}`);

await run('research.mjs');

const contentPath = path.join(ROOT, 'data', 'daily', `content-${day}.json`);
const hasLlm = Boolean(process.env.LLM_API_KEY && process.env.LLM_MODEL);

if (hasLlm) {
  console.log('[daily] LLM configured -> generating original content');
  await run('generate.mjs');
} else {
  // Always run the compositional generator. It is not a static template set:
  // it reads the day's fresh research and the permanent history, so it
  // produces NEW, non-repeating posts every time. Re-using an existing
  // content file here was the reason the account kept running out of fresh
  // material and started repeating itself.
  console.log('[daily] No LLM configured -> composing original content from today\'s research');
  await runPython();
}

// Validate the authored content against the merged source pool before
// publishing (a post may cite a source captured on an earlier day).
//
// If validation fails, REPAIR the content and validate again rather than
// aborting. On an unattended server an aborted cycle means the account
// silently stops posting, which is far worse than publishing a handful of
// evergreen substitutions.
async function validateOnce() {
  const validate = spawn(process.execPath, [path.join(ROOT, 'scripts', 'validate-content.mjs'), day], {
    stdio: 'inherit',
    env: process.env,
  });
  return new Promise((resolve) => {
    validate.on('exit', (code) => resolve(code));
  });
}

let validationCode = await validateOnce();
if (validationCode !== 0) {
  console.log('[daily] validation failed -> repairing content');
  await new Promise((resolve) => {
    const repair = spawn(process.execPath, [path.join(ROOT, 'scripts', 'repair-content.mjs'), day], {
      stdio: 'inherit',
      env: process.env,
    });
    repair.on('exit', () => resolve());
  });
  validationCode = await validateOnce();
  if (validationCode === 0) {
    console.log('[daily] content repaired and re-validated successfully');
  }
}
if (validationCode !== 0) {
  // Last resort: publish only the posts that individually pass, so the
  // account keeps posting rather than going dark.
  console.error('[daily] validation still failing -> publishing the validated subset only');
  await run('publish.mjs', ['--valid-only']);
}

// HARD GATE: nothing may be published that has ever been published or
// authored before. A repeated post is worse than a shorter queue.
const repeats = spawn(process.execPath, [path.join(ROOT, 'scripts', 'check-repeats.mjs'), day], {
  stdio: 'inherit',
  env: process.env,
});
const repeatCode = await new Promise((resolve) => {
  repeats.on('exit', (code) => resolve(code));
});
if (repeatCode !== 0) {
  console.error('[daily] repeat check failed -> refusing to publish');
  process.exit(1);
}

await run('publish.mjs');
console.log('[daily] complete');
