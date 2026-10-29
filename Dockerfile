# ==============================================================================
# eParkNiyantran - Production Dockerfile for Google Cloud Run
# Multi-stage minimal, secure, non-root Alpine container
# ==============================================================================

FROM node:22-alpine AS runner

# Create app directory
WORKDIR /usr/src/app

# Set production environment
ENV NODE_ENV=production
ENV PORT=8080

# Install dependencies using locked versions
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy application source code
COPY server.js database.js billing.js integrations.js ocr.js logger.js security.js ./
COPY migrations ./migrations
COPY public ./public

# Pre-create data directory for in-container SQLite demo storage and ensure node ownership
RUN mkdir -p /usr/src/app/data && chown -R node:node /usr/src/app

# Run as unprivileged node user (least-privilege security principle)
USER node

# Expose standard Cloud Run container port
EXPOSE 8080

# Container healthcheck
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health', (r) => { if (r.statusCode !== 200) process.exit(1); })"

# Launch server
CMD ["node", "server.js"]
