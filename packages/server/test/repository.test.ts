import { readFile } from "node:fs/promises";
import * as adapters from "@levanify/harness-adapters";
import * as client from "@levanify/harness-client";
import * as react from "@levanify/harness-client/react";
import * as core from "@levanify/harness-core";
import { expect, it } from "vitest";
import * as serverPackage from "../src/index.ts";
import { server } from "./support.ts";

/** What this repository says of itself, compared with what the code offers. */

const root = new URL("../../../", import.meta.url);
const read = async (path: string) => JSON.parse(await readFile(new URL(path, root), "utf8"));

const functionsOf = (name: string, module: object) =>
  Object.entries(module).flatMap(([key, value]) =>
    typeof value === "function" ? [`${name}: ${key}`] : [],
  );
/** What is only for whoever works on this repository. */
const ours = [
  "package",
  "build",
  "typecheck",
  "lint",
  "format",
  "standard",
  "bench",
  "test",
  "test:sandbox",
  "check",
];

it("lists in catalogue.json every endpoint, function and command, and nothing else", async () => {
  const catalogue = await read("catalogue.json");
  const listed = (kind: string) => Object.keys(catalogue[kind]).sort();
  const endpoints = server.app.routes
    .filter(({ method }) => method !== "ALL")
    .map(({ method, path }) => `${method} ${path}`);
  expect(listed("endpoints")).toEqual([...new Set(endpoints)].sort());

  const functions = [
    ...functionsOf("harness-core", core),
    ...Object.getOwnPropertyNames(core.Engine.prototype)
      .filter((name) => name !== "constructor")
      .map((name) => `harness-core: Engine.${name}`),
    ...functionsOf("harness-adapters", adapters),
    ...functionsOf("harness-server", serverPackage),
    ...functionsOf("harness-client", client),
    ...functionsOf(
      "harness-client",
      client.createHarnessClient({ baseUrl: "http://localhost" }),
    ).map((name) => name.replace(": ", ": createHarnessClient().")),
    ...functionsOf("harness-client/react", react),
  ];
  expect(listed("functions")).toEqual(functions.sort());

  const { scripts } = await read("package.json");
  const commands = Object.keys(scripts).filter((name) => !ours.includes(name));
  expect(listed("commands")).toEqual(commands.map((name) => `pnpm ${name}`).sort());
});

it("has one version, in every package, in what it tells the harnesses and in the changelog", async () => {
  const { version } = await read("packages/server/package.json");
  for (const name of ["packages/core", "packages/harnesses", "packages/client", "examples/chat"])
    expect((await read(`${name}/package.json`)).version, name).toBe(version);
  const { client } = await import("../../harnesses/src/words.ts");
  expect(client.version).toBe(version);
  const changelog = await readFile(new URL("CHANGELOG.md", root), "utf8");
  expect(changelog.split("\n")[0]).toMatch(new RegExp(`^# v${version.replaceAll(".", "\\.")}\\b`));
});
