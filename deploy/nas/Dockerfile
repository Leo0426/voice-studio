FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv && rm -rf /var/lib/apt/lists/*
ENV VOICE_STUDIO_CAPTION_HOME=/data/captions
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node scripts/setup-code.mjs ./scripts/
COPY --chown=node:node web/backend ./web/backend/
COPY --chown=node:node web/public ./web/public/
COPY --chown=node:node web/server.mjs ./web/
USER node
CMD ["node", "web/server.mjs"]
