#!/usr/bin/env bash
# Deploy the X growth bot to a Linux VPS (Ubuntu/Debian).
#
#   sudo bash deploy/install-vps.sh
#
# Installs the app to /opt/x-growth-bot, installs a systemd unit, and leaves
# credentials in /etc/x-growth-bot.env (mode 600) for you to fill in.
set -euo pipefail

APP_USER="${APP_USER:-xbot}"
APP_DIR="/opt/x-growth-bot"
ENV_FILE="/etc/x-growth-bot.env"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Installing system packages"
apt-get update -qq
apt-get install -y -qq nodejs npm python3 python3-pip ffmpeg ca-certificates curl rsync procps

# Node 22 is required (node:sqlite / modern fetch). Use NodeSource if too old.
if [ "$(node -v | cut -d. -f1 | tr -d 'v')" -lt 20 ]; then
  echo "==> Node is too old, installing Node 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi

echo "==> Creating service user"
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "$APP_USER"
fi

echo "==> Installing app to $APP_DIR"
mkdir -p "$APP_DIR"
rsync -a --delete \
  --exclude node_modules --exclude .env --exclude data --exclude logs \
  "$REPO_DIR/" "$APP_DIR/"

cd "$APP_DIR"
npm ci --omit=dev || npm install --omit=dev
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
mkdir -p "$APP_DIR/data/daily" "$APP_DIR/logs" "$APP_DIR/reports"

echo "==> Writing environment template to $ENV_FILE"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<'ENV'
# ---- X API (required) ----
X_CLIENT_ID=
X_ACCESS_TOKEN=
X_REFRESH_TOKEN=
X_USER_ID=618861797
X_USER_NAME=thompsonlaid

# ---- Content generation ----
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=
LLM_MODEL=

# ---- Runtime ----
TIMEZONE=America/Los_Angeles
POST_INTERVAL_MINUTES=30
RESEARCH_BACKEND=api
ENV
  chmod 600 "$ENV_FILE"
fi
chown root:"$APP_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"

echo "==> Installing systemd unit"
sed "s/User=%i/User=$APP_USER/; s/Group=%i/Group=$APP_USER/" \
  "$REPO_DIR/deploy/x-growth-bot.service" > /etc/systemd/system/x-growth-bot.service
systemctl daemon-reload
systemctl enable x-growth-bot

echo
echo "Done. Next steps:"
echo "  1. Add your credentials:  sudo nano $ENV_FILE   (then: sudo chown root:$APP_USER $ENV_FILE && sudo chmod 640 $ENV_FILE)"
echo "  2. Start the service:     sudo systemctl start x-growth-bot"
echo "  3. Check it is running:   sudo systemctl status x-growth-bot"
echo "  4. Follow the logs:       sudo journalctl -u x-growth-bot -f"
echo
echo "The bot will NOT start posting until $ENV_FILE has valid credentials."
