# The server, with the harness programs it runs. Build it yourself and keep it to yourself: Claude Code's licence
# does not let us, or you, publish an image that contains it.
# By digest, so the same commit always builds on the same base.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
COPY vendor vendor
COPY packages/core/package.json packages/core/
COPY packages/harnesses/package.json packages/harnesses/
COPY packages/client/package.json packages/client/
COPY packages/server/package.json packages/server/
RUN pnpm install --frozen-lockfile --prod --filter @levanify/harness-server...

ENV ANTIGRAVITY_BINARY=/opt/antigravity/localharness
COPY packages/harnesses/src/install-antigravity.ts packages/harnesses/src/antigravity-binary.ts packages/harnesses/src/
RUN node packages/harnesses/src/install-antigravity.ts "$ANTIGRAVITY_BINARY" \
  && install -d -o node -g node -m 700 /data

COPY packages/core/src packages/core/src
COPY packages/harnesses/src packages/harnesses/src
COPY packages/server/src packages/server/src

ENV NODE_ENV=production HOST=0.0.0.0 PORT=4700 HARNESS_DATA_DIR=/data
USER node
EXPOSE 4700
HEALTHCHECK --interval=30s --timeout=3s --start-period=60s --start-interval=1s \
  CMD node -e 'fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then(({ ok }) => process.exit(ok ? 0 : 1), () => process.exit(1))'
CMD ["node", "packages/server/src/main.ts"]
