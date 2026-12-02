ARG VOICE_STUDIO_BASE_IMAGE=node:24-bookworm-slim
FROM ${VOICE_STUDIO_BASE_IMAGE}
USER root
RUN if ! command -v ffmpeg >/dev/null || ! dpkg-query -W python3-venv >/dev/null 2>&1; then \
      apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv \
      && rm -rf /var/lib/apt/lists/*; \
    fi
ENV VOICE_STUDIO_CAPTION_HOME=/data/captions
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node vendor/auth-center-oidc ./vendor/auth-center-oidc/
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node scripts/setup-code.mjs scripts/oidc-accounts.mjs ./scripts/
COPY --chown=node:node web/backend ./web/backend/
COPY --chown=node:node web/public ./web/public/
COPY --chown=node:node web/server.mjs ./web/
USER node
CMD ["node", "web/server.mjs"]
