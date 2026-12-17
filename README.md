# X Growth Bot for @thompsonlaid

A research-first content engine for the conservative, Christian, Republican X account `@thompsonlaid`.

## Current operating rules

- Produces **40 original post candidates per day** in this mix:
  - 16 Trump/Republican posts
  - 12 Jesus/faith posts
  - 8 breaking-news posts
  - 4 human-trafficking posts
- Research is read-only through `agent-reach`.
- Current-event posts must cite an eligible source post.
- Breaking-news posts need at least two distinct eligible sources.
- Original captions are checked against source text and rejected if too similar.
- Faith posts must end with a genuine question.
- Original posts can publish automatically through the official X API after OAuth setup.
- Reply drafts are generated for review but **mass automatic replies are not published**. Configure `automaticReplies: false` in `config/policy.json` to keep this protection enabled.

## Status

- Target: `@thompsonlaid`
- Fox News: configured
- Additional source handles: `MAGAVoice`, `GuntherEagleman`
- X API OAuth: not configured
- LLM endpoint: not configured
- Publishing: disabled until both credentials are present

## Files

- `config/sources.json` — monitored handles and search queries
- `config/policy.json` — voice, content mix, publishing limits, and safety rules
- `src/research.mjs` — read-only collection through agent-reach
- `src/generate.mjs` — generation and validation
- `src/publish.mjs` — official X API v2 publishing for validated original posts
- `scripts/run-daily.mjs` — research → generate → publish pipeline
- `data/daily/` — daily research and generated content
- `data/published.jsonl` — permanent publication ledger

## Credentials

Copy `.env.example` to `.env`, then set values locally. Never commit `.env` and never paste credentials into chat.

### X API

The target account needs an X developer app with OAuth 2.0 user context and these scopes:

```text
tweet.read tweet.write users.read offline.access
```

For the current X developer dashboard, use the OAuth 1.0a user flow. Save the **Consumer Key** and **Consumer Secret** locally, then run:

```bash
npm run set-env -- X_API_KEY
npm run set-env -- X_API_SECRET
npm run oauth1
```

The browser authorization flow verifies the account is `@thompsonlaid` and writes `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`, and `X_USER_ID` directly to the local `.env`. The app-level Bearer Token is not used.

The publisher verifies that authorization belongs to `@thompsonlaid` and refuses to run otherwise.

### LLM

`src/generate.mjs` expects an OpenAI-compatible chat-completions endpoint:

```dotenv
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=...
LLM_MODEL=...
```

## Commands

```bash
npm install
npm run research
npm run generate
npm run publish -- --dry-run
npm run publish -- --once
npm run daily
npm run oauth1
```

`npm run publish` assigns each source-derived post an individual delay of roughly 20–60 minutes after the monitored account's publication, then enforces a minimum gap of 30 minutes between account posts. Faith and general posts are distributed across the remaining schedule rather than released together. Forty posts take approximately 20 hours.

## Deployment

Run the pipeline on a small always-on host and schedule it once daily. For 24/7 posting, run `npm run publish` as a supervised service and generate fresh content once per day.

A sample systemd unit:

```ini
[Unit]
Description=X growth bot
After=network-online.target

[Service]
WorkingDirectory=/opt/x-growth-bot
ExecStart=/usr/bin/node scripts/run-daily.mjs
Restart=always
RestartSec=30
EnvironmentFile=/opt/x-growth-bot/.env

[Install]
WantedBy=multi-user.target
```

## Monitored sources

- `FoxNews`
- `MAGAVoice`
- `GuntherEagleman`

The two user-designated accounts may be quoted with attribution; they are not automatically treated as official government sources. Fox News remains a separate source.


## OAuth callback (important)

The app now uses a **permanent loopback callback**: `http://127.0.0.1:8767/callback`.

- Registered in the X developer console alongside the legacy tunnel URL.
- A quick Cloudflare tunnel rotates its hostname on every restart, and X rejects
  any callback URI that is not registered exactly -> "Something went wrong" on
  the authorize page. The loopback URI never changes, so this cannot recur.
