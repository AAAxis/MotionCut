# MotionCut explainer renderer (Remotion + headless Chrome) for Azure Container Apps.
FROM node:22-bookworm-slim

# Chrome Headless Shell runtime libraries, plus fonts for every script and colour emoji.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libnss3 libdbus-1-3 libatk1.0-0 libgbm-dev libasound2 libxrandr2 libxkbcommon-dev \
      libxfixes3 libxcomposite1 libxdamage1 libatk-bridge2.0-0 libpango-1.0-0 libcairo2 libcups2 \
      fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
# Remotion's compositor binaries are optional dependencies, so install them too.
RUN npm ci
RUN npx remotion browser ensure

COPY src ./src
COPY public ./public
COPY server ./server
# Bundle the composition once at build time; each render reuses it.
RUN node server/bundle.mjs

ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["node", "server/server.mjs"]
