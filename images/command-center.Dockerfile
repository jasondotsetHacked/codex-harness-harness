FROM node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM base AS runtime
ENV NODE_ENV=production
RUN npm ci --omit=dev --ignore-scripts \
    && install -d -m 0700 -o node -g node /var/lib/chh /var/run/chh \
    && touch /var/lib/chh/.volume /var/run/chh/.volume \
    && npm cache clean --force
COPY --from=build /app/dist/src ./dist/src
COPY console ./console
USER node
CMD ["node", "dist/src/command-server.js"]
