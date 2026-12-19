# Deployment guide — run the bot without your laptop

The bot has **two parts** and both must run 24/7:

| Part | What it does | Where it runs |
|---|---|---|
| **Publisher** (`src/publish.mjs`) | Posts the queued content on a schedule, attaches source photos/videos | Continuous |
| **Daily cycle** (`scripts/run-daily.mjs`) | Research -> generate -> validate -> queue for tomorrow | Once per day at 04:12 LA time |

`scripts/supervisor.sh` runs both and restarts the publisher if it dies.

## Why it no longer needs your laptop

Research used to scrape X through a **local logged-in browser session**
(`agent-reach`), which only exists on your Mac. That is now replaced by the
**official X API**:

```
GET /2/tweets/search/recent?query=from:MAGAVoice&max_results=30
  &expansions=attachments.media_keys
  &media.fields=type,variants,width,height,url,preview_image_url
```

This single call returns tweets **and** their media — including the full
resolution ladder, so the highest-quality video is chosen automatically.

The only thing that still needs a browser is **initial OAuth authorization**
(a one-time, interactive step). After that the bot refreshes its own token
server-side forever.

---

## Option A — Railway (recommended, easiest)

### 1. Prepare the environment file locally

```bash
cd x-growth-bot
npm run export-env -- --reveal
```

This writes `data/deploy-env.sh` (mode 600) containing the values to copy.
**Never paste the contents into chat.**

### 2. Create the service

1. Push this folder to a **private** GitHub repo (`.env` and `data/` are
   already gitignored).
2. In Railway: **New Project -> Deploy from GitHub repo -> select it**.
3. Railway detects the `Dockerfile` automatically.

### 3. Add the environment variables

Paste the values from `data/deploy-env.sh` into **Railway -> Variables**:

| Variable | Required | Notes |
|---|---|---|
| `X_CLIENT_ID` | yes | From `data/deploy-env.sh` |
| `X_ACCESS_TOKEN` | yes | Rotates automatically |
| `X_REFRESH_TOKEN` | yes | **Rotates on every refresh — set a persistent volume** |
| `X_USER_ID` | yes | `618861797` |
| `X_USER_NAME` | yes | `thompsonlaid` |
| `LLM_BASE_URL` | recommended | e.g. `https://api.openai.com/v1` |
| `LLM_API_KEY` | recommended | Without it, content uses the template fallback |
| `LLM_MODEL` | recommended | e.g. `gpt-4o-mini` |
| `TIMEZONE` | yes | `America/Los_Angeles` |
| `POST_INTERVAL_MINUTES` | optional | `30` |
| `RESEARCH_BACKEND` | yes | `api` |

### 4. Attach a persistent volume

**This is critical.** X rotates the refresh token on every refresh. If the
container is destroyed without a volume, the token is lost and the bot stops.

Railway -> your service -> **Volumes -> Add Volume -> mount at `/app/data`**.

`railway.json` in this repo already declares `bot-data:/app/data` and
`bot-logs:/app/logs`.

### 5. Deploy and verify

```bash
railway logs          # watch it start
curl https://<your-domain>/health
```

Expected:

```json
{ "ok": true, "status": "running", "posts_total": 19, "queue_depth": 22 }
```

---

## Option B — Any Linux VPS (cheapest, most control)

### 1. Provision

Any provider works: Hetzner, DigitalOcean, Vultr, Linode, Lightsail.
**1 vCPU / 1 GB RAM / 25 GB disk is enough.** Ubuntu 22.04+ recommended.

### 2. Install

```bash
git clone <your-private-repo> /tmp/x-growth-bot
sudo bash /tmp/x-growth-bot/deploy/install-vps.sh
```

### 3. Add credentials

```bash
sudo nano /etc/x-growth-bot.env
```

Paste the values from `data/deploy-env.sh`, then:

