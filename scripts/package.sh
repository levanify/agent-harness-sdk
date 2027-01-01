#!/bin/bash
# Makes the files of a release in ./files: the four packages, and the three that are not on npm and that the
# server needs. With a folder as argument it also installs them there and starts the server once.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf files && mkdir files
pnpm build
for name in core harnesses server client; do
  pnpm -C "packages/$name" pack --pack-destination "$PWD/files" >/dev/null
done
cp vendor/*.tgz files/
files=$PWD/files
(cd files && shasum -a 256 ./*.tgz | sed 's| \./| |' >SHA256SUMS && cat SHA256SUMS)

[ $# -eq 0 ] && exit
mkdir -p "$1" && cd "$1"
node - "$files" <<'JS'
const { readdirSync, writeFileSync } = require("node:fs");
const files = process.argv[2];
const file = (start) => `file:${files}/${readdirSync(files).find((name) => name.startsWith(start))}`;
const use = (...names) => Object.fromEntries(names.map(([name, start]) => [name, file(start)]));
const inside = use(
  ["@agent-access/client", "agent-access-client"],
  ["@agent-kit/database", "agent-kit-database"],
  ["@agent-kit/product", "agent-kit-product"],
  ["@levanify/harness-core", "levanify-harness-core"],
  ["@levanify/harness-adapters", "levanify-harness-adapters"],
);
const dependencies = use(
  ["@agent-access/client", "agent-access-client"],
  ["@levanify/harness-server", "levanify-harness-server"],
  ["@levanify/harness-client", "levanify-harness-client"],
);
const app = { name: "app", private: true, type: "module", dependencies, pnpm: { overrides: inside } };
writeFileSync("package.json", JSON.stringify(app));
JS
pnpm install --prefer-offline
node --input-type=module -e '
  import { createHarnessServer, projectOf } from "@levanify/harness-server";
  import { createHarnessClient } from "@levanify/harness-client";
  import { readPeople } from "@agent-access/client";
  const origin = "http://localhost:4700";
  const people = readPeople({ OWNER_KEY: "x".repeat(32) }, projectOf(origin));
  const server = await createHarnessServer({ people, origin, masterKey: "m".repeat(32), dataDir: "data" });
  const { port, close } = await server.listen(0);
  const refusal = await createHarnessClient({ baseUrl: `http://127.0.0.1:${port}` }).me().catch((error) => error);
  if (refusal.status !== 401) throw refusal;
  await close();
  await server.close();
  console.log("The packages install and start.");
'
