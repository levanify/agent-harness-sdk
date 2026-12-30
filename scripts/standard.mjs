#!/usr/bin/env node
/**
 * What every Agent Kit repository must have so that an agent can work in it unsupervised.
 * The original is agent-kit/standard/standard.mjs. Copy it unchanged to scripts/standard.mjs.
 * Run: node scripts/standard.mjs [folder]. Exceptions live in standard.json, each with a reason and an end date.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const at = (path) => join(root, path);
const read = (path) => readFileSync(at(path), "utf8");
const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1e8 })
  .split("\0")
  .filter((path) => path && existsSync(at(path)));

/** @type {{ catalogue?: string, skip?: string[], maxLines?: Record<string, number>, exceptions?: { rule: string, path?: string, reason: string, until: string }[] }} */
const settings = existsSync(at("standard.json")) ? JSON.parse(read("standard.json")) : {};
const problems = [];
const today = new Date().toISOString().slice(0, 10);
for (const { rule, path, reason, until } of settings.exceptions ?? [])
  if (!rule || !reason || !/^\d{4}-\d\d-\d\d$/.test(until ?? ""))
    problems.push(["exceptions", path, "Give each exception in standard.json a rule, a reason and an `until` date."]);
  else if (until < today)
    problems.push(["exceptions", path, `The exception for ${rule} ended on ${until}. Fix the cause and remove it.`]);
const report = (rule, path, fix) => {
  const excused = settings.exceptions?.some(
    (e) => e.rule === rule && (e.path === undefined || e.path === path) && e.until >= today,
  );
  if (!excused) problems.push([rule, path, fix]);
};

