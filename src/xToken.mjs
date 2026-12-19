// OAuth 2.0 token manager for the X API.
// Handles access-token expiry (2h) and refresh-token rotation (X issues a new
// refresh token on every refresh). Tokens are cached in data/x-token.json and
// mirrored back into .env so a restart keeps working.
import 'dotenv/config';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The token cache location can be redirected. A TEST must ALWAYS point this
// somewhere temporary: X rotates the refresh token on every refresh, so a
// test that refreshes against the real cache destroys the production
// authorization for the account.
const CACHE_PATH = process.env.X_TOKEN_CACHE_PATH
  ? path.resolve(process.env.X_TOKEN_CACHE_PATH)
  : path.join(ROOT, 'data', 'x-token.json');
const ENV_PATH = process.env.X_TOKEN_ENV_PATH
  ? path.resolve(process.env.X_TOKEN_ENV_PATH)
  : path.join(ROOT, '.env');

export async function readCachedTokens() {
  try {
    return JSON.parse(await readFile(CACHE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export async function writeEnvValues(values) {
  let env = '';
  try {
    env = await readFile(ENV_PATH, 'utf8');
  } catch {
    env = '';
  }
  for (const [key, value] of Object.entries(values)) {
    if (!value) continue;
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    env = re.test(env) ? env.replace(re, line) : `${env.trimEnd()}\n${line}\n`;
  }
  await writeFile(ENV_PATH, env, { mode: 0o600 });
}

export async function persistTokens({ access_token, refresh_token, expires_in }) {
  await mkdir(path.join(ROOT, 'data'), { recursive: true });
  const cached = await readCachedTokens();
  const next = {
    access_token: access_token || cached.access_token,
    refresh_token: refresh_token || cached.refresh_token,
    expires_at: Date.now() + (Number(expires_in || 7200) - 120) * 1000,
    updated_at: new Date().toISOString(),
  };

  // The cache is the source of truth. X rotates the refresh token on EVERY
  // refresh, so losing this file means losing the account's authorization.
  await writeFile(CACHE_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });

  // Mirroring into .env is a convenience for local runs. On a server the
  // filesystem may be read-only, and that must NOT break the refresh.
  try {
    await writeEnvValues({
      X_ACCESS_TOKEN: next.access_token,
      X_REFRESH_TOKEN: next.refresh_token,
    });
  } catch (error) {
    console.warn(`Could not mirror tokens into .env (${error.message.slice(0, 80)}); cache file is authoritative.`);
  }

  process.env.X_ACCESS_TOKEN = next.access_token;
  process.env.X_REFRESH_TOKEN = next.refresh_token;
  return next;
}

export async function getAccessToken({ forceRefresh = false } = {}) {
  const cached = await readCachedTokens();
  const access = cached.access_token || process.env.X_ACCESS_TOKEN;
  const refresh = cached.refresh_token || process.env.X_REFRESH_TOKEN;

  // Safety: the cache file is authoritative because X rotates the refresh
  // token on every refresh. If .env holds a DIFFERENT (older) refresh token
  // than the cache, the env copy is stale and would fail with
  // "Value passed for the token was invalid". Prefer the cache.
  const envRefresh = process.env.X_REFRESH_TOKEN;
  if (cached.refresh_token && envRefresh && cached.refresh_token !== envRefresh) {
    console.warn('Stale X_REFRESH_TOKEN in .env; using the cached (rotated) token instead.');
    process.env.X_REFRESH_TOKEN = cached.refresh_token;
  }
  const valid = cached.expires_at && cached.expires_at > Date.now() + 60_000;

  if (!forceRefresh && access && valid) {
    process.env.X_ACCESS_TOKEN = access;
    return access;
  }
  if (!refresh) throw new Error('X_ACCESS_TOKEN or X_REFRESH_TOKEN is required');

  // Read-only mode for rehearsals and dry runs. Refreshing ROTATES the refresh
  // token and invalidates the old one, which would break the production
  // publisher. A test copy must never refresh.
  if (process.env.X_TOKEN_READONLY === '1') {
    throw new Error('Access token expired and X_TOKEN_READONLY=1 forbids refreshing. Re-copy a fresh access token.');
  }

  const clientId = process.env.X_CLIENT_ID || process.env.X_API_KEY;
  const refreshToken = process.env.X_REFRESH_TOKEN || refresh;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (process.env.X_OAUTH2_CLIENT_SECRET) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${process.env.X_OAUTH2_CLIENT_SECRET}`).toString('base64')}`;
  }

  // Transient network failures should not take the publisher down.
  let response;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      response = await fetch('https://api.x.com/2/oauth2/token', {
        method: 'POST',
        headers,
        body,
      });
      break;
    } catch (error) {
      lastError = error;
      console.warn(`Token refresh attempt ${attempt}/3 failed (${error.message.slice(0, 80)})`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
  if (!response) throw new Error(`X token refresh network failure: ${lastError?.message || 'unknown'}`);

  if (!response.ok) {
    const detail = await response.text();
    // If the rotated refresh token was lost, the OLD one may still work.
    // Try the alternate copy before giving up.
    const alternate = process.env.X_REFRESH_TOKEN && process.env.X_REFRESH_TOKEN !== refresh ? process.env.X_REFRESH_TOKEN : null;
    if (alternate && response.status === 400) {
      console.warn('Refresh token rejected; trying the alternate copy.');
      const altBody = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: alternate,
        client_id: clientId,
      });
      const altResponse = await fetch('https://api.x.com/2/oauth2/token', {
        method: 'POST',
        headers,
        body: altBody,
      });
      if (altResponse.ok) {
        const altTokens = await persistTokens(await altResponse.json());
        return altTokens.access_token;
      }
    }
    throw new Error(`X token refresh failed (${response.status}): ${detail}`);
  }
  const json = await response.json();
  const tokens = await persistTokens(json);
  return tokens.access_token;
}
