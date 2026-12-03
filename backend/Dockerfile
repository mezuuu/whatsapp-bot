FROM node:22-bookworm-slim

# Install FFmpeg (with libwebp & libopus support) and ca-certificates
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Use built-in non-root user 'node' (UID 1000, compatible with Hugging Face Spaces)
WORKDIR /app

# Copy package manifests first for better Docker layer caching
COPY --chown=node:node package*.json ./
RUN npm install --omit=dev

# Copy application source
COPY --chown=node:node . .

# Ensure the non-root runtime user (UID 1000) owns the app and writable data directories.
RUN mkdir -p /app/auth_info /app/tmp \
    && chown -R node:node /app \
    && chmod 775 /app/auth_info /app/tmp

USER node

ENV NODE_ENV=production
ENV PORT=7860
ENV AUTH_DIR=/app/auth_info
ENV TMP_DIR=/app/tmp

EXPOSE 7860

CMD ["node", "src/index.js"]