```bash
sudo chown root:root /etc/x-growth-bot.env
sudo chmod 600 /etc/x-growth-bot.env
sudo systemctl start x-growth-bot
sudo systemctl status x-growth-bot
```

### 4. Verify

```bash
curl http://127.0.0.1:8787/health
sudo journalctl -u x-growth-bot -f
```

### 5. Optional: public health endpoint

```bash
sudo tee /etc/nginx/conf.d/xbot-health.conf >/dev/null <<'NGINX'
server {
    listen 80;
    server_name your-domain.example;
    location /health {
        proxy_pass http://127.0.0.1:8787/health;
    }
}
NGINX
sudo nginx -t && sudo systemctl reload nginx
```

Add a free HTTPS certificate with `sudo certbot --nginx -d your-domain.example`.

---

## Re-authorizing without the laptop

If the refresh token is ever lost, run the OAuth flow on the server:

```bash
cd /opt/x-growth-bot
X_REDIRECT_URI="https://your-domain.example/callback" node scripts/x-oauth.mjs
```

Then add that exact URL to the app's **Callback URLs** in
<https://console.x.com> (up to 10 are allowed), and expose the callback route
through nginx.

On your Mac you can also run the fully automated version (it drives the
logged-in browser for you):

```bash
npm run authorize
```

---

## Monitoring

`GET /health` returns:

```json
{
  "ok": true,
  "status": "running",
  "uptime_seconds": 86400,
  "posts_total": 19,
  "posts_today": 12,
  "last_post": { "id": "2131853000746422779", "at": "2026-12-12T20:45:37Z", "media": ["2131852734554857472"] },
  "queue_depth": 22,
  "token": { "expires_at": 1797109948316, "updated_at": "2026-12-12T19:14:28Z" }
}
```

Useful uptime monitors: **UptimeRobot** (free, 5-minute checks) pointed at
`https://your-domain.example/health`. It will email you if `ok` is ever false.

---

## Costs

| Item | Cost |
|---|---|
| X API posts (~40/day, no URLs) | ~$0.015 each = **~$18/month** |
| Railway hobby plan | $5/month (or $1 with the $5 trial) |
| VPS (Hetzner CX22) | ~$4/month |
| LLM content generation (40 posts/day on a small model) | $2-10/month |

**Keep post text free of URLs** — a URL-containing post costs **$0.20** instead
of **$0.015** (13x more). The publisher warns if a URL appears in post text.

---

## Cutover checklist

1. Deploy to the host and confirm `/health` reports `ok: true`.
2. Confirm the host can post: `railway logs` / `journalctl -u x-growth-bot`
   should show `Schedule: N post(s)`.
3. **Stop the Mac publisher** so two publishers do not double-post:
   ```bash
   launchctl unload ~/Library/LaunchAgents/com.local.xgrowthbot.supervisor.plist
   ```
4. Copy `data/published.jsonl` to the host so already-posted content is not
   repeated:
   ```bash
   scp data/published.jsonl user@host:/opt/x-growth-bot/data/published.jsonl
   ```
5. Leave the Mac's launchd agent **unloaded**. The Mac becomes a backup.


## The repeat ledger is part of the deployment

`data/content-history.jsonl` records **every post text that has ever been
authored or published**. Without it the server has no idea what has already
been used and can start repeating itself.

It must reach the host. Either:

- commit it to the repository (`.gitignore` explicitly keeps it), or
- copy it across with the ledger:

```bash
scp data/published.jsonl data/content-history.jsonl \
    user@host:/opt/x-growth-bot/data/
```

Verify on the host after the first deploy:

```bash
curl https://<domain>/health | grep -o '"next_day_queue":[0-9]*'
```

and run the gate directly:

```bash
cd /opt/x-growth-bot && node scripts/check-repeats.mjs $(TZ=America/Los_Angeles date +%Y-%m-%d)
```

A healthy result looks like:

```
[repeats] OK - 60 posts today, 545 texts in history, 0 repeats
```