- `scripts/tunnel.sh` is kept only for serving the Terms/Privacy pages; it
  forces `--protocol http2` because QUIC/UDP is unreliable on this network.

### Why media uploads failed before

The app was created with **Read-only** app permissions (`accessLevel:
READ_ONLY`). Text posting worked, but `POST /2/media/upload` returned
**403 Forbidden**. The app permissions are now **Read and write**, and the
OAuth request includes the `media.write` scope (a separate scope from
`tweet.write`).


## Media attachments (source media from MAGAVoice / GuntherEagleman)

The publisher attaches the **original media from the source post**:

| Source media | Handling |
|---|---|
| Video (`amplify_video`) | the **highest-resolution mp4** is downloaded and re-uploaded as a real `tweet_video` (chunked v2 flow) |
| Photo (`pbs.twimg.com/media/...`) | downloaded, re-uploaded, attached to our post |

Video upload uses the v2 chunked protocol:
`POST /2/media/upload/initialize` -> `POST /2/media/upload/{id}/append` (4 MB chunks)
-> `POST /2/media/upload/{id}/finalize` -> poll `GET /2/media/upload?command=STATUS`
until the media reports `succeeded` (a `pending` media_id is rejected by
`POST /2/tweets`).

**Why not quote-post?** X returns `403 Authorization Error`:
> You can only reply to or quote posts where you are mentioned or are the author.

So quoting third-party tweets is not possible through the API. Attaching the
source image / video preview is the working equivalent.

`media.write` is a **separate scope** from `tweet.write` and the app must also
have **Read and write** app permissions — otherwise `POST /2/media/upload`
returns `403 Forbidden` even though text posting works.

## Automatic re-authorization

```bash
npm run authorize
```

Runs the whole OAuth 2.0 PKCE flow without any clicks: starts the local
listener on `127.0.0.1:8767`, drives the dedicated CloakBrowser profile (which
holds the logged-in `@thompsonlaid` session), ticks the trust box, clicks
**Authorize app**, and stores the rotated tokens in `.env` + `data/x-token.json`.

The callback is the **permanent loopback URI** `http://127.0.0.1:8767/callback`,
registered in the developer console. A rotating tunnel hostname can never break
the flow again.


## Video resolution: the full quality ladder

The scraper only ever captures the **480x270** rendition that is embedded in the
tweet HTML. X publishes a full ladder, exposed by the API on
`media.fields=variants`:

```
GET /2/tweets/:id?expansions=attachments.media_keys&media.fields=type,variants,width,height
```

Real ladders observed on the monitored accounts:

| Account | Ladder (high -> low) | Used |
|---|---|---|
| MAGAVoice | 1320x902, 1052x720, 526x360, 394x270 | 1320x902 |
| MAGAVoice | 1920x1080, 1280x720, 640x360, 480x270 | **1920x1080** |
| GuntherEagleman | 1280x720, 640x360, 480x270 | **1280x720** |
| MAGAVoice (vertical) | 1248x1664, 480x640, 320x426 | 1248x1664 |

`resolveBestVideoUrl()` picks the highest-pixel-count mp4 variant; the scraped
URL is only a fallback. `uploadVideo()` then pushes it through the chunked v2
protocol and waits for `processing_info.state === "succeeded"`.

Note: `media.fields=video_info` is **not a valid field** (X returns HTTP 400);
the correct field name is **`variants`**. The standalone `GET /2/media/:key`
endpoint additionally requires project enrollment, so the ladder is read through
the tweet expansion endpoint instead.


## Reliable high-resolution video downloads

1080p renditions are 20-50 MB and take 30-60 s to pull from the CDN, so the
transfer is:

- **streamed to disk**, never buffered in memory
- **retried 3x with backoff** against the flaky `video.twimg.com` CDN
- **walked down the resolution ladder** on failure (1080p -> 720p -> 480x270),
  and only then falls back to the preview still

A CDN blip therefore never costs you the attachment.

## Fixing the "no media" posts

Two bugs were making posts go out with no attachment at all:

