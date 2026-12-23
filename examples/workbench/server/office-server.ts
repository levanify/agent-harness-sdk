/** Agent Office, from its published package. Runs in Bun, as a process of its own. */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { startServer } from "@office/server";

export type OfficeSettings = {
  address: string;
  port: number;
  page: string;
  files: string;
  database: { port: number; password: string };
  /** Where the key goes with which the workbench signs its user in. */
  keyFile: string;
};
const settings: OfficeSettings = JSON.parse(process.env.OFFICE_SETTINGS ?? "");
const { address, port, page, files, keyFile } = settings;
const { password } = settings.database;

const { firstLink } = await startServer({
  address,
  port,
  files,
  database: {
    owner: `postgres://office_owner:${password}@localhost:${settings.database.port}/office`,
    password,
  },
  alsoFrom: [page],
});

// Only the first start gives a link. It makes the organisation.
if (firstLink && !existsSync(keyFile)) {
  const send = async (path: string, body: object, cookie = "") => {
    const answer = await fetch(address + path, {
      method: "POST",
      headers: { origin: address, "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    });
    if (!answer.ok) throw new Error(`${path} answered ${answer.status}: ${await answer.text()}`);
    return answer;
  };
  const key = new URL(firstLink).hash.slice("#key=".length);
  const account = { email: "owner@workbench.example", password, name: "Workbench" };
  const { arrival } = await (await send("/sign-in/new", { ...account, key })).json();
  const founded = await send("/sign-in/found", { arrival, name: "Workbench" });
  const cookie = founded.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const made = await send("/v1/signing-keys", { name: "Workbench" }, cookie);
  await writeFile(keyFile, await made.text(), { mode: 0o600 });
}
