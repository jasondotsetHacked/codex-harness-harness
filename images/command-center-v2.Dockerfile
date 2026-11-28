FROM node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df AS base
WORKDIR /app

FROM base AS backend
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM base AS frontend
WORKDIR /app/console-v2
COPY console-v2/package.json console-v2/package-lock.json ./
RUN npm ci --ignore-scripts
COPY console-v2/ ./
RUN npm run build

FROM base AS runtime-base
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && install -d -m 0700 -o node -g node /var/lib/chh \
    && install -m 0600 -o node -g node /dev/null /var/lib/chh/.volume \
    && npm cache clean --force
COPY --from=backend /app/dist/src ./dist/src
USER node

FROM runtime-base AS worker
CMD ["node", "dist/src/v2/worker.js"]

FROM runtime-base AS command-center
COPY --from=frontend /app/console-v2/dist ./console-v2/dist
CMD ["node", "dist/src/v2/server.js"]