import 'dotenv/config';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { authorizationHeader, oauthParams, signature } from '../src/oauth1.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const CALLBACK = 'http://localhost:8768/callback';
const REQUEST_TOKEN_URL = 'https://api.twitter.com/oauth/request_token';
const ACCESS_TOKEN_URL = 'https://api.twitter.com/oauth/access_token';
const VERIFY_URL = 'https://api.twitter.com/1.1/account/verify_credentials.json';

if (!process.env.X_API_KEY || !process.env.X_API_SECRET) {
  console.error('Save X_API_KEY and X_API_SECRET locally before running this command.');
  process.exit(1);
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

function parseOAuthResponse(text) {
  return Object.fromEntries(new URLSearchParams(text));
}

const requestParams = new URLSearchParams(oauthParams({
  oauth_consumer_key: process.env.X_API_KEY,
  oauth_callback: CALLBACK,
}));
const requestSignature = signature('POST', REQUEST_TOKEN_URL, requestParams, process.env.X_API_SECRET);
const requestAuth = { ...Object.fromEntries(requestParams), oauth_signature: requestSignature };
const requestResponse = await fetch(REQUEST_TOKEN_URL, {
  method: 'POST',
  headers: {
    Authorization: `OAuth ${Object.entries(requestAuth).map(([key, value]) => `${encodeURIComponent(key)}="${encodeURIComponent(value)}"`).join(', ')}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  },
});
const requestText = await requestResponse.text();
if (!requestResponse.ok) {
  console.error(`Could not start X authorization (${requestResponse.status}): ${requestText}`);
  process.exit(1);
}
const requestToken = parseOAuthResponse(requestText);
if (!requestToken.oauth_token || !requestToken.oauth_token_secret) {
  console.error('X did not return a request token.');
  process.exit(1);
}

console.log('\nOpening X authorization for @thompsonlaid...');
const authorizeUrl = `https://api.twitter.com/oauth/authenticate?oauth_token=${encodeURIComponent(requestToken.oauth_token)}`;
console.log(`If the browser does not open, visit:\n${authorizeUrl}\n`);
try { await execFileAsync('open', [authorizeUrl]); } catch {}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, CALLBACK);
  if (url.pathname !== '/callback') {
    response.writeHead(404).end('Not found');
    return;
  }
  const verifier = url.searchParams.get('oauth_verifier');
  const returnedToken = url.searchParams.get('oauth_token');
  if (!verifier || returnedToken !== requestToken.oauth_token) {
    response.writeHead(400).end('Authorization did not return a valid verifier.');
    server.close();
    return;
  }

  try {
    const accessParams = new URLSearchParams(oauthParams({
      oauth_consumer_key: process.env.X_API_KEY,
      oauth_token: requestToken.oauth_token,
      oauth_verifier: verifier,
    }));
    const accessSignature = signature('POST', ACCESS_TOKEN_URL, accessParams, process.env.X_API_SECRET, requestToken.oauth_token_secret);
    const accessAuth = { ...Object.fromEntries(accessParams), oauth_signature: accessSignature };
    const accessResponse = await fetch(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${Object.entries(accessAuth).map(([key, value]) => `${encodeURIComponent(key)}="${encodeURIComponent(value)}"`).join(', ')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    const accessText = await accessResponse.text();
    if (!accessResponse.ok) throw new Error(`Access-token exchange failed (${accessResponse.status}): ${accessText}`);
    const accessToken = parseOAuthResponse(accessText);
    if (!accessToken.oauth_token || !accessToken.oauth_token_secret) throw new Error('X did not return user access credentials.');

    const verifyParams = new URLSearchParams();
    const verifyAuth = authorizationHeader('GET', VERIFY_URL, verifyParams, {
      consumerKey: process.env.X_API_KEY,
      consumerSecret: process.env.X_API_SECRET,
      token: accessToken.oauth_token,
      tokenSecret: accessToken.oauth_token_secret,
    });
    const verifyResponse = await fetch(VERIFY_URL, { headers: { Authorization: verifyAuth } });
    const verifyText = await verifyResponse.text();
    if (!verifyResponse.ok) throw new Error(`Account verification failed (${verifyResponse.status}): ${verifyText}`);
    const account = JSON.parse(verifyText);
    if (account.screen_name?.toLowerCase() !== 'thompsonlaid') {
      throw new Error(`Authorized @${account.screen_name}, expected @thompsonlaid`);
    }

    await updateEnv({
      X_ACCESS_TOKEN: accessToken.oauth_token,
      X_ACCESS_TOKEN_SECRET: accessToken.oauth_token_secret,
      X_USER_ID: String(account.id_str),
      X_USER_NAME: account.screen_name,
    });
    response.writeHead(200, { 'Content-Type': 'text/html' })
      .end('<h1>Success</h1><p>@thompsonlaid is connected. You may close this window.</p>');
    console.log('\nAuthorization complete for @thompsonlaid. User credentials were saved locally in .env.');
  } catch (error) {
    response.writeHead(500).end(`Authorization failed: ${error.message}`);
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});

server.listen(8768, '127.0.0.1', () => {
  console.log(`Waiting for authorization at ${CALLBACK}`);
});
