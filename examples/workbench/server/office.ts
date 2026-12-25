import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { partOfUs } from "./host.ts";
import type { OfficeSettings } from "./office-server.ts";
import { database, start } from "./processes.ts";
import { address, home, kept, ports, root, secret } from "./settings.ts";

export async function startOffice() {
  const password = await kept("office-password", secret);
  await mkdir(join(home, "office"), { recursive: true });
  await database("harness-workbench-db", ports.officeDatabase, password);
  // Not the launcher in `.bin`: that one would take the signal to stop and leave Bun running.
  const bun = join(root, "node_modules/bun/bin/bun.exe");
  const script = join(import.meta.dirname, "office-server.ts");
  const settings: OfficeSettings = {
    address: address("office"),
    port: ports.office,
    page: address("app"),
    files: join(home, "office/files"),
    database: { port: ports.officeDatabase, password },
    host: partOfUs,
  };
  const env = { OFFICE_SETTINGS: JSON.stringify(settings) };
  await start("office", bun, ["--no-env-file", script], env, address("office"));
}
