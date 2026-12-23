import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { importPKCS8, SignJWT } from "jose";
import type { OfficeSettings } from "./office-server.ts";
import { database, start } from "./processes.ts";
import { address, home, kept, me, ports, root, secret } from "./settings.ts";

const keyFile = join(home, "secrets", "office-signing-key.json");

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
    keyFile,
  };
  const env = { OFFICE_SETTINGS: JSON.stringify(settings) };
  await start("office", bun, ["--no-env-file", script], env, address("office"));
  // The key is written just after the server first answers.
  for (let tries = 0; !existsSync(keyFile); tries++) {
    if (tries > 100) throw new Error("Office was not set up. See .data/logs/office.log");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // The agent works as this person, under its own name, so the person sees what it did.
  const agent = () => officeToken({ name: "Assistant", onlyReads: false });
  return { url: `${address("office")}/mcp`, key: await kept("office-agent-key", agent) };
}

/** What the page needs to open the user's files. Only the server can ask for it. */
export async function officeToken(agent?: { name: string; onlyReads: boolean }): Promise<string> {
  const signing = JSON.parse(await readFile(keyFile, "utf8"));
  const message = await new SignJWT({ name: me.name, email: me.email, ...(agent && { agent }) })
    .setProtectedHeader({ alg: signing.algorithm, kid: signing.id })
    .setIssuer(signing.issuer)
    .setAudience(signing.audience)
    .setSubject(me.id)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime("1m")
    .sign(await importPKCS8(signing.privateKey, signing.algorithm));
  const answer = await fetch(`${address("office")}/v1/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message }),
  });
  if (!answer.ok) throw new Error(`Office did not sign you in: ${await answer.text()}`);
  return (await answer.json()).token;
}
