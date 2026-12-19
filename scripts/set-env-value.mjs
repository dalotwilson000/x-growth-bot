import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const allowed = new Set([
  'X_CLIENT_ID',
  'X_OAUTH2_CLIENT_SECRET',
  'X_API_KEY',
  'X_API_SECRET',
  'X_ACCESS_TOKEN',
  'X_REFRESH_TOKEN',
  'X_USER_ID',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MODEL',
]);

const key = process.argv[2];
if (!key || !allowed.has(key)) {
  console.error(`Usage: npm run set-env -- ${[...allowed].join('|')}`);
  process.exit(1);
}

try {
  const { stdout } = await execFileAsync('/usr/bin/pbpaste', [], { maxBuffer: 1024 * 1024 });
  const value = stdout.replace(/[\r\n]+$/, '').trim();
  if (!value) throw new Error('Clipboard is empty');
  if (/\s/.test(value)) throw new Error('Value contains whitespace; copy only the single value');
  if (value.length > 1000) throw new Error('Value is unexpectedly long');

  let env = '';
  try { env = await readFile(ENV_PATH, 'utf8'); } catch {}
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  env = pattern.test(env) ? env.replace(pattern, line) : `${env.trimEnd()}\n${line}\n`;
  await writeFile(ENV_PATH, env.trimStart());
  await chmod(ENV_PATH, 0o600);
  console.log(`${key} saved locally. The value was not displayed.`);
} catch (error) {
  console.error(`Could not save ${key}: ${error.message}`);
  process.exit(1);
}
