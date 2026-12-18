FROM node:22-alpine

# bash and procps are REQUIRED, not optional:
#   bash   - the supervisor script is bash (Alpine ships busybox sh only)
#   procps - provides pgrep, which the supervisor uses for its
#            single-instance guards
# python3 is used by the authored-content fallback.
RUN apk add --no-cache bash procps curl tzdata python3 py3-pip \
  && cp /usr/share/zoneinfo/America/Los_Angeles /usr/share/zoneinfo/

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

# The publisher writes here. Railway rejects the Dockerfile "VOLUME"
# instruction ("use Railway Volumes"), so the directories are only created
# here and the actual persistent mounts are attached by Railway itself.
RUN mkdir -p /app/data/daily /app/logs /app/reports

# IMPORTANT: a volume mounted at /app/data MASKS whatever the image has in
# /app/data. The two ledgers (the repeat ledger and the published-post
# ledger) must therefore be seeded into the volume on first start, or the
# bot would not know what has already been posted. They are kept in
# /app/seed and copied in by the supervisor when they are missing.
RUN mkdir -p /app/seed/daily \
  && cp data/content-history.jsonl /app/seed/ 2>/dev/null || true \
  && cp data/published.jsonl /app/seed/ 2>/dev/null || true \
  && cp data/daily/*.json /app/seed/daily/ 2>/dev/null || true

ENV NODE_ENV=production \
    TIMEZONE=America/Los_Angeles \
    POST_INTERVAL_MINUTES=30

# The supervisor is PID 1; it keeps the publisher alive and runs the daily cycle.
CMD ["bash", "scripts/supervisor.sh"]
