# =============================================================================
# Yükleme Belgesi — production image for Coolify / Hetzner
#
# Multi-stage build on a glibc (bookworm) Node 20 base. We use a custom
# Dockerfile (NOT Nixpacks) because better-sqlite3 is a native module: it needs
# python3 + make + g++ available at `npm install` time. bookworm-slim (glibc)
# is used instead of alpine (musl) so better-sqlite3's prebuilt binary matches.
# =============================================================================

# ---- build stage -----------------------------------------------------------
FROM node:20-bookworm-slim AS build
WORKDIR /app

# Toolchain for node-gyp / better-sqlite3
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Install production deps with a reproducible lockfile install
COPY package*.json ./
RUN npm ci --omit=dev

# App source
COPY . .

# ---- Telegram's Bot API server ----------------------------------------------
# Lets a video over 50 MB reach Telegram as one file (utils/botApiServer.js).
# Prebuilt from github.com/tdlib/telegram-bot-api: compiling it takes more memory
# than a small server has. Pinned, so it changes only on purpose. It is an Alpine
# (musl) program, so it brings its own loader and libraries along.
FROM aiogram/telegram-bot-api:10.5@sha256:95f9e4b96f7a61f78d94c408c6602cc4a43596c77d3e09ed9cfe6dd52097bd17 AS botapi
USER root
RUN mkdir /out \
 && cp /usr/local/bin/telegram-bot-api /out/ \
 && for lib in $(ldd /out/telegram-bot-api | awk '/=>/ {print $3}'); do cp -L "$lib" /out/; done \
 && cp -L /lib/ld-musl-*.so.1 /out/ld-musl.so.1

# ---- runtime stage ---------------------------------------------------------
FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# ffmpeg/ffprobe: report videos are converted to 720p (lib/videos.js)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

# Create the mount points for the persistent volumes and own them as the
# non-root `node` user so SQLite can create app.db-wal / app.db-shm and multer
# can write uploads without EACCES.
RUN mkdir -p /app/data /app/uploads && chown -R node:node /app

COPY --chown=node:node --from=build /app /app
COPY --from=botapi /out /opt/bot-api
# Fails the build, not the running app, should the program not start here.
RUN /opt/bot-api/ld-musl.so.1 --library-path /opt/bot-api /opt/bot-api/telegram-bot-api --version

USER node
EXPOSE 5000

# Default runtime paths (override via Coolify env if you like). These MUST point
# at the persistent volumes mounted in Coolify, or data is lost on redeploy.
ENV DB_PATH=/app/data/app.db
ENV UPLOADS_DIR=/app/uploads

# Container health: hit the unauthenticated /healthz route. node:20-slim has no
# curl/wget, so use a tiny Node probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||5000)+'/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
