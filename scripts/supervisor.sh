#!/usr/bin/env bash
# Supervisor for the X growth bot.
#  - keeps a publisher running (restarting it if it dies)
#  - runs the daily cycle (research -> generate -> publish) once per local day
#  - never allows two publishers at once (publish.mjs also holds a lock file)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1
mkdir -p logs data

# Seed the persistent volume with the ledgers the bot needs to avoid
# repeating itself and re-posting old content. A volume mounted over
# /app/data hides the copies baked into the image, so they are restored
# from /app/seed whenever they are missing.
if [ -d /app/seed ]; then
  for ledger in content-history.jsonl published.jsonl; do
    if [ ! -s "data/$ledger" ] && [ -s "/app/seed/$ledger" ]; then
      cp "/app/seed/$ledger" "data/$ledger" && echo "seeded data/$ledger from /app/seed"
    fi
  done
  # The content and research snapshots let the publisher start immediately
  # (with source media) instead of waiting for the next daily cycle.
  if [ -d /app/seed/daily ]; then
    mkdir -p data/daily
    cp -rn /app/seed/daily/. data/daily/ 2>/dev/null || true
    echo "seeded data/daily from /app/seed/daily"
  fi
fi
LOCK="$ROOT/data/supervisor.lock"
PIDFILE="$ROOT/data/supervisor.pid"

# The lock lives on the persistent volume, so it survives a container
# restart. PIDs do NOT: the new container usually runs the supervisor as
# pid 1, exactly like the old one, so a plain "kill -0 <pid>" check sees
# its OWN pid and concludes that a supervisor is already running - the
# container then exits immediately and Railway restarts it in a loop.
#
# The lock therefore records "<pid> <process-start-time>". The start time
# (field 22 of /proc/<pid>/stat, in ticks since boot) differs between the
# old and the new container, so a lock left over from a previous container
# is correctly recognised as stale.
proc_start_time() {
  local pid="$1" stat_line
  [ -r "/proc/$pid/stat" ] || return 1
  stat_line="$(cat "/proc/$pid/stat" 2>/dev/null || true)" || return 1
  # Drop the "pid (comm) " prefix; starttime is then the 20th field.
  stat_line="${stat_line##*) }"
  printf '%s' "$stat_line" | awk '{print $20}'
}

proc_cmdline() {
  local pid="$1"
  [ -r "/proc/$pid/cmdline" ] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || return 1
}

# lock_is_live <pid> <recorded-start-time> <expected-cmdline-substring>
#
# Returns 0 when the recorded pid really is the process that wrote the lock,
# and non-zero when the lock is stale. On Linux the command line is checked
# (an unrelated process that happens to reuse the pid is not our process)
# and the start time is compared when one was recorded. On macOS there is no
# /proc, so the plain pid check is used, which is the historic behaviour.
lock_is_live() {
  local pid="$1" start="$2" expect="$3" cmd cur
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmd="$(proc_cmdline "$pid" 2>/dev/null || true)"
  if [ -n "$cmd" ]; then
    case "$cmd" in
      *"$expect"*) ;;
      *) return 1 ;;
    esac
    if [ -z "$start" ] || [ "$start" = "0" ]; then return 0; fi
    cur="$(proc_start_time "$pid" || true)"
    [ "$cur" = "$start" ] || return 1
    return 0
  fi
  return 0
}

LOCK_PID=""
LOCK_START=""
if [ -f "$LOCK" ]; then
  LOCK_PID="$(cut -d' ' -f1 "$LOCK" 2>/dev/null || true)"
  LOCK_START="$(cut -d' ' -f2 "$LOCK" 2>/dev/null || true)"
fi

if [ "$LOCK_PID" != "$$" ] && lock_is_live "$LOCK_PID" "$LOCK_START" "supervisor.sh"; then
  echo "Supervisor already running (pid $LOCK_PID)."
  exit 0
fi

