# Pictaria Server — single-container bundle.
# No runtime npm dependencies: the image is Node + the source tree.
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

# The pinned image keeps the Alpine packages of the day it was built. Take the
# security fixes Alpine has published since then for the same Alpine release.
RUN apk upgrade --no-cache

WORKDIR /app

COPY package.json ./
COPY LICENSE ./
COPY src/ src/
COPY public/ public/
COPY prompts/ prompts/
COPY taxonomy/ taxonomy/
COPY bin/ bin/

# COPY keeps the permissions of the checkout. Set them here, so that a private
# checkout (umask 077) still gives an image the node user can read, and no
# checkout gives one it can write. A RUN step works with every builder;
# COPY --chmod with symbolic modes needs a recent one.
RUN chmod -R a+rX,go-w /app

# All persistent state lives in one mountable volume.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4080 \
    DATABASE_PATH=/data/enrichment.sqlite \
    ALBUMS_DATA_FILE=/data/smart-albums.json \
    FRAME_DB_PATH=/data/frame.db \
    SETTINGS_PATH=/data/settings.json \
    WAKE_WORD_MODELS_DIR=/data/wake-word-models \
    INSIGHTS_DB_PATH=/data/insights.sqlite \
    BACKUP_DIR_DEFAULT=/data/backups

RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 4080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" > /dev/null || exit 1

CMD ["node", "src/server.mjs"]
