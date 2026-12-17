import 'dotenv/config';
import { createServer } from 'node:http';

const HOST = process.env.X_OAUTH_LISTEN_HOST || '127.0.0.1';
const PORT = Number(process.env.X_OAUTH_LISTEN_PORT || 8767);

const terms = `<!doctype html><html><head><meta charset="utf-8"><title>Terms of Service - ThompsonLaid Content Bot</title></head>
<body style="font-family:system-ui;max-width:760px;margin:40px auto;line-height:1.6">
<h1>Terms of Service</h1>
<p><strong>ThompsonLaid Content Bot</strong> is an automated publishing tool operated by Lawrence Thompson for the X account <a href="https://x.com/thompsonlaid">@thompsonlaid</a>.</p>
<h2>1. Service</h2>
<p>The service publishes original posts authored or commissioned by the account owner using the official X API. Posts may cite, quote, or link to publicly available source material.</p>
<h2>2. Account ownership</h2>
<p>The account owner authorizes the application through X's standard OAuth 2.0 flow. Access can be revoked at any time from X account settings, which revokes the application's tokens.</p>
<h2>3. Acceptable use</h2>
<p>The service will not post unlawful content, content that violates the X Terms of Service, deceptive content, or material misrepresenting sources. Third-party source material is used for attribution and reference, not as original content.</p>
<h2>4. No warranty</h2>
<p>The service is provided "as is", without warranty of any kind. The account owner is responsible for the content published.</p>
<h2>5. Changes</h2>
<p>These terms may be updated as the service or X's policies change. The version published at this URL applies.</p>
<p>Contact: <a href="https://x.com/thompsonlaid">@thompsonlaid</a></p>
</body></html>`;

const privacy = `<!doctype html><html><head><meta charset="utf-8"><title>Privacy Policy - ThompsonLaid Content Bot</title></head>
<body style="font-family:system-ui;max-width:760px;margin:40px auto;line-height:1.6">
<h1>Privacy Policy</h1>
<p><strong>ThompsonLaid Content Bot</strong> is operated by Lawrence Thompson for the X account <a href="https://x.com/thompsonlaid">@thompsonlaid</a>.</p>
<h2>What is collected</h2>
<ul>
<li><strong>OAuth tokens:</strong> access and refresh tokens issued by X for the authorized account. These are stored locally in an encrypted-at-rest-by-permissions local <code>.env</code> file (owner-only read/write) and are never shared with third parties.</li>
<li><strong>Public source material:</strong> publicly available posts from news and monitoring accounts, used only to research and attribute current events.</li>
<li><strong>Publishing logs:</strong> local logs of published posts and timestamps, used to prevent duplicate publishing and to audit activity.</li>
</ul>
<h2>What is NOT collected</h2>
<p>No third-party analytics, no advertising trackers, no sale of data, and no collection of private messages or contacts.</p>
<h2>How data is used</h2>
<p>Tokens are used solely to publish posts as the authorized account. Source material is used solely to research and attribute current events.</p>
<h2>Data retention and deletion</h2>
<p>Deleting the local <code>.env</code> file and data logs removes all stored credentials and records. Revoking app access at X also invalidates the tokens.</p>
<p>Contact: <a href="https://x.com/thompsonlaid">@thompsonlaid</a></p>
</body></html>`;

const server = createServer((request, response) => {
  const url = new URL(request.url, `http://${HOST}:${PORT}`);
  const send = (status, type, body) => {
    response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'public, max-age=60' });
    response.end(body);
  };
  if (url.pathname === '/terms' || url.pathname === '/terms/') return send(200, 'text/html; charset=utf-8', terms);
  if (url.pathname === '/privacy' || url.pathname === '/privacy/') return send(200, 'text/html; charset=utf-8', privacy);
  if (url.pathname === '/health') return send(200, 'application/json', JSON.stringify({ ok: true }));
  if (url.pathname === '/callback' || url.pathname === '/callback/') {
    return send(200, 'text/html; charset=utf-8', '<!doctype html><html><body style="font-family:system-ui;padding:40px"><h1>OAuth callback endpoint</h1><p>Ready to receive the X authorization code. Keep this window open and complete authorization in the browser.</p></body></html>');
  }
  send(404, 'text/plain', 'Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`Policy pages served on http://${HOST}:${PORT}/terms and /privacy`);
});
