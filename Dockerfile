# Production image for Render (and any Docker host)
# Includes Node.js 22 LTS, ffmpeg, Python 3, and yt-dlp.
FROM node:22-slim

RUN DEBIAN_FRONTEND=noninteractive apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates curl \
  && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --include=dev --no-audit --no-fund

COPY . .
RUN npm run build \
  && npm prune --omit=dev \
  && chown -R node:node /app

ENV NODE_ENV=production
ENV PORT=10000

USER node
EXPOSE 10000

CMD ["node", "server.ts"]