echo "$$" > "$PIDFILE"
# Record the pid together with its start time (see proc_start_time).
printf '%s %s\n' "$$" "$(proc_start_time $$ || echo 0)" > "$LOCK"
# Belt and braces: a stale supervisor may have lost its lock file.
# Match ONLY the supervisor process itself ("bash scripts/supervisor.sh"), not
# wrappers such as launchd's "/bin/bash -lc ... bash scripts/supervisor.sh".
EXISTING_SUP="$(pgrep -x -f "bash scripts/supervisor.sh" | grep -v "^$$\$" | head -1 || true)"
if [ -n "${EXISTING_SUP:-}" ] && kill -0 "$EXISTING_SUP" 2>/dev/null; then
  echo "Another supervisor is already running (pid $EXISTING_SUP)."
  exit 0
fi
PUBLISHER_PID=""
HEALTH_PIDFILE="$ROOT/data/health.pid"
STAMP_FILE="$ROOT/data/last-daily.txt"
# Resume the daily-cycle marker so a restart does not re-run the cycle for a
# day that was already handled.
LAST_DAILY="$(cat "$STAMP_FILE" 2>/dev/null || true)"

cleanup() {
  [ -n "$PUBLISHER_PID" ] && kill "$PUBLISHER_PID" 2>/dev/null
  rm -f "$LOCK" "$HEALTH_PIDFILE"
}
trap cleanup EXIT INT TERM

# Resolve the node binary. launchd does not load the shell profile, so nvm's
# node is not on PATH there ("nohup: node: No such file or directory").
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  for candidate in "$HOME"/.nvm/versions/node/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "Could not find node; cannot start publisher." >&2
  exit 1
fi
export PATH="$(dirname "$NODE_BIN"):$PATH"

# Health endpoint for remote monitoring (GET /health).
#
# The process is tracked with a PID file rather than a command-line match.
# `pgrep -x -f "node ..."` never matched the real process, because the
# command line starts with the full interpreter path
# (/Users/mac/.nvm/.../bin/node), not the literal string "node". The guard
# therefore always thought the server was dead and started a new one every
# 60 seconds, each of which died on "address already in use".
start_health_server() {
  # HEALTH_PORT=0 disables the health endpoint. On Railway, PORT is
  # provided by the platform and the health server binds to it.
  if [ "${HEALTH_PORT:-0}" = "0" ] && [ -z "${PORT:-}" ]; then return; fi
  local existing existing_start current_start
  existing="$(cut -d' ' -f1 "$HEALTH_PIDFILE" 2>/dev/null || true)"
  existing_start="$(cut -d' ' -f2 "$HEALTH_PIDFILE" 2>/dev/null || true)"
  # Same stale-PID problem as the supervisor lock: the pid file lives on the
  # volume and the pids of the previous container are meaningless here.
  if [ "$existing" != "$$" ] && lock_is_live "$existing" "$existing_start" "health-server.mjs"; then
    return
  fi
  # `tee` keeps the file for local runs AND streams to stdout so Railway's
  # log viewer shows the bot's activity in real time.
  # Process substitution (not a plain pipe) keeps $! pointing at the node
  # process, so the PID file tracks the real server and the kill in
  # cleanup() actually stops it.
  nohup "$NODE_BIN" "$ROOT/scripts/health-server.mjs" > >(tee -a "$ROOT/logs/health.log") 2>&1 &
  printf '%s %s\n' "$!" "$(proc_start_time "$!" || echo 0)" > "$HEALTH_PIDFILE"
  echo "Started health server pid $! at $(date)"
}

start_publisher() {
  # Only start a publisher if one is not already running for this project.
  # (A previous supervisor can survive a kill, and two publishers would
  #  double-post.)
  local existing
  existing="$(pgrep -x -f "${NODE_BIN} ${ROOT}/src/publish.mjs" | head -1 || true)"
  if [ -n "${existing:-}" ] && kill -0 "$existing" 2>/dev/null; then
    PUBLISHER_PID="$existing"
    echo "Publisher already running (pid $existing); not starting another."
    return
  fi
  rm -f "$ROOT/data/publish.lock"
  nohup "$NODE_BIN" "$ROOT/src/publish.mjs" > >(tee -a "$ROOT/logs/publish.log") 2>&1 &
  PUBLISHER_PID=$!
  echo "Started publisher pid $PUBLISHER_PID at $(date)"
}

