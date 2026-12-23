# The harnesses and the worker that drives them. Build it yourself with `pnpm build-sandbox`:
# Claude Code's licence does not let us publish an image that contains it.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git python3 ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/harnesses/package.json packages/harnesses/
RUN pnpm install --frozen-lockfile --prod --filter @levanify/harness-adapters...

COPY packages/core/src packages/core/src
COPY packages/harnesses/src packages/harnesses/src
ENV ANTIGRAVITY_BINARY=/opt/antigravity/localharness
RUN node packages/harnesses/src/install-antigravity.ts "$ANTIGRAVITY_BINARY" \
  && install -d -o 1000 -g 1000 /workspace /home/agent

ENTRYPOINT ["node", "/app/packages/harnesses/src/sandbox/worker.ts"]
