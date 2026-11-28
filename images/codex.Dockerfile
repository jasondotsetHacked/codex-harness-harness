# Development image for the local self-hosted executor.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && npm install -g @openai/codex@0.171.0-alpha.13 \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