1. **Single-snapshot research.** The publisher loaded only today's research
   file, but the content file references sources from the **last 4 days**, so
   most source tweets (and their media) were unreachable. It now loads and
   merges the last 4 snapshots (584 sources).
2. **Restrictive author allowlist.** Only `GuntherEagleman` and `MAGAVoice`
   media could be attached. `FoxNews` (28 media-bearing posts) is now included.

Combined effect: **0 of 30** remaining posts could attach media before;
**16 of 30** can now.


## Token safety (read before running two copies)

X **rotates the refresh token on every refresh** and immediately invalidates
the old one. This has one hard rule:

> **Never run two copies of the bot against the same X app.**

If a test copy refreshes the token, the production copy's refresh token is
dead and the bot stops with:

```
X token refresh failed (400): Value passed for the token was invalid.
```

The cache file `data/x-token.json` is **authoritative**; `.env` is only a
convenience mirror. If the two disagree, the cache wins and the bot logs
`Stale X_REFRESH_TOKEN in .env`.

**Recovery:** copy the newer `refresh_token` from whichever copy has it into
the other copy's `data/x-token.json` and `.env`.

To test against a server-like environment, use a **separate X app** with its
own credentials, or copy the credentials and accept that you must re-sync the
rotated token afterwards.

---

## Production hardening summary

| Concern | Fix |
|---|---|
| Research needed a local browser | Official X API (`RESEARCH_BACKEND=api`) — works anywhere |
| Missing Node on servers | Resolved at runtime; image installs Node 22 |
| Alpine lacked `bash`/`pgrep` | Dockerfile installs `bash` + `procps` |
| Refresh token lost on restart | Cache file is authoritative; `.env` write failures are non-fatal |
| Read-only filesystem | `.env` mirroring wrapped in try/catch |
| Transient network failures | 3x retry with backoff on refresh and on video downloads |
| Video CDN drops 20-50 MB files | Streamed to disk, retried, ladder fallback |
| Daily cycle aborts if a topic won't resolve | Evergreen substitution instead of crashing |
| Unsourced current-event posts | Validator rejects them; evergreen exemption requires no time-sensitive markers |
| No way to check the bot remotely | `GET /health` on port 8787 |


## The daily cycle is self-healing

An unattended server cannot afford a failed daily cycle — it means the account
silently stops posting. So the pipeline now repairs itself instead of aborting:

```
research -> author/generate -> validate
                             | fail
                             v
                          repair  ->  validate  ->  publish
                                             | fail
                                             v
                                    publish the validated subset only
```

`scripts/repair-content.mjs` substitutes an **evergreen** post (one that
asserts no time-sensitive fact, from `config/evergreen.json`) for anything
that fails validation:

| Validation failure | Repair |
|---|---|
| Cited source does not support the claim | evergreen substitute |
| Post too similar to a source | evergreen substitute |
| Duplicate / too long | evergreen substitute |
| Reply draft failed | evergreen substitute |

The validator is strict on purpose. Two checks were added specifically to
catch real-world problems:

- **Source support check** — the cited source must contain the post's key
  terms, so a loosely-matched article cannot be attached to a specific claim.
- **Two-source rule** — breaking news still needs two independent eligible
  sources, unless the post is evergreen (and asserts no current event).

### Rehearsing a future day safely

To prove tomorrow's cycle works before it matters, run it against a timezone
that is already on the next calendar day:

```bash
cd /tmp/rehearsal && TIMEZONE=Asia/Tokyo PUBLISH_DRY_RUN=1 node scripts/run-daily.mjs
```

**Always set `X_TOKEN_READONLY=1` in a rehearsal copy and blank its
`X_REFRESH_TOKEN`.** Refreshing rotates the refresh token and invalidates the
production copy's token, which silently kills the publisher. The
`X_TOKEN_READONLY=1` guard makes a rehearsal refuse to refresh instead.


## Nothing is ever posted twice

The account used to run out of fresh material. The generator held a fixed bank
of 40 templates, so every day produced the SAME 40 texts; the publisher then
skipped the ones it had already posted and the daily queue quietly shrank
toward zero. That is fixed, and it no longer depends on a hosted deployment.

