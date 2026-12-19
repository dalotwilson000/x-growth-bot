import 'dotenv/config';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import { persistTokens } from '../src/xToken.mjs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const REDIRECT_URI = process.env.X_REDIRECT_URI || 'http://127.0.0.1:8767/callback';
// The public redirect URI may be an https tunnel URL; the local listener stays on 127.0.0.1.
const LISTEN_HOST = process.env.X_OAUTH_LISTEN_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.X_OAUTH_LISTEN_PORT || 8767);

if (!process.env.X_CLIENT_ID) {
  console.error('Set X_CLIENT_ID in .env first.');
  process.exit(1);
}

function base64url(buffer) {
  return buffer.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function updateEnv(values) {
  let env = '';
  try { env = await readFile(ENV_PATH, 'utf8'); } catch {}
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    env = pattern.test(env) ? env.replace(pattern, line) : `${env.trimEnd()}\n${line}\n`;
  }
  await writeFile(ENV_PATH, env.trimStart());
  await chmod(ENV_PATH, 0o600);
}

const verifier = base64url(randomBytes(64));
const challenge = base64url(createHash('sha256').update(verifier).digest());
const state = base64url(randomBytes(24));
// media.write is REQUIRED for POST /2/media/upload (text posts work without it,
// image uploads return 403 without it).
const scopes = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'].join(' ');
const authorizeUrl = new URL('https://x.com/i/oauth2/authorize');
authorizeUrl.searchParams.set('response_type', 'code');
authorizeUrl.searchParams.set('client_id', process.env.X_CLIENT_ID);
authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
authorizeUrl.searchParams.set('scope', scopes);
authorizeUrl.searchParams.set('state', state);
authorizeUrl.searchParams.set('code_challenge', challenge);
authorizeUrl.searchParams.set('code_challenge_method', 'S256');

console.log('\nAuthorize @thompsonlaid in your browser:\n');
console.log(authorizeUrl.toString());
console.log('\nIf the browser does not open automatically, copy the URL above.');
try { await execFileAsync('open', [authorizeUrl.toString()]); } catch {}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
  const expectedPath = new URL(REDIRECT_URI).pathname || '/callback';
  if (url.pathname !== expectedPath) {
    response.writeHead(404).end('Not found');
    return;
  }
  // A stale browser tab (old state) must NOT tear down the live flow. Keep
  // listening so the user can retry in a new tab.
  if (url.searchParams.get('state') !== state) {
    response.writeHead(400).end('This authorization request is stale. Please open the latest link and try again.');
    console.warn('Ignored callback with mismatched state (stale tab?).');
    return;
  }
  if (url.searchParams.get('error')) {
    response.writeHead(400).end(`Authorization failed: ${url.searchParams.get('error')}`);
    console.error('Authorization error:', url.searchParams.get('error'));
    return;
  }
  const code = url.searchParams.get('code');
  if (!code) {
    response.writeHead(400).end('No authorization code returned.');
    return;
  }

  try {
    const tokenHeaders = { 'Content-Type': 'application/x-www-form-urlencoded' };
    const tokenBodyParams = {
      grant_type: 'authorization_code',
      code,
      client_id: process.env.X_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    };
    if (process.env.X_OAUTH2_CLIENT_SECRET) {
      tokenHeaders.Authorization = `Basic ${Buffer.from(`${process.env.X_CLIENT_ID}:${process.env.X_OAUTH2_CLIENT_SECRET}`).toString('base64')}`;
    }
    const tokenResponse = await fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers: tokenHeaders,
      body: new URLSearchParams(tokenBodyParams),
    });
    const tokenBody = await tokenResponse.json();
    if (!tokenResponse.ok) throw new Error(JSON.stringify(tokenBody));
    const accessToken = tokenBody.access_token;

    const userResponse = await fetch('https://api.x.com/2/users/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const userBody = await userResponse.json();
    if (!userResponse.ok) throw new Error(JSON.stringify(userBody));
    if (userBody.data?.username?.toLowerCase() !== 'thompsonlaid') {
      throw new Error(`Authorized @${userBody.data?.username}, expected @thompsonlaid`);
    }

    // Persist through the shared token manager so the rotated refresh token is
    // stored in both data/x-token.json and .env.
    await persistTokens(tokenBody);
    await updateEnv({
      X_USER_ID: userBody.data.id,
      X_CLIENT_ID: process.env.X_CLIENT_ID,
    });
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Success</h1><p>@thompsonlaid is connected. You may close this window.</p>');
    console.log('\nAuthorization complete for @thompsonlaid. Tokens were saved locally in .env.');
  } catch (error) {
    response.writeHead(500).end(`Authorization failed: ${error.message}`);
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    // Give the browser a moment to render the result page before tearing the
    // listener down, otherwise it shows "connection refused" even though the
    // authorization succeeded.
    setTimeout(() => server.close(), 4000).unref?.();
  }
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`Waiting for OAuth callback (public: ${REDIRECT_URI}, local: http://${LISTEN_HOST}:${LISTEN_PORT})`);
});
