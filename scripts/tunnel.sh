#!/usr/bin/env bash
# Resilient Cloudflare quick tunnel for the OAuth callback.
#
# Problems this fixes:
#  * QUIC (UDP) is unreliable on this network -> tunnel flaps and returns
#    HTTP 530, so the browser lands on a Cloudflare error page. We force
#    --protocol http2 (TCP), which is stable here.
#  * A dead tunnel means a dead callback URL -> the OAuth flow fails with
#    "Something went wrong" on X's side. This script restarts the tunnel and
#    writes the fresh URL to data/tunnel-url.txt + .env (X_REDIRECT_URI).
#
# NOTE: X requires the callback URI to match EXACTLY what is registered in the
# developer portal. When the URL changes, register the new one (the script
# prints it loudly).
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

CLOUDFLARED="${CLOUDFLARED:-$HOME/.local/bin/cloudflared}"
LOCAL_PORT="${LOCAL_PORT:-8767}"
LOG="$ROOT/logs/tunnel.log"
URL_FILE="$ROOT/data/tunnel-url.txt"

mkdir -p "$ROOT/logs" "$ROOT/data"

# Only one tunnel at a time.
if [ -f "$ROOT/data/tunnel.pid" ]; then
  OLD="$(cat "$ROOT/data/tunnel.pid" 2>/dev/null || true)"
  if [ -n "${OLD:-}" ] && kill -0 "$OLD" 2>/dev/null; then
    kill "$OLD" 2>/dev/null || true
    sleep 1
  fi
  rm -f "$ROOT/data/tunnel.pid"
fi

if [ ! -x "$CLOUDFLARED" ]; then
  echo "cloudflared not found at $CLOUDFLARED" >&2
  exit 1
fi

echo "[tunnel] starting (protocol=http2, local=$LOCAL_PORT)" >> "$LOG"
"$CLOUDFLARED" tunnel --url "http://127.0.0.1:$LOCAL_PORT" --protocol http2 --no-autoupdate >> "$LOG" 2>&1 &
TUNNEL_PID=$!
echo "$TUNNEL_PID" > "$ROOT/data/tunnel.pid"

URL=""
for _ in $(seq 1 40); do
  URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | tail -1)"
  if [ -n "$URL" ]; then break; fi
  if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    echo "[tunnel] process died during startup" >> "$LOG"
    exit 1
  fi
  sleep 1
done

if [ -z "$URL" ]; then
  echo "[tunnel] failed to obtain public URL" >> "$LOG"
  exit 1
fi

echo "$URL" > "$URL_FILE"
echo "[tunnel] public URL: $URL" >> "$LOG"

# NOTE: X_REDIRECT_URI is intentionally NOT touched here.
# The OAuth callback uses the permanent loopback URI
# http://127.0.0.1:8767/callback, which never changes and is registered in the
# X developer console. This tunnel only serves the Terms/Privacy pages, so its
# rotating hostname can never break the OAuth flow.

echo "$URL"
