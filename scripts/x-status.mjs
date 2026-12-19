import 'dotenv/config';
import { authorizationHeader } from '../src/oauth1.mjs';
import { getAccessToken } from '../src/xToken.mjs';

if (!process.env.X_ACCESS_TOKEN && !process.env.X_REFRESH_TOKEN) {
  console.error('X_ACCESS_TOKEN / X_REFRESH_TOKEN missing. Run: npm run oauth');
  process.exit(1);
}

let username;
let id;
if (process.env.X_ACCESS_TOKEN_SECRET) {
  const url = 'https://api.twitter.com/1.1/account/verify_credentials.json';
  const auth = authorizationHeader('GET', url, new URLSearchParams(), {
    consumerKey: process.env.X_API_KEY,
    consumerSecret: process.env.X_API_SECRET,
    token: process.env.X_ACCESS_TOKEN,
    tokenSecret: process.env.X_ACCESS_TOKEN_SECRET,
  });
  const response = await fetch(url, { headers: { Authorization: auth } });
  const text = await response.text();
  if (!response.ok) {
    console.error(`X authentication failed (${response.status}): ${text}`);
    process.exit(1);
  }
  const body = JSON.parse(text);
  username = body.screen_name;
  id = body.id_str;
} else {
  const token = await getAccessToken();
  const response = await fetch('https://api.x.com/2/users/me', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await response.text();
  if (!response.ok) {
    console.error(`X authentication failed (${response.status}): ${text}`);
    process.exit(1);
  }
  const body = JSON.parse(text);
  username = body.data?.username;
  id = body.data?.id;
}

console.log(`Connected account: @${username}`);
console.log(`User ID: ${id}`);
console.log(`Expected: @thompsonlaid (${process.env.X_USER_ID || 'no ID stored'})`);
if (username?.toLowerCase() !== 'thompsonlaid') {
  console.error('WARNING: connected account is not @thompsonlaid.');
  process.exitCode = 1;
} else {
  console.log('Account check: OK');
}