const skipped = [/(^|\/)(vendor|dist|node_modules|reference|fixtures|generated)\//, /\.(generated|data)\.[cm]?[jt]sx?$/, /(^|\/)generated\.[jt]s$/];
const ours = files.filter(
  (path) => !skipped.some((pattern) => pattern.test(path)) && !(settings.skip ?? []).some((start) => path.startsWith(start)),
);
const code = ours.filter((path) => /\.[cm]?[jt]sx?$/.test(path) && !path.endsWith("scripts/standard.mjs") && !path.endsWith("standard/standard.mjs"));
const isTest = (path) => /(^|\/)(tests?|e2e|evals|checks)\/|\.(test|spec)\./.test(path);

// 1. An agent reads one guide, and it says where things go and what enforces each rule.
if (!files.includes("AGENTS.md")) report("guide", "AGENTS.md", "Write AGENTS.md: the check command, `Where things go`, and `Rules` with what enforces each.");
else {
  const guide = read("AGENTS.md");
  if (!/where things go/i.test(guide)) report("guide", "AGENTS.md", "Add a `Where things go` table that maps a kind of change to a file.");
  if (!/enforced by/i.test(guide)) report("guide", "AGENTS.md", "Add a rule table with an `Enforced by` column that names the type, lint or test.");
}
if (!files.includes("CLAUDE.md") || (!/AGENTS\.md/.test(read("CLAUDE.md")) && read("CLAUDE.md") !== (files.includes("AGENTS.md") ? read("AGENTS.md") : "")))
  report("guide", "CLAUDE.md", "Make CLAUDE.md one line: `Read [AGENTS.md](AGENTS.md).`");

// 2. One command decides whether a change is done, and CI runs that same command.
const manifest = files.includes("package.json") ? JSON.parse(read("package.json")) : {};
const scripts = manifest.scripts ?? {};
if (!scripts.check) report("check", "package.json", "Add a `check` script that runs the standard, format, lint, types, dead code and tests.");
const reaches = (name, seen = new Set()) => {
  if (seen.has(name) || !scripts[name]) return "";
  seen.add(name);
  return scripts[name] + " " + Object.keys(scripts).filter((other) => new RegExp(`\\b(run |pnpm |npm run |bun run )${other}(?![\\w:-])`).test(scripts[name])).map((other) => reaches(other, seen)).join(" ");
};
const everything = reaches("check");
if (scripts.check && !/standard\.mjs/.test(everything)) report("check", "package.json", "Let `check` run `node scripts/standard.mjs`.");
if (scripts.check && !/\b(vitest|node --test|--test|tests?\.ts|playwright)\b/.test(everything)) report("check", "package.json", "Let `check` run the tests.");
const workflows = files.filter((path) => /^\.github\/workflows\/.*\.ya?ml$/.test(path)).map((path) => [path, read(path)]);
if (!workflows.some(([, text]) => /pull_request/.test(text) && /\b(pnpm|npm|bun)( run)? check\b/.test(text)))
  report("ci", ".github/workflows", "Add a workflow on `pull_request` that runs the same `check` command an agent runs.");
for (const [path, text] of workflows)
  if (/continue-on-error:\s*true/.test(text)) report("ci", path, "Remove `continue-on-error`: a check that cannot fail protects nothing.");
if (!manifest.packageManager) report("pinned", "package.json", "Pin `packageManager` to an exact version, so that every agent installs the same thing.");
if (!files.some((path) => /^(pnpm-lock\.yaml|package-lock\.json|bun\.lock)$/.test(path))) report("pinned", "lockfile", "Commit the lockfile.");

// One toolchain everywhere. To upgrade, change it here and copy this file to every repository.
const NODE = "26.15.1";
const TYPESCRIPT = "7.1.2";
const BUN = "1.5.0";
const nodeMajor = NODE.split(".")[0];
const usesBun = manifest.packageManager?.startsWith("bun@") ?? false;
if (usesBun && manifest.packageManager !== `bun@${BUN}`) report("toolchain", "package.json", `Use bun@${BUN} as \`packageManager\`.`);
if (!usesBun && (!files.includes(".node-version") || read(".node-version").trim() !== NODE)) report("toolchain", ".node-version", `Write ${NODE} in it. CI reads it with \`node-version-file\`.`);
if (manifest.engines?.node && !manifest.engines.node.startsWith(`>=${nodeMajor}`)) report("toolchain", "package.json", `Say \`"node": ">=${nodeMajor}"\` in \`engines\`.`);
const manifests = ours.filter((path) => /(^|\/)package\.json$/.test(path)).map((path) => [path, JSON.parse(read(path))]);
for (const [path, { version, dependencies, devDependencies }] of manifests) {
  const uses = { ...dependencies, ...devDependencies };
  for (const [name, wanted] of [["typescript", TYPESCRIPT], ["bun", BUN], ["@types/bun", BUN]])
    if (uses[name] && uses[name] !== wanted && !uses[name].startsWith("catalog:")) report("toolchain", path, `Use ${name} ${wanted}, without a range.`);
  if (uses["@types/node"] && !new RegExp(`^[~^]?${nodeMajor}\\.`).test(uses["@types/node"])) report("toolchain", path, `Use @types/node ${nodeMajor}.`);
  // A release is a plain number, so that every one is newer than the last and none needs a flag to install.
  if (version && !/^\d+\.\d+\.\d+$/.test(version)) report("release", path, `Release ${version.split("-")[0]} instead of ${version}.`);
}
for (const [path, text] of workflows) {
  if (/node-version:\s*['"]?\d/.test(text)) report("toolchain", path, "Use `node-version-file: .node-version`.");
  for (const [, version] of text.matchAll(/bun-version:\s*['"]?([\d.]+)/g)) if (version !== BUN) report("toolchain", path, `Use Bun ${BUN}.`);
  if (/--prerelease\b|prerelease:\s*true/.test(text)) report("release", path, "Publish plain numbered releases, not prereleases.");
}
for (const path of ours.filter((path) => /(^|\/)[^/]*Dockerfile[^/]*$/.test(path)))
  for (const [, image, version] of read(path).matchAll(/^FROM\s+(?:--\S+\s+)?(node|oven\/bun):([\d.]+)/gm))
    if (image === "node" ? version.split(".")[0] !== nodeMajor : version !== BUN) report("toolchain", path, `Start from ${image}:${image === "node" ? nodeMajor : BUN}.`);
for (const path of ours.filter((path) => /(^|\/)[^/]*Dockerfile[^/]*$|^\.github\/workflows\//.test(path)))
  if (/\bcorepack\b/.test(read(path))) report("toolchain", path, "Node 26 has no corepack. In a container use `npm install --global` with the `packageManager` of package.json, and in CI pnpm/action-setup.");

// An agent waits for these, so they are short. What takes longer runs at night.
const MINUTES = 10;
for (const [path, text] of workflows.filter(([, text]) => /^\s*(- )?["']?pull_request\b/m.test(text) || /^on:.*\bpull_request\b/m.test(text))) {
  if (!/cancel-in-progress:/.test(text)) report("ci", path, "Add `concurrency` with `cancel-in-progress`, so that a new push ends the older run.");
  for (const job of (text.split(/^jobs:\s*$/m)[1] ?? "").split(/^(?= {2}[\w-]+:\s*$)/m).filter((part) => /^ {4}runs-on:/m.test(part))) {
    const minutes = Number(/^ {4}timeout-minutes:\s*(\d+)/m.exec(job)?.[1] ?? 360);
    if (minutes > MINUTES) report("ci", path, `Give the job \`${job.trim().split(":")[0]}\` \`timeout-minutes: ${MINUTES}\` or less. Split it into jobs that run side by side, or move slow suites to a nightly workflow.`);
  }
}
// `main` is protected by this one name in every repository.
if (workflows.length && !workflows.some(([, text]) => /^ {2}check:/m.test(text))) report("ci", ".github/workflows", "Call the job that runs the check command `check`. Branch protection asks for that name.");
for (const path of code)
  if (/\bprocess\.env\.(CHROME|CHROME_PATH|CHROMIUM_PATH|CHROMIUM_CHANNEL)\b/.test(read(path))) report("browser", path, "Take the browser for tests from CHROMIUM, as every repository does.");

if (!files.some((path) => /^LICEN[CS]E/i.test(path))) report("licence", "LICENSE", "Add the licence that package.json names.");

// 3. The compiler refuses what an agent gets wrong most often.
const FLAGS = ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitOverride", "noImplicitReturns", "noFallthroughCasesInSwitch", "noUnusedLocals", "noUnusedParameters"];
const jsonc = (text) => JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? "").replace(/,(\s*[}\]])/g, "$1"));
const options = (path) => {
  const own = jsonc(read(path));
  const bases = [own.extends ?? []].flat().filter((base) => base.startsWith("."));
  return Object.assign({}, ...bases.map((base) => {
    const target = join(dirname(path), base);
    return options(target.endsWith(".json") ? target : target + ".json");
  }), own.compilerOptions);
};
for (const path of ours.filter((path) => /(^|\/)tsconfig[^/]*\.json$/.test(path))) {
  const found = options(path);
  const missing = FLAGS.filter((flag) => found[flag] !== true);
  if (missing.length) report("types", path, `Turn on ${missing.join(", ")}.`);
}

// 4. The linter knows about promises, cycles, `any` and unhandled cases.
const lint = files.filter((path) => /^(biome\.jsonc?|\.oxlintrc\.json|packages\/checks\/lint\/.*)$/.test(path)).map(read).join("\n");
if (!lint) report("lint", "biome.json", "Add a linter to `check`. Copy standard/biome.json from agent-kit.");
else
  for (const [pattern, name] of [[/no-?floating-?promises/i, "floating promises"], [/no-?misused-?promises/i, "misused promises"], [/no-?(import-?cycles?|cycle)/i, "import cycles"], [/no-?explicit-?any/i, "explicit any"]])
    if (!pattern.test(lint)) report("lint", "lint settings", `Turn on the rule against ${name} as an error.`);

// 5. Nothing is silenced without a reason, and no test is switched off.
for (const path of code) {
  const text = read(path);
  text.split("\n").forEach((line, index) => {
    const place = `${path}:${index + 1}`;
    if (/@ts-(ignore|nocheck)\b/.test(line) || /@ts-expect-error\s*$/.test(line)) report("silenced", place, "Fix the type. If the library is wrong, use `@ts-expect-error` with the reason behind it.");
    if (/(biome-ignore|oxlint-disable|eslint-disable)[^:]*$|biome-ignore[^:]*:\s*(<explanation>)?\s*$/.test(line) && !/--\s*\S/.test(line)) report("silenced", place, "Say behind the rule why it does not apply here.");
    if (isTest(path) && /\b(describe|it|test)\.(only|todo|fixme)\b|\b(describe|it|test)\.skip\(\s*["'`]/.test(line)) report("tests", place, "Run every test. Delete one that is wrong, and use a condition for one that needs something.");
  });
  // 6. A file fits in one read. Longer ones may only shrink.
  const lines = text.split("\n").length - 1;
  const limit = settings.maxLines?.[path];
  if (lines > (limit ?? 500)) report("size", path, `${lines} lines, and at most ${limit ?? 500} are allowed. Split it by what changes together.`);
  else if (limit !== undefined && lines < limit) report("size", path, `Now ${lines} lines. Lower its limit in standard.json from ${limit}${lines <= 500 ? ": remove the entry" : ""}.`);
}
for (const path of Object.keys(settings.maxLines ?? {})) if (!code.includes(path)) report("size", path, "This file is gone. Remove it from standard.json.");
if (code.some((path) => !isTest(path)) && !code.some(isTest)) report("tests", "tests", "Add tests of what users can observe.");

// 7. Everything that others can call is listed, with the tests that would fail if it broke.
const KINDS = ["tools", "endpoints", "functions", "commands", "panels"];
if (settings.catalogue === undefined || typeof settings.catalogue !== "string") {
  const catalogue = files.includes("catalogue.json") ? JSON.parse(read("catalogue.json")) : undefined;
  if (!catalogue) report("catalogue", "catalogue.json", "List every tool, endpoint, function, command and panel that others use, each with its tests. See `The catalogue` in the standard.");
  else {
    const texts = new Map();
    const textOf = (path) => texts.get(path) ?? texts.set(path, files.includes(path) ? read(path) : "").get(path);
    for (const [kind, entries] of Object.entries(catalogue)) {
      if (!KINDS.includes(kind)) report("catalogue", kind, `Use ${KINDS.join(", ")}.`);
      for (const [name, tests] of Object.entries(entries)) {
        if (!Array.isArray(tests) || !tests.length) report("catalogue", `${kind}: ${name}`, 'Name at least one test: "tests/file.test.ts: its title".');
        else for (const test of tests) {
          const [, path, title] = /^([^:]+): (.+)$/.exec(test) ?? [];
          if (!path || !isTest(path) || !textOf(path).includes(title)) report("catalogue", `${kind}: ${name}`, `There is no test "${test}".`);
        }
      }
    }
    if (!code.some((path) => isTest(path) && /catalogue\.json/.test(read(path)))) report("catalogue", "tests", "Add a test that compares catalogue.json with what the code really offers.");
  }
}

for (const [rule, path, fix] of problems) console.error(`${rule.padEnd(10)} ${path ?? ""}\n           ${fix}`);
console.error(problems.length ? `\n${problems.length} problems. The standard is explained in agent-kit/docs/repository-standard.md.` : "This repository meets the standard.");
process.exitCode = problems.length ? 1 : 0;
