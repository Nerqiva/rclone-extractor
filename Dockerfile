FROM oven/bun:1.4-slim
# RcloneX is the only runtime binary. The entrypoint refreshes it at startup.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip tar gzip tzdata \
 && curl -fsSL https://raw.githubusercontent.com/Nerqiva/rclonex/main/bin/install-rclonex.sh | bash || { code=$?; \
      if [ "$code" = "3" ]; then echo "rclonex is already the latest release (continuing)"; \
      else echo "rclonex installation failed (exit $code) — aborting build" >&2; exit "$code"; fi; } \
 && rclonex version \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
# Default data directory lives under the app directory, which is owned by the
# runtime user, so SQLite works out of the box even without a mounted volume.
# Pre-create it and give ownership to `bun`. To persist across redeploys either
# mount a volume here (note: a host/Render disk mount is root-owned and may need
# DATA_DIR pointed elsewhere) or use Postgres.
# The app passes --config ${DATA_DIR}/rclone.conf to every RcloneX invocation, so
# /app/data must be writable for a stored rclone.conf working copy (when it is
# not, the working copy falls back to /tmp/app/data). Mount your own
# rclone.conf read-only at /app/data/rclone.conf to use it as-is.
RUN mkdir -p /app/data && chown -R bun:bun /app/data
ENV DATA_DIR=/app/data PORT=8080 TZ=Asia/Omsk
VOLUME /app/data
EXPOSE 8080
USER bun
# The entrypoint refreshes RcloneX to the latest release at every
# container start (best-effort, checksum-verified) and then execs the app.
ENTRYPOINT ["/app/bin/entrypoint.sh"]
CMD ["bun","run","src/server.ts"]
