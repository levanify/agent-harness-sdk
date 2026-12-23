import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Everything the workbench keeps: databases, keys and logs. Delete it to start over. */
export const home = resolve(import.meta.dirname, "../.data");
export const root = resolve(import.meta.dirname, "..");

export const ports = {
  app: 5180,
  /** Drafts of sites, each at its own name, so that a page an agent wrote cannot reach the app. */
  preview: 5181,
  office: 5182,
  officeDatabase: 5183,
  sites: 5184,
  memory: 5185,
  brain: 5186,
};
export const address = (service: keyof typeof ports) => `http://localhost:${ports[service]}`;
/** Everyone who opens the workbench is this person. */
export const me = { id: "me", name: "You", email: "you@workbench.example" };

/** A value made once and kept, readable by this user only. */
export async function kept(name: string, make: () => string | Promise<string>): Promise<string> {
  const file = join(home, "secrets", name);
  if (existsSync(file)) return readFile(file, "utf8");
  const value = await make();
  await mkdir(join(home, "secrets"), { recursive: true, mode: 0o700 });
  await writeFile(file, value, { mode: 0o600 });
  return value;
}
export const secret = () => randomBytes(32).toString("hex");