### How content is produced now

The generator is **compositional**, not a template list:

```
post = lead + fact-anchor + close            (sourced, fresh fact)
post = lead + evergreen-body + close          (no time-sensitive claim)
```

- The **fact anchor** is a short clause lifted from that day's research, with
  the main verb substituted so the wording is original. It must come from a
  source at least six words longer than the anchor, otherwise the anchor *is*
  the source and the post comes out as a near-copy.
- The **lead** and **close** come from `config/framing.json` (hundreds of
  original lines across four categories).
- Every candidate is checked for similarity against **every** source in the
  pool, not just the one it cites.
- Sources rotate by usage count (max 3 uses), so a source is not burned
  forever but a fresh one is always preferred.

### The repeat gate

`data/content-history.jsonl` is an append-only ledger of **every text ever
authored or published**. `scripts/check-repeats.mjs` is a hard gate that runs
before publishing and refuses the day if any text has ever been used before.

```
[repeats] OK - 60 posts today, 545 texts in history, 0 repeats
```

The publisher also reports skipped repeats loudly instead of silently
dropping them, so a shrinking queue can never hide again.

### Measured behaviour

10 consecutive days with fresh research arriving each morning, exactly as
production does:

| Day | Originals | Reply drafts | Sourced | Evergreen | Validation | Repeats |
|---|---|---|---|---|---|---|
| 1 | 40 | 20 | 29 | 11 | 0 errors | 0 |
| 2 | 40 | 20 | 35 | 5 | 0 errors | 0 |
| 3 | 40 | 20 | 30 | 10 | 0 errors | 0 |
| 4 | 40 | 20 | 32 | 8 | 0 errors | 0 |
| 5 | 40 | 20 | 29 | 11 | 0 errors | 0 |
| 6 | 40 | 20 | 29 | 11 | 0 errors | 0 |
| 7 | 40 | 20 | 29 | 11 | 0 errors | 0 |
| 8 | 40 | 20 | 28 | 12 | 0 errors | 0 |
| 9 | 40 | 20 | 28 | 12 | 0 errors | 0 |
| 10 | 40 | 20 | 29 | 11 | 0 errors | 0 |

Sourced posts carry a fresh fact from that morning's research. Evergreen posts
are values commentary that assert no time-sensitive claim. Faith posts always
end with a question, as the validator requires.

### Daily cycle safety

- The cycle always **composes new content**; it never reuses a content file.
- It will not regenerate a day that has already started publishing
  (`scripts/published-today.mjs`), so queued posts are never discarded.
- If validation fails, the content is **repaired** and re-validated; if it
  still fails, only the validated subset is published.
- If the repeat gate fails, the day is **not published at all**.


## The December 15 outage, and what it taught us

The account went quiet for three days (last post 2026-12-12, next attempt
2026-12-15). Two independent causes were found, only one of which was
visible in the logs.

| Cause | Symptom | Fix |
|---|---|---|
| **X API credits depleted** | `HTTP 402 credits depleted` on every publish | The publisher now backs off 15 minutes and retries in place instead of crashing and being restarted every 60 s. `npm run credits` reports the balance; `/health` exposes `publisher_state.credits_depleted`. |
| **`ReferenceError: label is not defined`** | The publisher crashed the moment a video rendition failed to download, so the whole queue stalled. `label` was declared inside a `try` block and read in its `catch`. | The declaration was moved out of the `try`. A media failure must never be able to stop publishing. |
| **Silent variant-lookup failure** | `fetchVideoVariants` returned `[]` on any non-OK response, so a failing lookup looked like "no HD available" and silently dropped to a low-resolution rendition. | The HTTP status is now logged, and the rendition ladder is taken from the research snapshot instead of a separate billable API call. |
| **Research produced an empty day** | A transient network failure yielded 0 items for the whole day and the content silently fell back to stale sources. | A thin result is now retried up to 3 times with a backoff, and a billing error fails fast instead of spinning. |
| **Backlog burst** | After an outage every past-due post was due at once and would have fired back-to-back - which looks like spam. | The policy's minimum gap between posts is now enforced even when catching up: the publisher never posts two originals closer than `minimumMinutesBetweenOriginalPosts`. |

