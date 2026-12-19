// Tiny health server for the always-on deployment.
//
//   node scripts/health-server.mjs
//
// GET /health  -> JSON with uptime, last publish, queue depth, token state
//
// Run it alongside the publisher (the supervisor can start it) so you can
// check the bot from your phone without SSHing into the host.
import 'dotenv/config';
import { readFile, readdir, stat } from 'node:fs/promises';
import { spendSummary } from '../src/costMeter.mjs';
import path from 'node:path';
import { dayKey } from '../src/dayKey.mjs';
import { createServer } from 'node:http';

const ROOT = path.resolve(import.meta.dirname, '..');
// Railway routes its public domain to the port in $PORT (usually 8080) and
// returns 502 when nothing listens there, so $PORT takes precedence over the
// local default. HEALTH_PORT still wins if it is set explicitly.
const PORT = Number(process.env.HEALTH_PORT || process.env.PORT || 8787);
const HOST = process.env.HEALTH_HOST || '0.0.0.0';

async function readLedger() {
  try {
    const text = await readFile(path.join(ROOT, 'data/published.jsonl'), 'utf8');
    return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function health() {
  const ledger = await readLedger();
  const last = ledger[ledger.length - 1] || null;

  // Two different numbers matter here:
  //   queue_depth      - posts still to publish from TODAY's content file
  //   next_day_queue   - posts waiting in the most recent content file
  // Reporting only the newest file made the queue look full while today's
  // actual queue was nearly empty.
  let queueDepth = 0;
  let nextDayQueue = 0;
  try {
    const dailyDir = path.join(ROOT, 'data/daily');
    const files = (await readdir(dailyDir))
      .filter((f) => /^content-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort();
    const posted = new Set(ledger.map((p) => p.text));
    if (files.length) {
      const newest = JSON.parse(await readFile(path.join(dailyDir, files[files.length - 1]), 'utf8'));
      nextDayQueue = (newest.originals || []).filter((p) => !posted.has(p.text)).length;
    }
    const todayFile = path.join(dailyDir, `content-${dayKey()}.json`);
    try {
      const today = JSON.parse(await readFile(todayFile, 'utf8'));
      queueDepth = (today.originals || []).filter((p) => !posted.has(p.text)).length;
    } catch {
      queueDepth = nextDayQueue;
    }
  } catch {}

  let publisherAlive = false;
  try {
    const lock = await readFile(path.join(ROOT, 'data/publish.lock'), 'utf8');
    // The lock file may contain "<pid> <start-time>"; read only the first token.
    const pid = Number(lock.trim().split(/\s+/)[0]);
    if (pid) {
      process.kill(pid, 0);
      publisherAlive = true;
    }
  } catch {}

  let token = null;
  try {
    const cached = JSON.parse(await readFile(path.join(ROOT, 'data/x-token.json'), 'utf8'));
    token = { expires_at: cached.expires_at, updated_at: cached.updated_at };
  } catch {}

  let publisherState = null;
  try {
    publisherState = JSON.parse(await readFile(path.join(ROOT, 'data/publisher-state.json'), 'utf8'));
  } catch {
    publisherState = null;
  }

  return {
    ok: publisherAlive,
    status: publisherAlive ? 'running' : 'publisher-not-running',
    uptime_seconds: Math.round(process.uptime()),
    posts_total: ledger.length,
    cost: await spendSummary(),
    publisher_state: publisherState,
    posts_today: ledger.filter((p) => (p.published_at || '').startsWith(new Date().toISOString().slice(0, 10))).length,
    last_post: last ? { id: last.id, at: last.published_at, media: last.mediaIds || [] } : null,
    queue_depth: queueDepth,
    next_day_queue: nextDayQueue,
    token,
    time: new Date().toISOString(),
  };
}

createServer(async (req, res) => {
  if (req.url === '/health' || req.url === '/') {
    try {
      const body = await health();
      res.writeHead(body.ok ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body, null, 2));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
    return;
  }
  res.writeHead(404).end('not found');
}).on('error', (error) => {
  // Another health server already owns the port. This is not a failure: the
  // endpoint is up and serving. Exit quietly instead of dumping a stack
  // trace every time the supervisor probes for a dead server.
  if (error && error.code === 'EADDRINUSE') {
    console.log(`Health server: port ${PORT} is already in use, another instance is serving it.`);
    process.exit(0);
  }
  console.error(`Health server error: ${error.message}`);
  process.exit(1);
}).listen(PORT, HOST, () => {
  console.log(`Health server listening on http://${HOST}:${PORT}/health`);
});
