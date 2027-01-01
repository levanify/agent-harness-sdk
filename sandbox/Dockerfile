# The harnesses and the worker that drives them. Build it yourself with `pnpm build-sandbox`:
# Claude Code's licence does not let us publish an image that contains it.
FROM node:26-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git python3 ripgrep \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
COPY vendor vendor
COPY packages/core/package.json packages/core/
COPY packages/harnesses/package.json packages/harnesses/
RUN pnpm install --frozen-lockfile --prod --filter @levanify/harness-adapters...

ENV ANTIGRAVITY_BINARY=/opt/antigravity/localharness
COPY packages/harnesses/src/install-antigravity.ts packages/harnesses/src/antigravity-binary.ts packages/harnesses/src/
RUN node packages/harnesses/src/install-antigravity.ts "$ANTIGRAVITY_BINARY" \
  && install -d -o 1000 -g 1000 /workspace /home/agent

COPY packages/core/src packages/core/src
COPY packages/harnesses/src packages/harnesses/src

ENTRYPOINT ["node", "/app/packages/harnesses/src/sandbox/worker.ts"]
