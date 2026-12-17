// Print the values needed to configure a remote host, WITHOUT revealing
// secrets in the terminal.
//
//   node scripts/export-deploy-env.mjs
//
// Output is a shell file you can paste straight into the Railway dashboard
// variable editor or /etc/x-growth-bot.env on a VPS. Secrets are only shown
// if you pass --reveal, and even then they are written to a file with mode
// 600 rather than printed.
import 'dotenv/config';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const reveal = process.argv.includes('--reveal');

const KEYS = [
  'X_CLIENT_ID',
  'X_ACCESS_TOKEN',
  'X_REFRESH_TOKEN',
  'X_USER_ID',
  'X_USER_NAME',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MODEL',
  'TIMEZONE',
  'POST_INTERVAL_MINUTES',
  'RESEARCH_BACKEND',
];

// Read .env without dotenv so we control ordering and formatting.
async function loadEnv() {
  const values = {};
  try {
    const text = await readFile(path.join(ROOT, '.env'), 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      values[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  } catch {}
  return values;
}

const env = await loadEnv();
const lines = [];
for (const key of KEYS) {
  const value = env[key] ?? '';
  const isSecret = /TOKEN|SECRET|KEY/.test(key);
  if (!value) {
    lines.push(`${key}=`);
  } else if (isSecret && !reveal) {
    lines.push(`${key}=<SET — ${value.length} chars, run with --reveal to export>`);
  } else {
    lines.push(`${key}=${value}`);
  }
}

const output = lines.join('\n') + '\n';

if (reveal) {
  const file = path.join(ROOT, 'data', 'deploy-env.sh');
  await writeFile(file, output, { mode: 0o600 });
  await chmod(file, 0o600);
  console.log(`Written to ${file} (mode 600).`);
  console.log('Transfer it to the host, e.g.:');
  console.log(`  scp ${file} user@host:/etc/x-growth-bot.env`);
  console.log('  ssh user@host "sudo chmod 600 /etc/x-growth-bot.env && sudo chown root:root /etc/x-growth-bot.env"');
} else {
  console.log(output);
  console.log('#');
  console.log('# Secrets are masked. Re-run with --reveal to write a 600-mode file you can scp.');
}