while true; do
  # Restart the publisher if it is not running.
  if [ -z "$PUBLISHER_PID" ] || ! kill -0 "$PUBLISHER_PID" 2>/dev/null; then
    # clear stale lock so a fresh publisher can start
    rm -f "$ROOT/data/publish.lock"
    start_publisher
  fi

  # Keep the health endpoint alive.
  HEALTH_ALIVE=0
  if [ -f "$HEALTH_PIDFILE" ]; then
    HPID="$(cut -d' ' -f1 "$HEALTH_PIDFILE" 2>/dev/null || true)"
    HSTART="$(cut -d' ' -f2 "$HEALTH_PIDFILE" 2>/dev/null || true)"
    if lock_is_live "${HPID:-}" "${HSTART:-}" "health-server.mjs"; then HEALTH_ALIVE=1; fi
  fi
  if [ "$HEALTH_ALIVE" != "1" ]; then
    start_health_server
  fi

  # Daily cycle: 04:12 local time, once per day.
  # Use the SAME local content day as research/generate/publish (America/Los_Angeles),
  # not the machine's UTC-based date, otherwise the cycle targets the wrong day.
  TODAY="$(TZ="${TIMEZONE:-America/Los_Angeles}" date +%Y-%m-%d)"
  STAMP="$(TZ="${TIMEZONE:-America/Los_Angeles}" date +%H%M)"
  CONTENT_FILE="$ROOT/data/daily/content-$TODAY.json"
  # Regenerate when the day's content is missing OR when it was produced
  # BEFORE today's 04:12 cut-off (for example a rehearsal file). A content
  # file written before the cut-off was not built from that day's fresh
  # research, so it must be rebuilt.
  NEED_CYCLE=0
  if [ ! -f "$CONTENT_FILE" ]; then
    NEED_CYCLE=1
  elif "$NODE_BIN" "$ROOT/scripts/published-today.mjs" >/dev/null 2>&1; then
    # This day has already started publishing. Never regenerate it: doing so
    # would discard the posts already queued for later in the day.
    NEED_CYCLE=0
  else
    # BSD date (-j -f) on macOS, GNU date (-d) on Linux/Alpine. The old
    # BSD-only form silently produced 0 on the container, which disabled the
    # stale-content check entirely.
    CUTOFF="$(TZ="${TIMEZONE:-America/Los_Angeles}" date -j -f "%Y-%m-%d %H:%M" "$TODAY 04:12" +%s 2>/dev/null \
      || TZ="${TIMEZONE:-America/Los_Angeles}" date -d "$TODAY 04:12" +%s 2>/dev/null \
      || echo 0)"
    # BSD stat uses -f %m for mtime; GNU stat (Linux/Alpine) uses -c %Y.
    # BusyBox `stat -f %m` PRINTS AN ERROR BUT STILL EXITS 0 with filesystem
    # info, so the BSD form cannot be tried first. Each form is therefore
    # tried and the result is validated as an integer.
    FILE_MTIME="$(stat -c %Y "$CONTENT_FILE" 2>/dev/null || true)"
    case "$FILE_MTIME" in (*[!0-9]*|"") FILE_MTIME="$(stat -f %m "$CONTENT_FILE" 2>/dev/null || true)" ;; esac
    case "$FILE_MTIME" in (*[!0-9]*|"") FILE_MTIME=0 ;; esac
    if [ "$CUTOFF" -gt 0 ] && [ "$FILE_MTIME" -lt "$CUTOFF" ]; then
      NEED_CYCLE=1
    fi
  fi
  if [ "$STAMP" \> "0412" ] && [ "$LAST_DAILY" != "$TODAY" ] && [ "$NEED_CYCLE" = "1" ]; then
    LAST_DAILY="$TODAY"
    echo "$TODAY" > "$STAMP_FILE"
    echo "Running daily cycle for $TODAY at $(date)"
    # stop the publisher so the daily run owns the queue
    kill "$PUBLISHER_PID" 2>/dev/null
    wait "$PUBLISHER_PID" 2>/dev/null
    PUBLISHER_PID=""
    rm -f "$ROOT/data/publish.lock"
    "$NODE_BIN" "$ROOT/scripts/run-daily.mjs" 2>&1 | tee -a "$ROOT/logs/daily.log"
    echo "Daily cycle finished at $(date)"
    rm -f "$ROOT/data/publish.lock"
  fi

  sleep 60
done
