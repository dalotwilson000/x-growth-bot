import { createHmac, randomBytes } from 'node:crypto';

export function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function oauthParams(extra = {}) {
  return {
    oauth_consumer_key: extra.oauth_consumer_key,
    oauth_nonce: randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: '1.0',
    ...extra,
  };
}

export function signature(method, url, params, consumerSecret, tokenSecret = '') {
  const normalized = [...params.entries()]
    .map(([key, value]) => [percentEncode(key), percentEncode(value)])
    .sort((a, b) => a[0].localeCompare(b[0]));
  const parameterString = normalized.map(([key, value]) => `${key}=${value}`).join('&');
  const baseString = `${method.toUpperCase()}&${percentEncode(url)}&${percentEncode(parameterString)}`;
  const key = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  return createHmac('sha1', key).update(baseString).digest('base64');
}

export function authorizationHeader(method, url, params, credentials) {
  const oauth = oauthParams({
    oauth_consumer_key: credentials.consumerKey,
    ...(credentials.token ? { oauth_token: credentials.token } : {}),
    ...(params.oauth_verifier ? { oauth_verifier: params.oauth_verifier } : {}),
  });
  const allParams = new URLSearchParams(params);
  for (const [key, value] of Object.entries(oauth)) allParams.set(key, value);
  const signed = signature(method, url, allParams, credentials.consumerSecret, credentials.tokenSecret || '');
  const headerParams = new URLSearchParams();
  for (const [key, value] of Object.entries(oauth)) {
    if (key === 'oauth_signature') continue;
    headerParams.set(key, value);
  }
  headerParams.set('oauth_signature', signed);
  return `OAuth ${[...headerParams.entries()]
    .map(([key, value]) => `${percentEncode(key)}="${percentEncode(value)}"`)
    .join(', ')}`;
}
