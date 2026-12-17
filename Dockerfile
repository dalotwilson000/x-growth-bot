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

# The publisher writes here; mount a volume so state survives redeploys.
RUN mkdir -p /app/data/daily /app/logs /app/reports
VOLUME ["/app/data", "/app/logs"]

ENV NODE_ENV=production \
    TIMEZONE=America/Los_Angeles \
    POST_INTERVAL_MINUTES=30

# The supervisor is PID 1; it keeps the publisher alive and runs the daily cycle.
CMD ["bash", "scripts/supervisor.sh"]