### Two ways to check the bot is alive

```bash
npm run credits     # can the account spend credits right now?
curl -s localhost:8787/health | jq .publisher_state
```

`/health` reports `posts_today`, `queue_depth`, `next_day_queue`,
`last_post`, the token expiry and `publisher_state`, so an outage is visible
without reading a log file.

### What still needs a human

Only one thing can be fixed from outside the code: **the X API credit
balance**. Everything else - research, generation, validation, repeat
checking, scheduling, media, retries and health reporting - runs unattended.


## The $10.08 lesson: how X pay-per-use actually bills

On 2026-12-12 the account spent **$10.08 in a single day** and the balance
went to **-$0.08**, which blocked all posting. The X console's own usage API
gave the exact breakdown:

| Category | Count | Unit price | Cost |
|---|---|---|---|
| **User** expansion objects | 458 | $0.01 | **$4.58** |
| **Post** expansion objects | 742 | $0.005 | **$3.71** |
| **Media** expansion objects | 263 | $0.005 | **$1.31** |
| Base reads | 233 | $0.005 | $1.17 |
| `PostCreate` (the actual posting) | 29 | $0.015 | **$0.43** |
| `ContentManage` (media uploads) | 8 | $0.005 | $0.04 |
| | | | **$10.08** |

**Only 4% of the money was spent posting.** The rest was research.

### The cause

Every search was sent with:

```
expansions=attachments.media_keys,author_id
media.fields=type,variants,width,height,url,preview_image_url
```

X bills **every object returned through an expansion separately**, at that
resource's standard rate. A single 30-result search therefore became:
30 posts ($0.005) + 30 users (**$0.01**) + N media ($0.005). With 13
queries a day that is 1,463 separately billed objects.

X had warned about this in their own console since October:

> *Expansions will count toward Pay-Per-Use usage from Nov 22 ... objects
> returned through expansions (posts, users, media, polls and places) will be
> billed at the standard Pay-Per-Use rate for that resource, the same as
> direct lookups.*

### The fix

- **Searches now request no expansions at all.** The tweets stay in `data`
  and are covered by the single request charge instead of being billed one
  object at a time.
- **Authors are resolved with one lookup per monitored account per run**
  (`/2/users/by/username/:handle`). The publisher only ever attaches media
  for a small allowlist, so there is no reason to expand every author.
- **Media is fetched in ONE batched request** for only the candidate tweets
  whose media might actually be used.
- The rendition ladder is stored in the research snapshot, so the publisher
  makes no extra lookup for it.

| | Before | After |
|---|---|---|
| Research per day | ~$10.80 | ~$0.22 |
| Posting per day | $0.60 | $0.60 |
| **Total per day** | **~$11.40** | **~$0.86** |
| **Per month** | ~$342 | **~$26** |

`test/research.test.js` locks this in with a mocked API: it fails if any
search call carries an expansion, and it asserts that media is fetched in
exactly one batched request.

### The cost meter

`src/costMeter.mjs` prices every operation from the console's own pricing
table and records it to `data/cost-log.jsonl`. `/health` now reports:

```json
"cost": { "today": "2026-12-16", "estimated_spend_today": 0.105, "by_type": { ... } }
```

So the spend is visible every day instead of being discovered three days
later through a 402.

### Prices used by the meter

From `https://console.x.com/api/credits/pricing`:

| Request type | Price |
|---|---|
| `PostCreate` | $0.015 |
| `ContentCreateWithUrl` | **$0.20** |
| `ContentManage` | $0.005 |
| `MediaMetadata` | $0.005 |
| `Write` | $0.01 |
| Expanded `Post` object | $0.005 |
| Expanded `User` object | **$0.01** |
| Expanded `Media` object | $0.005 |

A post containing a URL costs **13x** a plain post. The publisher warns
before publishing one and the content generator keeps every post URL-free.
