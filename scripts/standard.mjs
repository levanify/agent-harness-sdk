#!/usr/bin/env node
/**
 * What every Agent Kit repository must have so that an agent can work in it unsupervised.
 * The original is agent-kit/standard/standard.mjs. Copy it unchanged to scripts/standard.mjs.
 * Run: node scripts/standard.mjs [folder] [--prove] [--write]. Exceptions live in standard.json, each with a reason and an end date.
 * `--write` makes effect.json and the table in AGENTS.md again from the map in standard.json.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

const root = resolve(process.argv.slice(2).find((word) => !word.startsWith("--")) ?? ".");
const at = (path) => join(root, path);
const read = (path) => readFileSync(at(path), "utf8");
const tracked = execFileSync("git", ["ls-files", "-sz"], { cwd: root, encoding: "utf8", maxBuffer: 1e8 }).split("\0");
const files = tracked
  .map((line) => line.split("\t")[1])
  .filter((path) => path && existsSync(at(path)));

/**
 * @type {{ catalogue?: string, skip?: string[], maxLines?: Record<string, number>, exceptions?: { rule: string, path?: string, reason: string, until: string }[],
 *   map?: { path: string, kind: string, holds: string }[], old?: string[], plain?: Record<string, string>, wrongImports?: string[], places?: string, ownEdge?: string }}
 */
const settings = existsSync(at("standard.json")) ? JSON.parse(read("standard.json")) : {};
const problems = [];
const today = new Date().toISOString().slice(0, 10);
const DAY = 86_400_000;
const latest = new Date(Date.now() + 92 * DAY).toISOString().slice(0, 10);
for (const { rule, path, reason, until } of settings.exceptions ?? [])
  if (["settings", "copies", "exceptions", "ci", "check", "lint", "proof", "map", "effect"].includes(rule))
    problems.push(["exceptions", path, `There is no exception from "${rule}". It guards the other rules.`]);
  else if (!rule || !path || !reason || !/^\d{4}-\d\d-\d\d$/.test(until ?? ""))
    problems.push(["exceptions", path, "Give each exception in standard.json a rule, a path, a reason and an `until` date."]);
  else if (until > latest)
    problems.push(["exceptions", path, `The exception for ${rule} ends more than 90 days from now. Choose an earlier date, or fix the cause.`]);
  else if (until < today)
    problems.push(["exceptions", path, `The exception for ${rule} ended on ${until}. Fix the cause and remove it.`]);
const report = (rule, path, fix) => {
  const excused = settings.exceptions?.some(
    (e) => e.rule === rule && e.path === path && e.until >= today,
  );
  if (!excused) problems.push([rule, path, fix]);
};

// What loosens a rule is compared with `main`, because an agent that is stuck would change it here. It may only get stricter.
const git = (...args) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1e8, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};
if (process.env.CI && git("rev-parse", "origin/main") === undefined) git("fetch", "--quiet", "--depth=1", "origin", "main:refs/remotes/origin/main");
if (process.env.CI && git("rev-parse", "origin/main") === undefined) problems.push(["settings", "origin/main", "Fetch `main` first. What loosens a rule is compared with it."]);
const onMain = (path) => git("show", `origin/main:${path}`);
if (onMain("scripts/standard.mjs") !== undefined) {
  const before = JSON.parse(onMain("standard.json") ?? "{}");
  for (const [path, limit] of Object.entries(settings.maxLines ?? {}))
    if (limit > (before.maxLines?.[path] ?? 0) && limit > (onMain(path)?.split("\n").length ?? 1) - 1)
      report("settings", path, `Its limit in standard.json rose to ${limit}. Split the file by what changes together.`);
  for (const start of settings.skip ?? []) if (!before.skip?.includes(start)) report("settings", start, "Do not skip more files in standard.json. Meet the rule instead.");
  if (settings.catalogue !== undefined && before.catalogue === undefined) report("settings", "standard.json", "Do not switch the catalogue off. List what is new in catalogue.json.");
  for (const { rule, path, until } of settings.exceptions ?? []) {
    const old = before.exceptions?.find((e) => e.rule === rule && e.path === path);
    if (!old) problems.push(["exceptions", path, `Meet the rule "${rule}" instead of adding an exception. If the rule is wrong, change it in agent-kit for everyone.`]);
    else if (until > old.until) problems.push(["exceptions", path, `The exception for ${rule} was to end on ${old.until}. Fix the cause instead of extending it.`]);
  }
}

for (const line of tracked) if (line.startsWith("120000")) report("settings", line.split("\t")[1], "Put the file itself here, and not a link to it. The checks look at files.");

const skipped = [/(^|\/)(vendor|dist|node_modules|reference|fixtures|generated)\//, /\.(generated|data)\.[cm]?[jt]sx?$/, /(^|\/)generated\.[jt]s$/];
const ours = files.filter(
  (path) => !skipped.some((pattern) => pattern.test(path)) && !(settings.skip ?? []).some((start) => path.startsWith(start)),
);
const code = ours.filter((path) => /\.[cm]?[jt]sx?$/i.test(path) && !path.endsWith("scripts/standard.mjs") && !path.endsWith("standard/standard.mjs"));
const isTest = (path) => /(^|\/)(tests?|e2e|evals|checks|pilot)\/|\.(test|spec)\./.test(path);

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
  return scripts[name] + " " + Object.keys(scripts).filter((other) => new RegExp(`\\b(run |pnpm |npm run |bun run )${RegExp.escape(other)}(?![\\w:-])`).test(scripts[name])).map((other) => reaches(other, seen)).join(" ");
};
const everything = reaches("check").replace(/\becho\b[^&|;]*/g, "");
for (const name of ["lint", "typecheck"]) if (scripts.check && !(scripts[name] && everything.includes(scripts[name].replace(/\becho\b[^&|;]*/g, "")))) report("check", "package.json", `Add a script \`${name}\` and let \`check\` run it. The standard runs it on code with a mistake, to see that it notices.`);
if (/\|\|\s*(true|:|exit 0|echo)|;\s*(true|:|exit 0)\s*($|&)/.test(everything)) report("check", "package.json", "Let a failing command fail. Remove `|| true` from what `check` runs.");
if (scripts.check && !/standard\.mjs/.test(everything)) report("check", "package.json", "Let `check` run `node scripts/standard.mjs`.");
if (scripts.check && !/\b(vitest|node --test|--test|tests?\.ts|playwright)\b/.test(everything)) report("check", "package.json", "Let `check` run the tests.");
const workflows = files.filter((path) => /^\.github\/workflows\/.*\.ya?ml$/.test(path)).map((path) => [path, read(path).replace(/(^|\s)#.*$/gm, "")]);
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
  for (const [, action] of text.matchAll(/\buses:\s*["']?([^\s"'#]+)/g))
    if (!/^(\.\/|levanify\/)|@[0-9a-f]{40}$/.test(action)) report("pinned", path, `Pin ${action} to a commit, with its version as a comment. Whoever has a tag can move it.`);
  if (/--prerelease\b|prerelease:\s*true/.test(text)) report("release", path, "Publish plain numbered releases, not prereleases.");
}
for (const path of ours.filter((path) => /(^|\/)[^/]*Dockerfile[^/]*$/.test(path)))
  for (const [, image, version] of read(path).matchAll(/^FROM\s+(?:--\S+\s+)?(node|oven\/bun):([\d.]+)/gm))
    if (image === "node" ? version.split(".")[0] !== nodeMajor : version !== BUN) report("toolchain", path, `Start from ${image}:${image === "node" ? nodeMajor : BUN}.`);
for (const path of ours.filter((path) => /(^|\/)[^/]*Dockerfile[^/]*$|^\.github\/workflows\//.test(path)))
  if (/\bcorepack\b/.test(read(path))) report("toolchain", path, "Node 26 has no corepack. In a container use `npm install --global` with the `packageManager` of package.json, and in CI pnpm/action-setup.");

// An agent waits for these, so they are short. What takes longer runs at night.
const MINUTES = 10;
for (const [path, text] of workflows.filter(([, text]) => /^[ \t]*(- )?["']?pull_request\b/m.test(text) || /^on:.*\bpull_request\b/m.test(text))) {
  if (!/cancel-in-progress:/.test(text)) report("ci", path, "Add `concurrency` with `cancel-in-progress`, so that a new push ends the older run.");
  for (const job of (text.split(/^jobs:\s*$/m)[1] ?? "").split(/^(?= {2}[\w-]+:\s*$)/m).filter((part) => /^ {4}runs-on:/m.test(part))) {
    const minutes = Number(/^ {4}timeout-minutes:\s*(\d+)/m.exec(job)?.[1] ?? 360);
    if (minutes > MINUTES) report("ci", path, `Give the job \`${job.trim().split(":")[0]}\` \`timeout-minutes: ${MINUTES}\` or less. Split it into jobs that run side by side, or move slow suites to a nightly workflow.`);
  }
}
// `main` is protected by this one name in every repository. GitHub takes a job that was left out as passed.
const gate = workflows.map(([, text]) => /^ {2}check:\s*\n((?: {3,}.*\n|\s*\n)*)/m.exec(`${text}\n`)?.[1]).find(Boolean);
if (workflows.length && !gate) report("ci", ".github/workflows", "Call the job that runs the check command `check`. Branch protection asks for that name.");
else if (gate) {
  if (!/^ {4}needs:/m.test(gate) && !/\b(pnpm|npm|bun)( run)? check\b/.test(gate.replace(/#.*/g, ""))) report("ci", ".github/workflows", "Let the job `check` run the check command, or the jobs in its `needs` that share the work.");
  if (/^ {6,}(- )?if:/m.test(gate.replace(/\bif: (failure|always)\(\).*/g, "")) || /\bcheck\b.*(\|\||;)/.test(gate)) report("ci", ".github/workflows", "Let every step of the job `check` run, and let it fail when a command fails.");
  const when = /^ {4}if:\s*(.+)$/m.exec(gate)?.[1];
  if (when && !/^(\$\{\{\s*)?(always\(\)|!cancelled\(\))(\s*\}\})?$/.test(when.replace(/^["']|["']$/g, "").trim())) report("ci", ".github/workflows", "Remove `if` from the job `check`. A job that is left out counts as passed.");
}

// 4. The rules themselves are the same everywhere. The workflow `guard` runs the copy on `main` against a pull request.
const COPIES = { "scripts/standard.mjs": "standard/standard.mjs", ".github/workflows/guard.yml": ".github/workflows/guard.yml" };
const judge = resolve(import.meta.dirname, "..");
for (const [path, original] of Object.entries(COPIES)) {
  if (!files.includes(path)) report("copies", path, "Copy it unchanged from agent-kit: `pnpm fleet --write` there.");
  // Git keeps a link as a line of its own. Read through it, any file could look like the original.
  else if (tracked.some((line) => line.startsWith("120000") && line.endsWith(`\t${path}`))) report("copies", path, "Put the file itself here, and not a link to it.");
  // agent-kit has the originals.
  else if (onMain("standard/standard.mjs") === undefined && judge !== root && ![onMain(path), readFileSync(join(judge, original), "utf8")].includes(read(path))) {
    const latest = await fetch(`https://raw.githubusercontent.com/levanify/agent-kit/main/${original}`, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
    if (!latest?.ok || (await latest.text()) !== read(path)) report("copies", path, "Put the original from agent-kit back. A repository cannot change the rules that judge it.");
  }
}

// 3. The compiler refuses what an agent gets wrong most often.
const FLAGS = ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitOverride", "noImplicitReturns", "noFallthroughCasesInSwitch", "noUnusedLocals", "noUnusedParameters"];
const jsonc = (text) => JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? "").replace(/,(\s*[}\]])/g, "$1"));
const options = (path) => {
  // `--write` makes effect.json after this.
  if (!existsSync(at(path))) return {};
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

// 5. The linter knows about promises, cycles, `any` and unhandled cases.
const lintFile = ["biome.json", "biome.jsonc", ".oxlintrc.json"].find((path) => files.includes(path));
/** What the linter leaves out. */
const leftOut = (text) => {
  const config = jsonc(text ?? "{}");
  return [...(config.files?.includes ?? []), ...(config.linter?.includes ?? [])].filter((pattern) => pattern.startsWith("!")).concat(config.ignorePatterns ?? []);
};
const level = (value) => (Array.isArray(value) ? level(value[0]) : typeof value === "object" && value ? value.level : value);
const isError = (value) => ["error", "deny", 2].includes(level(value));
/** Every rule under `rules`, by its name without a group or plugin, in one spelling. */
const rulesOf = (rules, found = new Map()) => {
  for (const [name, value] of Object.entries(rules ?? {}))
    if (typeof value === "object" && value && !Array.isArray(value) && !("level" in value)) rulesOf(value, found);
    else found.set(name.split("/").at(-1).replaceAll("-", "").toLowerCase(), value);
  return found;
};
if (!lintFile) report("lint", "biome.json", "Add a linter to `check`. Copy standard/lint.json from agent-kit.");
else {
  const config = jsonc(read(lintFile));
  if (onMain("scripts/standard.mjs") !== undefined)
    for (const pattern of leftOut(read(lintFile)))
      if (!leftOut(onMain(lintFile)).includes(pattern)) report("lint", lintFile, `Do not leave out ${pattern}. What a program wrote goes into a folder called generated.`);
  const main = rulesOf(config.linter?.rules ?? config.rules);
  // A repository can have rules of its own that do the same.
  const own = files.filter((path) => path.startsWith("packages/checks/lint/")).map(read).join("\n");
  for (const [names, title, alsoInTests] of [
    [["nofloatingpromises"], "floating promises", true],
    [["nomisusedpromises"], "misused promises", false],
    [["noimportcycles", "nocycle"], "import cycles", true],
    [["noexplicitany"], "explicit any", false],
  ]) {
    if (!names.some((name) => isError(main.get(name))) && !(own && !names.some((name) => main.has(name)) && /any/.test(title) && /explicit any|no-?explicit-?any/i.test(own)))
      report("lint", lintFile, `Turn on the rule against ${title} as an error.`);
    for (const { files: some, includes, rules, linter } of config.overrides ?? []) {
      const changed = rulesOf(linter?.rules ?? rules);
      const patterns = [some ?? includes ?? []].flat();
      const onlyTests = patterns.length > 0 && patterns.every((pattern) => /test|spec|evals|e2e/.test(pattern));
      if (names.some((name) => changed.has(name) && !isError(changed.get(name))) && (alsoInTests || !onlyTests))
        report("lint", lintFile, `Do not switch off the rule against ${title} for ${patterns.join(", ")}.${alsoInTests ? " A test with a lost promise proves nothing." : ""}`);
    }
  }
}

// 6. Nothing is silenced without a reason, and no test is switched off.
for (const path of code) {
  const text = read(path);
  text.split("\n").forEach((line, index) => {
    const place = `${path}:${index + 1}`;
    if (/@ts-(ignore|nocheck)\b/.test(line) || /@ts-expect-error\s*$/.test(line)) report("silenced", place, "Fix the type. If the library is wrong, use `@ts-expect-error` with the reason behind it.");
    if (/biome-ignore-(all|start)|(eslint|oxlint)-disable(?!-(next-)?line)\b/.test(line)) report("silenced", place, "Silence one line, with the reason, and not a whole file.");
    else if (/(biome-ignore|oxlint-disable|eslint-disable)[^:]*$|biome-ignore[^:]*:\s*(<explanation>)?\s*$/.test(line) && !/--\s*\S/.test(line)) report("silenced", place, "Say behind the rule why it does not apply here.");
    // What another function gets, such as `preview({ skip: true })`, switches no test off.
    const options = line.replace(/(?<![.\w])(?!(it|test|describe|suite)\()\w+\(\{[^{}]*\}/g, "");
    if (isTest(path) && (/\b(describe|it|test)\.(only|todo|fixme)\b|\b(describe|it|test)\.skip\(\s*["'`]/.test(line) || /\b(skip|todo): true\b/.test(options))) report("tests", place, "Run every test. Delete one that is wrong, and use a condition for one that needs something.");
  });
  // A file fits in one read. Longer ones may only shrink.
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
    /** Where the title stands as a text of the code, and not in a comment. */
    const titleIn = (text, title) => {
      if (!title) return -1;
      for (let at = text.indexOf(title); at !== -1; at = text.indexOf(title, at + 1))
        if (/["'`][^"'`\n]*$/.test(text.slice(text.lastIndexOf("\n", at) + 1, at)) && !/^\s*(\/\/|\*|\/\*)/.test(text.slice(text.lastIndexOf("\n", at) + 1, at))) return at;
      return -1;
    };
    const textOf = (path) => texts.get(path) ?? texts.set(path, files.includes(path) ? read(path) : "").get(path);
    for (const [kind, entries] of Object.entries(catalogue)) {
      if (!KINDS.includes(kind)) report("catalogue", kind, `Use ${KINDS.join(", ")}.`);
      for (const [name, tests] of Object.entries(entries)) {
        if (!Array.isArray(tests) || !tests.length) report("catalogue", `${kind}: ${name}`, 'Name at least one test: "tests/file.test.ts: its title".');
        else for (const test of tests) {
          const [, path, title] = /^([^:]+): (.+)$/.exec(test) ?? [];
          if (!path || !isTest(path)) {
            report("catalogue", `${kind}: ${name}`, `"${test}" does not name a test file.`);
            continue;
          }
          const at = titleIn(textOf(path), title);
          if (at === -1) report("catalogue", `${kind}: ${name}`, `There is no test "${test}".`);
          else if (/^[^\n]*=>\s*\{\s*return;/.test(textOf(path).slice(at))) report("catalogue", `${kind}: ${name}`, `The test "${test}" returns before it checks anything.`);
        }
      }
    }
    if (!code.some((path) => isTest(path) && /catalogue\.json/.test(read(path)))) report("catalogue", "tests", "Add a test that compares catalogue.json with what the code really offers.");
  }
}

// 8. The folder map: every file has a kind, and the kind says what the file may use.
const PLACES = {
  data: { says: "schemas, IDs and errors", uses: ["data"], instead: "Data types use nothing else of the product. Move what both need into a data file" },
  rules: { says: "product logic and calculations, as plain functions", uses: ["rules", "data"], instead: "This is a rule: a plain function that gets values and returns values. Read or do it in a service, and pass the value in" },
  settings: { says: "what the program is told from outside, read once with Config", uses: ["settings", "data"], instead: "Settings only read what the program is told. Use them in a service" },
  services: { says: "rights, transactions, jobs and calls to other systems", uses: ["services", "rules", "data", "settings"], instead: "A service does not know who calls it. Move what both need into a service, a rule or a data file" },
  actions: { says: "one definition for each thing that an agent or a program can do", uses: ["actions", "services", "rules", "data"], instead: "An action calls services, and does not know how it was called. Move what both need into a service or a data file" },
  edge: { says: "MCP, HTTP and commands: takes a call and gives it to an action", uses: ["edge", "actions", "data", "settings", "views", "client"], instead: "The edge only takes calls and gives them to actions. Do this in an action, and call that" },
  client: { says: "what other programs import to call the product", uses: ["client", "rules", "data"], instead: "A client runs in the program of somebody else. It uses rules and data types, and calls the product at its address" },
  pages: { says: "what runs in a browser", uses: ["pages", "client", "rules", "data"], instead: "A page runs in a browser. Ask the server through the client, and take types from a data file" },
  views: { says: "pages that the server draws", uses: ["views", "rules", "data"], instead: "A view only draws what it is given. Read it before, and pass the value in" },
  start: { says: "starts the program and puts all services together" },
  runtime: { says: "the one bridge between promises and Effect, and the public functions with promises" },
  index: { says: "what a package shows to others: only export lines" },
  script: { says: "tools for the people and agents who work here" },
  tests: { says: "tests, and what only they use" },
};
const LAYERS = Object.keys(PLACES).filter((kind) => PLACES[kind].uses);
const mapBefore = JSON.parse(onMain("standard.json") ?? "{}");
const map = (Array.isArray(settings.map) ? settings.map : []).filter((line) => typeof line?.path === "string");
const oldCode = settings.old ?? [];
/** Code that stays without Effect, and why. */
const plain = settings.plain ?? {};
const under = (start, path) => path === start || (start.endsWith("/") && path.startsWith(start));
const isOld = (path) => oldCode.some((start) => under(start, path));
/** An entry of `plain` belongs to one line of the map. What has a line of its own below it keeps its rules. */
const kindOfEntry = (start) => byLength.find((each) => under(each.path, start))?.kind;
const isPlain = (path) => Object.keys(plain).some((start) => under(start, path) && kindOf(path) === kindOfEntry(start));
/** The rules about Effect do not hold here. A rule in `plain` keeps all but those that say to use Effect. */
const isApart = (path) => isOld(path) || (isPlain(path) && kindOf(path) !== "rules");
const byLength = [...map].sort((a, b) => b.path.length - a.path.length);
/** A test is a test wherever it is. Everything else has the kind of the closest line. */
/** Helpers of tests that stand beside the code, such as `start.testing.ts`, are tests too. */
const helps = (path) => isTest(path) || /\.testing\.[cm]?[jt]sx?$/.test(path);
const kindOf = (path) => {
  const line = byLength.find((each) => under(each.path, path));
  if (!line) return helps(path) ? "tests" : /\.d\.[cm]?ts$|\.config\.[cm]?[jt]s$/.test(path) ? "script" : undefined;
  return line.path.endsWith("/") && helps(path.slice(line.path.length)) ? "tests" : line.kind;
};
/** Where code of a kind is, for the messages: in the package of this file, or else anywhere. */
const home = (near, ...kinds) => kinds.map((kind) => {
  const lines = map.filter((line) => line.kind === kind);
  const close = lines.filter((line) => packageOf(line.path) === packageOf(near));
  return [kind, close.length ? close : kinds.length > 1 ? [] : lines];
}).map(([kind, lines]) => [kind, lines.slice(0, 3).map((line) => line.path)]).filter(([, paths]) => paths.length).map(([kind, paths]) => `${kind} in ${paths.join(", ")}`).join("; ");

const packages = manifests.map(([path, manifest]) => ({ ...manifest, folder: posix.dirname(path) === "." ? "" : `${posix.dirname(path)}/` })).sort((a, b) => b.folder.length - a.folder.length);
const packageOf = (path) => packages.find(({ folder }) => path.startsWith(folder));

/** The code without comments (`spoken`), and also without the insides of texts (`bare`). Every character keeps its place. */
const strip = (text) => {
  const bare = text.split("");
  const spoken = text.split("");
  const hide = (list, from, to) => {
    for (let i = from; i < Math.min(to, text.length); i++) if (list[i] !== "\n") list[i] = " ";
  };
  /** The depth of `{` at which each open `${` began. */
  const inside = [];
  let depth = 0;
  let last = "";
  let i = 0;
  const template = () => {
    const from = i;
    while (i < text.length && text[i] !== "`" && !(text[i] === "$" && text[i + 1] === "{")) i += text[i] === "\\" ? 2 : 1;
    hide(bare, from, i);
    last = text[i] === "$" ? "{" : "`";
    if (text[i] === "$") inside.push(depth);
    i += text[i] === "$" ? 2 : 1;
  };
  while (i < text.length) {
    const char = text[i];
    const next = text[i + 1];
    if (char === "/" && (next === "/" || next === "*")) {
      const end = next === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2) + 2;
      const to = end < i + 2 ? text.length : end;
      hide(bare, i, to);
      hide(spoken, i, to);
      i = to;
      continue;
    }
    if (char === "`" || (char === "}" && inside.length && inside.at(-1) === depth)) {
      if (char === "}") inside.pop();
      i++;
      template();
      continue;
    }
    const isRegex = char === "/" && next !== ">" && (last === "" || /[(,=:[!&|?{;+*%~^>-]/.test(last) || /\b(return|typeof|case|in|of|void|do|else|yield|await)\s*$/.test(text.slice(Math.max(0, i - 12), i)));
    if (char === '"' || char === "'" || isRegex) {
      let end = i + 1;
      let isSet = false;
      while (end < text.length && text[end] !== "\n" && (isSet || text[end] !== char)) {
        if (isRegex && text[end] === "[") isSet = true;
        else if (text[end] === "]") isSet = false;
        end += text[end] === "\\" ? 2 : 1;
      }
      // A quote that does not end on its line stands in the words of a page.
      if (text[end] === char) {
        hide(bare, i + 1, end);
        i = end;
      }
    } else if (char === "{") depth++;
    else if (char === "}") depth--;
    if (!/\s/.test(char)) last = char;
    i++;
  }
  return { bare: bare.join(""), spoken: spoken.join("") };
};
const lineAt = (text, at) => text.slice(0, at).split("\n").length;

const known = new Set(files);
/** The file that `wanted` means when `from` imports it. Undefined for a library, and for what is no code. */
const resolved = (from, wanted) => {
  const file = (path) => {
    const source = path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    const ends = ["ts", "tsx", "mts", "js", "jsx", "mjs"].flatMap((end) => [`${path}.${end}`, `${path}/index.${end}`]);
    return [path, source, `${source}x`, ...ends].find((each) => /\.[cm]?[jt]sx?$/.test(each) && known.has(each));
  };
  if (wanted.startsWith(".")) return file(posix.join(posix.dirname(from), wanted));
  const found = packages.filter(({ name }) => name && (wanted === name || wanted.startsWith(`${name}/`))).sort((a, b) => b.name.length - a.name.length)[0];
  if (!found) return undefined;
  const part = `.${wanted.slice(found.name.length)}`;
  const flat = (value) => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(flat) : []);
  const { exports } = found;
  const targets = [];
  if (typeof exports !== "object" || !Object.keys(exports ?? {})[0]?.startsWith(".")) targets.push(...(part === "." ? flat(exports) : []));
  else
    for (const [key, value] of Object.entries(exports)) {
      const [before, after] = key.split("*");
      if (key === part) targets.unshift(...flat(value));
      else if (after !== undefined && part.startsWith(before) && part.endsWith(after)) targets.push(...flat(value).map((each) => each.replaceAll("*", part.slice(before.length, part.length - after.length))));
    }
  targets.push(...(part === "." ? [found.main ?? "./index.js", "./src/index.ts"] : [part]));
  return targets.flatMap((each) => [each, each.replace(/^(\.\/)?dist\//, "./src/")]).map((each) => file(posix.join(found.folder, each))).find(Boolean);
};
const CLAUSE = String.raw`(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(\{[^{}]*\}|\*(?:\s*as\s+[\w$]+)?)?`;
const IMPORTS = [
  new RegExp(String.raw`(?<![\w$.])(?<word>import|export)\s*${CLAUSE}\s*from\s*(?=["'])`, "g"),
  /(?<![\w$.])(?<word>import)\s*(?=["'])/g,
  /(?<![\w$.])(?<word>import|require)\s*\(\s*(?=["'`])/g,
  // A worker runs the file. Any other address of a file is only for reading it.
  /\bWorker\s*\(\s*new\s+(?<word>URL)\s*\(\s*(?=["'`])/g,
];
/** What a file imports, and what it hands on: `{ wanted, names, all, isExport, isType, isLater, at }`. `all` is a whole module, `isLater` one that loads only when it is needed. */
const importsIn = ({ bare, spoken }) =>
  IMPORTS.flatMap((pattern) =>
    [...bare.matchAll(pattern)].flatMap((match) => {
      const start = match.index + match[0].length;
      const end = spoken.indexOf(spoken[start], start + 1);
      const wanted = spoken.slice(start + 1, end);
      if (match.groups.word === "URL" && !wanted.startsWith(".")) return [];
      const list = match[3]?.startsWith("{") ? match[3].slice(1, -1).split(",").map((name) => name.trim().replace(/^type\s+/, "").split(/\s+as\s+/)).filter(([name]) => name) : [];
      if (match[2] && match[2] !== "type") list.push(["default", match[2]]);
      return [{ wanted, names: list, all: !list.length, isExport: match.groups.word === "export", isType: /^(import|export)\s*type(\s*[{*]|\s+(?!from\b)[\w$])/.test(match[0]), isLater: /\($/.test(match[0].trimEnd()), at: match.index }];
    }),
  );
const parsed = new Map();
/** A file taken apart, once. */
const partsOf = (path) => {
  if (!parsed.has(path)) {
    const text = strip(read(path));
    parsed.set(path, { ...text, imports: importsIn(text) });
  }
  return parsed.get(path);
};
/** Where a name comes from that a file of kind `index` or `runtime` hands on. Without a name: all that it hands on. */
const behind = (path, name, seen = new Set()) => {
  const kind = kindOf(path);
  if (kind === "runtime" && name) {
    const from = handedOn(path, name, seen);
    return from.length ? from : [path];
  }
  return kind === "index" ? handedOn(path, name, seen) : [path];
};
const handedOn = (path, name, seen) => {
  if (seen.has(`${path} ${name}`)) return [];
  seen.add(`${path} ${name}`);
  const { imports } = partsOf(path);
  const next = (one, wanted) => [resolved(path, one.wanted)].filter(Boolean).flatMap((to) => behind(to, wanted, seen));
  const direct = imports.filter((one) => one.isExport && one.names.some(([from, as]) => (as ?? from) === name));
  if (name && direct.length) return direct.flatMap((one) => next(one, one.names.find(([from, as]) => (as ?? from) === name)[0]));
  const stars = imports.filter((one) => one.isExport && (one.all || !name));
  const found = stars.flatMap((one) => next(one, name));
  return name ? found.filter((to) => new RegExp(String.raw`\bexport\b[^;=(]*?(?<![\w$])${RegExp.escape(name)}(?![\w$])`).test(partsOf(to).bare)) : found;
};
/** A page is a program of its own, so it may call the functions with promises, if they need nothing that a browser does not have. */
const isForPages = (path) => kindOf(path) === "runtime" && partsOf(path).imports.every(({ wanted }) => {
  const to = resolved(path, wanted);
  return to ? behind(to).every((each) => each === path || PLACES.pages.uses.includes(kindOf(each))) : !OUTSIDE.test(wanted);
});
/** Every import of a file that its kind does not allow. */
const wrongImports = (path, kind, { imports, bare }) => {
  const wrong = [];
  for (const { wanted, names, all, at } of imports) {
    const to = resolved(path, wanted);
    if (!to) continue;
    for (const target of new Set(all ? behind(to) : names.flatMap(([name]) => behind(to, name)))) {
      const other = kindOf(target);
      if (!other || target === path) continue;
      const line = `${path}:${lineAt(bare, at)}`;
      const isBridge = ["start", "runtime"].includes(other);
      if (kind === "pages" && isForPages(target)) continue;
      if (["tests", "script"].includes(kind) || (isBridge && (isOld(path) || ["start", "runtime", "index"].includes(kind)))) continue;
      if (other === "tests" || other === "script") wrong.push([target, line, `${target} is a ${other === "tests" ? "test" : "script"}, and nothing that ships may use it. Move what both need: ${home(path, "rules", "services", "data")}.`]);
      else if (isBridge) wrong.push([target, line, `${target} puts everything together, so nothing below it may use it. Return an Effect, and say what it needs with a service.`]);
      else if (PLACES[kind].uses && !PLACES[kind].uses.includes(other)) wrong.push([target, line, `${kind} cannot use ${target}, which is ${other}. ${PLACES[kind].instead}. Here: ${home(path, ...PLACES[kind].uses.filter((each) => each !== kind), other)}.`]);
      else if (LAYERS.includes(kind) && !isOld(path) && isOld(target) && ["services", "actions", "edge"].includes(other)) wrong.push([target, line, `${target} is old code. Only the runtime file calls it. Move what you need first.`]);
    }
  }
  return wrong;
};
const EFFECT = "4.2.3";
const TSGO = "0.81.1";
const usesOf = (manifest) => ({ ...manifest.peerDependencies, ...manifest.optionalDependencies, ...manifest.dependencies, ...manifest.devDependencies });
const isEffect = (name) => name === "effect" || name.startsWith("@effect/");
const usesEffect = manifests.some(([, manifest]) => Object.keys(usesOf(manifest)).some(isEffect));

if (mapBefore.map && !settings.map) report("map", "standard.json", "Put the map back. A repository that has one keeps it.");
if (usesEffect && !settings.map) report("map", "standard.json", 'Add `map`: a line { "path", "kind", "holds" } for each folder or file with code. See `The folder map` in the standard.');
if (settings.map) {
  if (!Array.isArray(settings.map) || map.length !== settings.map.length) report("map", "standard.json", 'Write `map` as a list of lines { "path", "kind", "holds" }.');
  for (const { path, kind, holds } of map) {
    if (!Object.hasOwn(PLACES, kind) || typeof holds !== "string" || !/\S\s+\S/.test(holds)) report("map", path, `Give the line a kind (${Object.keys(PLACES).join(", ")}) and one sentence in \`holds\`.`);
    else if (!files.some((file) => under(path, file))) report("map", path, "Nothing is there. Remove the line, or end the folder with `/`.");
    else if (["runtime", "start", "index", "settings"].includes(kind) && path.endsWith("/")) report("map", path, `Name the file. \`${kind}\` is the kind of one file, and not of a folder.`);
    else if (map.find((line) => line.path === path).kind !== kind) report("map", path, "Keep one line for it.");
    const before = mapBefore.map?.find((line) => line.path === path)?.kind;
    if (LAYERS.includes(before) && before !== "settings" && ["script", "tests", "start", "runtime", "settings"].includes(kind)) report("map", path, `Its kind was \`${before}\`, and \`${kind}\` has fewer rules. Leave the kind, and move the code that does not fit.`);
  }
  for (const kind of ["runtime", "settings"])
    for (const { folder, name } of packages) {
      const several = map.filter((line) => line.kind === kind && packageOf(line.path)?.folder === folder);
      if (several.length > 1) report("map", several[1].path, `${name ?? "This package"} has \`${kind}\` already, in ${several[0].path}. Use that file.`);
    }
  for (const path of code) if (!kindOf(path)) report("map", path, `This file fits no line of the map in standard.json. Code has its place by its kind: ${home(path, ...LAYERS)}. Only a new part of the product gets a new line.`);
}
for (const start of oldCode) {
  if (!code.some((path) => under(start, path))) report("map", start, "Nothing old is there any more. Remove it from `old` in standard.json.");
  if (mapBefore.map && !mapBefore.old?.some((before) => under(before, start))) report("map", start, "`old` only gets shorter. Write this the new way: docs/effect.md of agent-kit shows it.");
}
/** The libraries that a program without Effect must not load. */
const HEAVY = /^(effect|@effect\/[\w-]+|zod|hono|@hono\/[\w-]+|@modelcontextprotocol\/[\w-]+)(\/|$)|^@[\w-]+\/[\w-]+\/effect(\/|$)/;
/** The way from a file to such a library, over everything that loads with it. */
const loads = (path, seen = new Set(), isFirst = true) => {
  seen.add(path);
  for (const { wanted, isType, isLater, at } of partsOf(path).imports) {
    const to = resolved(path, wanted);
    if (isType || (isLater && (to || !isFirst))) continue;
    const further = to ? !seen.has(to) && loads(to, seen, false) : HEAVY.test(wanted) && { by: path, wanted };
    if (further) return { ...further, at };
  }
};
const WHEN_PLAIN = "It has to run in a process or on a page that cannot load Effect, or be a published function that gives a promise. If only a small part of a file needs that, put it into a file of its own.";
for (const [start, why] of Object.entries(plain)) {
  if (typeof why !== "string" || !/\S\s+\S/.test(why)) report("map", start, `Say in \`plain\` in one sentence why this stays without Effect. ${WHEN_PLAIN}`);
  if (!code.some((path) => under(start, path))) report("map", start, "Nothing is there any more. Remove it from `plain` in standard.json.");
  if (!["client", "start", "rules"].includes(kindOfEntry(start))) report("map", start, `Only code of kind \`rules\`, \`client\` and \`start\` can be in \`plain\`, as a line of the map or a part of one. ${WHEN_PLAIN} Everything else is written with Effect.`);
  if (mapBefore.map && ![...Object.keys(mapBefore.plain ?? {}), ...(mapBefore.old ?? [])].some((before) => under(before, start))) report("map", start, "`plain` only gets shorter. Write this with Effect: docs/effect.md of agent-kit shows it.");
}
for (const path of code.filter(isPlain)) {
  // A rule can use `Schema` and `Result` like any other. The start file of a process shows what that process loads.
  const found = kindOf(path) !== "rules" && loads(path);
  if (found) report("map", `${path}:${lineAt(partsOf(path).bare, found.at)}`, `This file is in \`plain\`, and this line loads ${found.wanted}${found.by === path ? "" : ` through ${found.by}`}. For types write \`import type\`. What only some calls need, load there with \`await import("./file.ts")\`.`);
}
const hasOwnChecker = settings.places !== undefined;
if (hasOwnChecker) {
  // Office has a stricter map of its own. The files that `check` starts have to use it.
  const reached = new Set([...everything.matchAll(/[\w./-]+\.[cm]?[jt]s\b/g)].map(([path]) => posix.normalize(path)).filter((path) => known.has(path)));
  for (const path of reached) for (const { wanted } of partsOf(path).imports) if (resolved(path, wanted)) reached.add(resolved(path, wanted));
  if (!reached.has(settings.places)) report("map", settings.places, "Let `check` run it. It stands for the shared rules about imports.");
  if (mapBefore.map && mapBefore.places === undefined) report("map", settings.places, "Use the shared rules about imports, as before.");
}

// 9. The patterns: what the type check lets through, and old habits. Only in code that has moved to Effect.
const SHARED = {
  "@agent-kit/product": ["effect/ai", "effect/crypto", "effect/http", "effect/http-api", "effect/persistence", "effect/rpc", "effect/schema", "effect/sql", "effect/workflow", "effect/FileSystem", "effect/Path", "effect/PlatformError", "effect/Schema", "@effect/platform-node"],
  "@agent-kit/database": ["effect/crypto", "effect/persistence", "effect/reactivity", "effect/sql", "@effect/sql-pg", "@effect/sql-pglite"],
  "@agent-access/client": ["effect/crypto", "effect/http", "effect/http-api", "effect/jose", "effect/Schema"],
};
const isShared = (path) => Object.hasOwn(SHARED, packageOf(path)?.name ?? "");
const STARTS = ["@effect/platform-node/NodeRuntime", "@effect/platform-node/NodeServices", "@effect/platform-bun/BunRuntime", "@effect/platform-bun/BunServices"];
const ON_PAGES = ["effect/reactivity", "@effect/atom-react"];
/** A product that may not take @agent-kit/product names one edge file in `ownEdge`, and only that file has these. */
const IN_OWN_EDGE = ["effect/http", "@effect/platform-node"];
const ownEdge = typeof settings.ownEdge === "string" ? settings.ownEdge : undefined;
if (settings.ownEdge !== undefined) {
  if (!ownEdge || !known.has(ownEdge) || kindOf(ownEdge) !== "edge") report("map", "standard.json", "`ownEdge` is the path of one file of kind `edge`. A second file is not allowed: let the first one serve all routes.");
  if (manifests.some(([, manifest]) => Object.hasOwn(usesOf(manifest), "@agent-kit/product"))) report("map", "standard.json", "Remove `ownEdge`. This repository has @agent-kit/product, which has the edges for MCP and HTTP.");
}
const IN_TESTS = ["effect/testing", "@effect/vitest", "@effect/platform-node", "@effect/platform-bun", ...ON_PAGES];
const UNSTABLE = /^effect\/(ai|chat|cli|cluster|crypto|devtools|eventlog|graphql|http|http-api|jose|net|observability|persistence|process|protobuf|reactivity|rpc|schema|socket|sql|testing|ui|workers|workflow)(\/|$)/;
const OUTSIDE = /^(node:)?(fs|child_process|cluster|dgram|dns|http|http2|https|net|readline|sqlite|timers|tls|worker_threads)(\/|$)|^(pg|postgres|@electric-sql\/pglite)(\/|$)|^bun:sqlite$/;
const DATABASE = /^@agent-kit\/database(\/|$)/;
const OLD_LIBRARIES = /^(zod|hono|@hono\/[\w-]+|@modelcontextprotocol\/(sdk|server|node|hono|express))(\/|$)/;
const DRAWS = /^hono\/(jsx|html|css)(\/|$)/;
/** The modules of Effect that do something, and are not data. */
const RUNS = /^(Effect|Layer|LayerMap|Context|ManagedRuntime|Runtime|Scope|Fiber\w*|Stream|Sink|Channel|Schedule|Queue|PubSub|Deferred|Ref|SubscriptionRef|SynchronizedRef|Semaphore|Latch|Cache|ScopedCache|RcMap|RcRef|Pool|Clock|Random|Console|Config|ConfigProvider|Logger|Tracer|Metric)$/;
/** The names that code has for the module `Effect`. */
const effectNames = (imports) => ["Effect", ...imports.filter(({ wanted }) => /^effect(\/Effect)?$/.test(wanted)).flatMap(({ names }) => names.filter(([name, as]) => as && name === "Effect").map(([, as]) => as))];
const brands = new Set(["Caller"]);
for (const path of code) {
  const { bare, spoken } = partsOf(path);
  for (const [, name] of spoken.matchAll(/\bbrand\(\s*["'`]([A-Z]\w*)["'`]/g)) brands.add(name);
  for (const [, name] of bare.matchAll(/\bconst\s+([A-Z]\w*)\s*=[^;=]*?\bbrand\(/g)) brands.add(name);
}
const inCode = LAYERS.filter((kind) => !["pages", "views"].includes(kind));
const GUIDE = "docs/effect.md of agent-kit";
/** `kinds`: where it holds. `shared`: also in the shared packages. `withEffect`: what it says to do loads Effect, so it does not hold in `plain`. `find` gets `E`, the names of Effect. `planted`: the mistake that `--prove` plants. */
/** What stands between two brackets, with brackets in it up to six deep. */
const INSIDE = Array.from({ length: 6 }).reduce((inner) => `(?:[^()]|\\(${inner}\\))*`, "[^()]*");
const PATTERNS = [
  { what: "orDie", kinds: LAYERS, find: (E) => `${E}\\.orDie\\b`, planted: "export const planted = Effect.orDie(work);", fix: "An expected error becomes a crash here. Handle it with `Effect.catchTag`, or let the caller see it in the type. Only the start and runtime files may use `Effect.orDie`" },
  { what: "detach", kinds: LAYERS, find: (E) => `${E}\\.forkDetach\\b`, planted: "export const planted = Effect.forkDetach(work);", fix: "Nobody stops this work or sees its error. Use `Effect.forkScoped` in the layer of a service, or a job if it must survive a restart" },
  { what: "catch all", kinds: ["services", "actions", "rules", "data", "settings", "client"], find: (E) => `${E}\\.(catch|catchEager|catchCause|catchDefect|orElseSucceed|option)\\b|${E}\\.ignore(Cause)?\\b(?!\\s*\\(${INSIDE}?\\blog\\s*:)`, planted: "export const planted = Effect.catch(work, () => Effect.succeed(1));", fix: "This hides every error, also those that come later. Name the one you mean: `Effect.catchTag(\"NoteNotFound\", ...)`. To drop the error of a clean-up, write `Effect.ignore({ log: true })`" },
  { what: "run", kinds: inCode, find: (E) => `${E}\\.run(Promise|Sync|Fork|Callback)\\w*|\\bManagedRuntime\\.make\\b|(?<=[\\w)])\\.run(Promise|PromiseExit|Fork|Callback)\\(`, planted: "export const planted = Effect.runPromise(work);", fix: "Return the Effect. It is run in one file of each package, the one of kind `runtime` or `start`" },
  { what: "promise", kinds: inCode, find: (E) => `${E}\\.promise\\b`, planted: "export const planted = Effect.promise(() => old());", fix: "A rejected promise becomes a crash here. For a library use `Effect.tryPromise({ try, catch })` with an error of your own. Old code of ours is moved, or called in the runtime file" },
  { what: "names of Effect", shared: true, kinds: LAYERS, find: (E) => `\\}\\s*=\\s*${E}\\s*[;\\n]|${E}\\s*\\[|${E}\\s*\\?\\.`, planted: "export const { orDie } = Effect;", fix: "Write `Effect.name` in full, so that people and checks see what is used" },
  { what: "throw", kinds: ["edge", "actions", "services", "settings"], find: () => "(?<![\\w$.])throw\\s+[\\w$(]|(?<!\\bdie\\(\\s*|\\bdieSync\\(\\s*\\(\\)\\s*=>\\s*)\\bnew\\s+(Error|TypeError|RangeError|AggregateError)\\s*\\(", planted: 'export const planted = () => { throw new Error("no"); };', fix: "Write `return yield* new NoteNotFound({ ... })`, a Schema.TaggedError with a status and `next`. For a bug of ours: `Effect.die(new Error(\"what broke\"))`" },
  { what: "throw in a rule", withEffect: true, kinds: ["rules", "data"], find: () => "(?<![\\w$.])throw\\s+new\\s+(?!(Error|TypeError|RangeError)\\b)[\\w$]", planted: "export const planted = () => { throw new NotANote(); };", fix: "A rule returns what can go wrong: `Result.fail(new NotANote({ ... }))`. `throw new Error()` is only for a bug" },
  { what: "environment", shared: true, kinds: inCode.filter((kind) => kind !== "settings").concat("start", "runtime"), find: () => "\\bprocess\\s*\\??\\.\\s*env\\b|\\bprocess\\s*\\[|\\benv\\b[^{};]*\\}\\s*=\\s*process\\b|\\b(Bun|Deno)\\s*\\.\\s*env\\b", planted: "export const planted = process.env.PORT;", fix: "Read it with `Config` in the file of kind `settings`, and take it from there" },
  { what: "lock of promises", withEffect: true, kinds: inCode, find: () => "\\b(Map|WeakMap|Set|WeakSet|Record)\\s*<[^;=(){}]*\\bPromise(Like)?\\s*<", planted: "export const planted = new Map<string, Promise<void>>();", fix: "For one change at a time use the `lock` of a transaction or `makeLanes` of @agent-kit/product, for something that is loaded once `Cache`, for something that is shared and closed `RcMap`, and for work that must end before the program does `FiberSet`" },
  { what: "timer", kinds: inCode, find: () => "(?<![\\w$.])(setTimeout|setInterval|setImmediate)\\s*\\(", planted: "export const planted = () => setTimeout(() => {}, 10);", fix: "Use `Effect.sleep`, `Effect.timeout` or `Schedule`, so that a test moves the clock. Work that must happen later is a job" },
  { what: "JSON.parse", withEffect: true, kinds: inCode, find: () => "(?<!\\bResult\\s*\\.\\s*try\\s*\\(\\s*\\{\\s*try\\s*:\\s*\\(\\s*\\)\\s*:\\s*unknown\\s*=>\\s*)\\bJSON\\s*\\.\\s*parse\\b", planted: 'export const planted = JSON.parse("1");', fix: "Decode it: `Schema.decodeUnknownEffect(Schema.fromJsonString(Note))`, or `decodeUnknownResult` in a rule. If a person has to read where the mistake is: `Result.try({ try: (): unknown => JSON.parse(text), catch })`, and decode that" },
  { what: "clock in a rule", shared: true, kinds: ["rules", "data"], find: () => "\\bDate\\s*\\.\\s*now\\b|\\bnew\\s+Date\\s*(\\(\\s*\\)|(?![\\s\\w(]))|\\bperformance\\s*\\.\\s*now\\b", planted: "export const planted = () => Date.now();", fix: "A rule has no clock. Take the time as a value from the service, which reads `Clock` or `DateTime.now`" },
  { what: "cast", kinds: LAYERS, find: () => `(?<![\\w$.])as\\s+(${[...brands].join("|")})\\b(?!\\s*[,}])|(?<![\\w$.])as\\s+never\\b`, planted: 'export const planted = "x" as never;', fix: "A cast skips the check. Make the value with its schema: `NoteId.make(...)` for one of ours, `Schema.decodeUnknownEffect(NoteId)` for one from outside. If a library has a wrong type, decode what it gives, or check it with `Predicate`" },
];
const patternsFor = (path, kind) => PATTERNS.filter(({ kinds, shared, withEffect }) => kinds.includes(kind) && (shared || !isShared(path)) && !(withEffect && isPlain(path)));
/** What the patterns say about one file, as `[line, message]`. */
const habits = (path, kind, { bare, spoken, imports }) => {
  const found = [];
  const shared = isShared(path);
  const E = `(?<![\\w$])(?:${effectNames(imports).map((name) => RegExp.escape(name)).join("|")})`;
  for (const { find, fix } of patternsFor(path, kind))
    for (const match of bare.matchAll(new RegExp(find(E), "g"))) found.push([lineAt(bare, match.index), `${fix}. See ${GUIDE}.`]);
  for (const { wanted, names, at } of imports) {
    const say = (text) => found.push([lineAt(bare, at), text]);
    if (OLD_LIBRARIES.test(wanted) && !(kind === "views" && DRAWS.test(wanted)) && LAYERS.concat("start", "runtime").includes(kind)) say(`Do not use ${wanted}. Schemas are \`Schema\` of effect, and ${ownEdge ? `routes are in ${ownEdge}` : "tools and routes are made from an `action` of @agent-kit/product"}. See ${GUIDE}.`);
    if (UNSTABLE.test(wanted) && !shared && kind !== "tests" && kind !== "script" && !(kind === "pages" && ON_PAGES.some((name) => under(`${name}/`, `${wanted}/`))) && !(path === ownEdge && /^effect\/http(\/|$)/.test(wanted))) say(`${wanted} is unstable, and only the shared packages use it${ownEdge ? ` and effect/http in ${ownEdge}` : ""}. Take what you need from ${ownEdge ? "" : "@agent-kit/product, "}@agent-kit/database or @agent-access/client. If it is missing there, add it there.`);
    if ((OUTSIDE.test(wanted) || (DATABASE.test(wanted) && names.some(([name]) => /^(Database|Files|Jobs|openDatabase)$/.test(name)))) && ["rules", "data", "actions", "pages", "views"].includes(kind)) say(`${PLACES[kind].instead}. ${wanted} belongs in ${home(path, "services") || "a service"}.`);
    if (/^effect\/Effect$/.test(wanted) && names.length && names.some(([name]) => name !== "Effect")) say('Import `{ Effect } from "effect"` and write `Effect.name` in full.');
    if (kind === "rules" && (/^@effect\//.test(wanted) || (/^effect(\/|$)/.test(wanted) && [wanted.slice("effect/".length), ...names.map(([name]) => name)].some((name) => RUNS.test(name))))) say(`A rule is a plain function without Effect. Take only \`Schema\`, \`Result\` and other data from it. Return the value, or a \`Result\` if something can go wrong.${isPlain(path) ? " In `plain` it may give a promise too." : ""}`);
    if (/^@agent-kit\/product\/effect/.test(wanted) && inCode.includes(kind) && names.some(([name]) => name === "bridge")) say("Return the Effect. Only the file of kind `runtime` has a `bridge` to promises.");
    if (/^(node:)?process$/.test(wanted) && names.some(([name]) => name === "env") && kind !== "settings" && kind !== "tests" && kind !== "script") say("Read it with `Config` in the file of kind `settings`.");
  }
  return found;
};
if (settings.map) {
  const allowed = new Set(settings.wrongImports);
  for (const each of allowed) if (mapBefore.map && !mapBefore.wrongImports?.includes(each)) report("map", each, "`wrongImports` only gets shorter. Move the code to where it belongs.");
  const seen = new Set();
  for (const path of code) {
    const kind = kindOf(path);
    if (!kind) continue;
    const parts = partsOf(path);
    if (kind === "index" && /\S/.test(parts.bare.replace(/\bexport\s+(type\s+)?(\{[^{}]*\}|\*(\s*as\s+[\w$]+)?)\s*from\s*(["'])[^"']*\4\s*;?|\bimport\s*(["'])[^"']*\5\s*;?|^#!.*/g, ""))) report("map", path, 'A file of kind `index` has only lines such as `export { Notes } from "./notes.ts"`. Move the rest into a file of its kind.');
    if (!hasOwnChecker)
      for (const [target, place, fix] of wrongImports(path, kind, parts)) {
        seen.add(`${path} -> ${target}`);
        if (!allowed.has(`${path} -> ${target}`)) report("layer", place, fix);
      }
    if (!isApart(path)) for (const [line, fix] of habits(path, kind, parts)) report("pattern", `${path}:${line}`, fix);
  }
  for (const each of allowed) if (!seen.has(each)) report("map", each, "This import is gone. Remove it from `wrongImports` in standard.json.");
  if (!oldCode.length)
    for (const [path, { dependencies }] of manifests)
      for (const name of Object.keys(dependencies ?? {})) if (OLD_LIBRARIES.test(name) && !isOld(path) && !(name === "hono" && map.some(({ kind }) => kind === "views"))) report("pattern", path, `Remove ${name}. This repository has moved to Effect. A client that only tests use goes into devDependencies.`);
}

// 10. The type check knows Effect. The list of rules is here, and `--write` makes effect.json from it and from the map.
const HOLD = {
  // Wrong code.
  always: ["classSelfMismatch", "duplicatePackage", "effectFnImplicitAny", "emptySchemaStructInTool", "errorPayloadShadowsName", "experimentalApiUsage", "floatingEffect", "floatingEffectInVitest", "genericEffectServices", "missingEffectContext", "missingEffectError", "missingLayerContext", "missingReturnYieldStar", "missingStarInYieldEffectGen", "nonObjectEffectServiceType", "obsoleteMatchImport", "obsoleteSchemaImport", "outdatedApi", "overriddenSchemaConstructor", "promiseInEffectSuccess", "schemaClassObjectLiteral", "schemaLiteralNonFinite", "schemaOpaqueInstanceMember", "unstableApiUsage", "catchUnfailableEffect", "effectFnIife", "effectGenUsesAdapter", "effectInFailure", "effectInVoidSuccess", "layerMergeAllWithDependencies", "lazyPromiseInEffectSync", "multipleEffectProvide", "returnEffectInGen", "scopeInLayerEffect", "serviceNotAsClass"],
  // What a product must not do, and a test or a script may.
  product: ["anyUnknownInErrorContext", "schemaClassMissingBrand", "unsafeEffectTypeAssertion", "effectTryWithoutCatch", "globalErrorInEffectCatch", "globalErrorInEffectFailure", "leakingRequirements", "preferUnsafeConstructor", "runEffectInsideEffect", "schemaSyncInEffect", "tryCatchInEffectGen", "unknownInEffectCatch", "abortControllerInEffect", "promiseAllInEffect", "promiseRaceInEffect", "missingConcurrencyOption", "effectFnOpportunity", "preferSchemaTaggedError", "processEnvInEffect", "globalConsoleInEffect", "globalFetchInEffect", "globalTimersInEffect", "globalRandomInEffect", "globalDateInEffect", "cryptoRandomUUIDInEffect", "strictEffectProvide", "extendsNativeError", "asyncFunction", "newPromise", "cryptoRandomUUID", "globalConsole", "globalDate", "globalFetch", "globalRandom", "globalTimers", "processEnv", "schemaSync"],
};
/** The rules that do not hold for a kind. */
const LOOSE = {
  start: ["strictEffectProvide", "schemaSync"],
  // HttpClient of Effect is unstable. Inside `Effect.tryPromise` a request has a typed error and a signal that stops it. Outside it is refused.
  services: ["globalFetchInEffect"],
  client: ["globalFetchInEffect"],
  runtime: ["strictEffectProvide", "extendsNativeError"],
  settings: ["processEnv", "processEnvInEffect"],
  // A date from a text is a value. The clock is refused by the patterns.
  rules: ["globalDate"],
  data: ["globalDate"],
  views: ["globalDate"],
  // A browser may get a page without Effect.
  pages: ["asyncFunction", "extendsNativeError", "newPromise", "cryptoRandomUUID", "globalConsole", "globalDate", "globalFetch", "globalFetchInEffect", "globalRandom", "globalTimers", "schemaSync", "strictEffectProvide", "missingConcurrencyOption"],
  script: HOLD.product,
  tests: HOLD.product,
};
/** What a rule in `plain` may have: it gives promises, and its errors are classes of JavaScript. */
const PLAIN_RULE = ["asyncFunction", "newPromise", "extendsNativeError"];
/** The shared packages wrap these for the products, so they use them. */
const WRAPPED = ["asyncFunction", "cryptoRandomUUID", "cryptoRandomUUIDInEffect", "effectFnOpportunity", "extendsNativeError", "globalConsole", "globalConsoleInEffect", "globalFetch", "globalFetchInEffect", "globalTimers", "globalTimersInEffect", "leakingRequirements", "newPromise", "preferSchemaTaggedError", "strictEffectProvide"];
const severities = (rules, level) => Object.fromEntries(rules.map((rule) => [rule, level]));
const globs = (path) => (path.endsWith("/") ? `${path}**/*` : path);
/** The settings of the type check for this repository. */
const effectSettings = () => {
  const overrides = [];
  const loosen = (include, rules, allowed) => include.length && overrides.push({ include, options: { ...(rules.length && { diagnosticSeverity: severities(rules, "off") }), ...(allowed && { allowedUnstableApis: allowed }) } });
  const allowed = { start: STARTS, runtime: STARTS, pages: ON_PAGES, script: IN_TESTS, tests: IN_TESTS };
  // The last entry counts, and the closest line has to. So a line inside one of another kind comes after it, and says what is different.
  const around = (line) => byLength.find((each) => each !== line && each.path !== line.path && under(each.path, line.path));
  const isInside = (line) => (around(line)?.kind ?? line.kind) !== line.kind;
  for (const [kind, rules] of Object.entries(LOOSE)) loosen(map.filter((line) => line.kind === kind && !isInside(line)).map((line) => globs(line.path)), rules, allowed[kind]);
  for (const line of byLength.filter(isInside).reverse()) {
    const [here, there] = [line.kind, around(line).kind].map((kind) => ({ off: LOOSE[kind] ?? [], unstable: allowed[kind] ?? [] }));
    const changes = { ...severities(there.off.filter((rule) => !here.off.includes(rule)), "error"), ...severities(here.off.filter((rule) => !there.off.includes(rule)), "off") };
    const options = { ...(Object.keys(changes).length && { diagnosticSeverity: changes }), ...(here.unstable !== there.unstable && (here.unstable.length || there.unstable.length) && { allowedUnstableApis: here.unstable }) };
    if (Object.keys(options).length) overrides.push({ include: [globs(line.path)], options });
  }
  if (ownEdge) loosen([ownEdge], [], IN_OWN_EDGE);
  // From the widest entry to the closest, and inside each from the widest line to the closest, because the last one counts.
  for (const start of Object.keys(plain).sort((a, b) => a.length - b.length)) {
    const mine = kindOfEntry(start);
    const off = mine === "rules" ? PLAIN_RULE : HOLD.product;
    loosen([globs(start)], off);
    for (const line of byLength.filter((each) => each.path !== start && under(start, each.path) && !isOld(each.path)).reverse()) {
      const on = off.filter((rule) => !LOOSE[line.kind]?.includes(rule));
      if (line.kind !== mine) on.length && overrides.push({ include: [globs(line.path)], options: { diagnosticSeverity: severities(on, "error") } });
      else if (around(line)?.kind !== mine) loosen([globs(line.path)], off);
    }
  }
  const folders = ["test", "tests", "e2e", "evals", "checks", "pilot"].map((name) => `**/${name}/**/*`);
  loosen([...folders, "**/*.test.*", "**/*.spec.*", "**/*.testing.*", "**/*.config.*", "**/generated/**/*", "**/vendor/**/*", ...(settings.skip ?? []).map(globs), ...oldCode.map(globs)], HOLD.product, IN_TESTS);
  // After the line for tests, because the last list of unstable modules counts, and their tests use the same ones.
  for (const { name, folder } of packages) if (Object.hasOwn(SHARED, name ?? "")) loosen([`${folder}**/*`], WRAPPED, [...SHARED[name], ...IN_TESTS.filter((each) => !SHARED[name].includes(each))]);
  // The name of a folder with code of the product can look like one of tests.
  const strict = map.filter((line) => line.path.endsWith("/") && isTest(line.path) && LAYERS.includes(line.kind) && !isApart(line.path));
  for (const { path, kind } of strict) overrides.push({ include: [globs(path)], options: { diagnosticSeverity: severities(HOLD.product.filter((rule) => !LOOSE[kind]?.includes(rule) && !(isPlain(path) && PLAIN_RULE.includes(rule))), "error") } });
  return { compilerOptions: { plugins: [{ name: "@effect/language-service", includeSuggestionsInTsc: false, diagnosticSeverity: severities([...HOLD.always, ...HOLD.product], "error"), allowedUnstableApis: [], overrides }] } };
};
const TABLE = ["<!-- map: made from standard.json by `node scripts/standard.mjs --write` -->", "<!-- /map -->"];
const table = () => {
  const kinds = [...new Set(map.map(({ kind }) => kind))];
  const rows = map.map(({ path, kind, holds }) => `| \`${path}\` | ${kind} | ${holds.replaceAll("|", "\\|")} |`);
  const uses = kinds.filter((kind) => PLACES[kind]).map((kind) => `| ${kind} | ${PLACES[kind].says} | ${PLACES[kind].uses?.join(", ") ?? (kind === "index" ? "what it shows" : "everything")} |`);
  const apart = Object.entries(plain).map(([path, why]) => `| \`${path}\` | ${String(why).replaceAll("|", "\\|")} |`);
  if (apart.length) rows.push("", "| Stays without Effect | Why |", "| --- | --- |", ...apart);
  return [TABLE[0], "", "| Path | Kind | Holds |", "| --- | --- | --- |", ...rows, "", "| Kind | What it is | May import |", "| --- | --- | --- |", ...uses, "", TABLE[1]].join("\n");
};
const flat = (text) => text.replace(/-{3,}/g, "---").replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n").trim();
if (process.argv.includes("--write") && settings.map && !problems.some(([rule]) => rule === "map")) {
  // A short list stands on one line, as formatters write it.
  const short = (text) => text.replace(/^(.*)\[\n([^[\]{}]*?)\n\s*\](,?)$/gm, (long, start, items, end) => [`${start}[${items.trim().replace(/\n\s*/g, " ")}]${end}`].map((line) => (line.length > 100 ? long : line))[0]);
  if (usesEffect) writeFileSync(at("effect.json"), `${short(JSON.stringify(effectSettings(), null, 2))}\n`);
  if (!hasOwnChecker && files.includes("AGENTS.md")) {
    const guide = read("AGENTS.md");
    const [from, to] = TABLE.map((mark) => guide.indexOf(mark));
    const heading = /^#+ where things go.*$/im.exec(guide);
    if (from !== -1 && to > from) writeFileSync(at("AGENTS.md"), guide.slice(0, from) + table() + guide.slice(to + TABLE[1].length));
    else if (heading) writeFileSync(at("AGENTS.md"), `${guide.slice(0, heading.index + heading[0].length)}\n\n${table()}${guide.slice(heading.index + heading[0].length)}`);
  }
}
if (settings.map && !hasOwnChecker && files.includes("AGENTS.md")) {
  const guide = read("AGENTS.md");
  const [from, to] = TABLE.map((mark) => guide.indexOf(mark));
  if (from === -1 || to < from || flat(guide.slice(from, to + TABLE[1].length)) !== flat(table())) report("map", "AGENTS.md", "`Where things go` differs from the map in standard.json. Run `node scripts/standard.mjs --write`.");
}
if (usesEffect) {
  const catalog = Object.fromEntries(files.includes("pnpm-workspace.yaml") ? [...read("pnpm-workspace.yaml").matchAll(/^\s+["']?([@\w/-]+)["']?:\s*["']?([^\s"'#]+)/gm)].map(([, name, version]) => [name, version]) : []);
  for (const [path, manifest] of manifests)
    for (const [name, given] of Object.entries(usesOf(manifest))) {
      const wanted = name === "@effect/tsgo" ? TSGO : EFFECT;
      if (isEffect(name) && (given === "catalog:" ? (catalog[name] ?? manifest.catalog?.[name] ?? manifests.find(([, each]) => each.workspaces?.catalog?.[name])?.[1].workspaces.catalog[name]) : given) !== wanted) report("effect", path, `Use ${name} ${wanted}, without a range. All repositories have the same version.`);
    }
  if (!manifests.some(([, manifest]) => usesOf(manifest)["@effect/tsgo"])) report("effect", "package.json", `Add @effect/tsgo ${TSGO} to devDependencies.`);
  const typecheck = reaches("typecheck");
  const started = [...typecheck.matchAll(/[\w./-]+\.[cm]?[jt]s\b/g)].map(([path]) => posix.normalize(path)).filter((path) => known.has(path)).map((path) => partsOf(path).spoken);
  if (!/\beffect-tsgo\b/.test([typecheck, ...started].join("\n")) || /(?<!effect-tsgo\s+)\btsc\b/.test(scripts.typecheck ?? "")) report("effect", "package.json", "Let `typecheck` run `effect-tsgo tsc` in place of `tsc`. It is the same compiler, and it knows Effect.");
  const wanted = effectSettings().compilerOptions.plugins[0];
  const isLoose = ({ options: { diagnosticSeverity, ...more } = {} }) => Object.keys(more).length > 0 || !Object.values(diagnosticSeverity ?? {}).every(isError);
  const plugin = (path) => {
    const own = jsonc(read(path));
    const base = [own.extends ?? []].flat().filter((each) => each.startsWith(".")).map((each) => posix.join(posix.dirname(path), each.endsWith(".json") ? each : `${each}.json`));
    const mine = own.compilerOptions?.plugins;
    return mine ? { folder: posix.dirname(path), ...[mine].flat().find(({ name }) => name === "@effect/language-service") } : base.filter((each) => known.has(each)).map(plugin).findLast(Boolean);
  };
  const isNew = !known.has("effect.json") && existsSync(at("effect.json"));
  if (isNew) report("effect", "effect.json", "Add it to git: `git add effect.json`. The standard reads only files that git knows.");
  for (const path of isNew ? [] : ours.filter((path) => /(^|\/)tsconfig[^/]*\.json$/.test(path))) {
    const found = plugin(path);
    const same = (one) => (each) => JSON.stringify(each) === JSON.stringify(one);
    const isStrict =
      found?.folder === "." &&
      found.diagnostics !== false &&
      !found.ignoreEffectErrorsInTscExitCode &&
      Object.keys(wanted.diagnosticSeverity).every((rule) => isError(found.diagnosticSeverity?.[rule])) &&
      !found.allowedUnstableApis?.length &&
      !found.allowedExperimentalApis?.length &&
      (found.overrides ?? []).every((one) => !isLoose(one) || wanted.overrides.some(same(one))) &&
      wanted.overrides.every((one) => isLoose(one) || found.overrides?.some(same(one)));
    if (!isStrict) report("effect", path, 'Let it extend `effect.json` at the root, by itself or through another tsconfig, and set no `plugins` of its own. `node scripts/standard.mjs --write` makes that file from the map.');
  }
  for (const path of code) if (/@effect-(diagnostics|expect-leaking)/.test(read(path))) report("silenced", path, "Remove the comment that switches a rule of Effect off. Where a rule does not hold follows from the kind of the file.");
}

// 11. Settings can look right and still do nothing. So when they change, lint and the compiler get code with a mistake, and have to notice.
const MISTAKES = [
  { by: "lint", code: "export const planted = (value: any): unknown => value;\n", says: /no-?explicit-?any/i, what: "an `any`" },
  { by: "lint", code: "Promise.resolve(1);\nexport const planted = 1;\n", says: /no-?floating-?promises/i, what: "a lost promise" },
  { by: "typecheck", code: "export const planted: number = true;\n", says: /TS2322/, what: "a wrong type" },
];
const NEEDS = 'import { Effect } from "effect";\n';
const WORK = `${NEEDS}declare const work: Effect.Effect<number, "no">;\n`;
/** The rules of Effect, one mistake for each kind of rule. Each goes into every folder and file of the map where the rule holds. */
const EFFECT_MISTAKES = [
  ["floatingEffect", `${NEEDS}Effect.log("lost");\nexport const planted = 1;\n`, "an Effect that never runs"],
  ["missingEffectError", `${WORK}export const planted: Effect.Effect<number> = work;\n`, "an error that is left out"],
  ["missingReturnYieldStar", `${NEEDS}export const planted = Effect.gen(function* () {\n  yield* Effect.fail("no" as const);\n});\n`, "code after a failure"],
  ["tryCatchInEffectGen", `${NEEDS}export const planted = Effect.gen(function* () {\n  try {\n    return yield* Effect.succeed(1);\n  } catch {\n    return 0;\n  }\n});\n`, "try and catch in an Effect"],
  ["globalErrorInEffectFailure", `${NEEDS}export const planted = Effect.fail(new Error("no"));\n`, "a failure without a type"],
  ["asyncFunction", "export const planted = async () => 1;\n", "an async function"],
  ["globalFetch", 'export const planted = () => fetch("https://example.com");\n', "a plain fetch"],
  ["globalTimers", "export const planted = () => setTimeout(() => {}, 10);\n", "a timer"],
  ["globalDate", "export const planted = () => Date.now();\n", "the clock of the computer"],
  ["processEnv", "export const planted = process.env.PORT;\n", "a setting that is read anywhere"],
  ["missingConcurrencyOption", `${NEEDS}export const planted = Effect.forEach([1, 2], (n) => Effect.succeed(n));\n`, "many things at once without a limit"],
  ["unstableApiUsage", 'import { HttpClient } from "effect/http";\nexport const planted = HttpClient.get("https://example.com");\n', "an unstable part of Effect"],
];
const scriptsOnMain = JSON.parse(onMain("package.json") ?? "{}").scripts;
const changed =
  JSON.stringify(scriptsOnMain) !== JSON.stringify(scripts) ||
  files.some((path) => /(^|\/)(tsconfig[^/]*\.json|biome\.jsonc?|\.oxlintrc\.json|effect\.json)$/.test(path) && onMain(path) !== read(path));
if (process.argv.includes("--prove") || (judge === root && !problems.length && changed)) {
  /** One folder of each part that has code of the product. */
  const places = new Map();
  for (const path of code.filter((each) => /\.tsx?$/.test(each) && !/\.d\.ts$/.test(each) && !isTest(each) && !/^(scripts|examples?)\//.test(each) && each.includes("/")))
    if (!/\.config\./.test(path)) places.set(/^(.*?\bsrc)\//.exec(path)?.[1] ?? path.split("/").slice(0, path.startsWith("packages/") ? 2 : 1).join("/"), dirname(path));
  /** One folder for each line of the map with code that has moved to Effect. A new file beside files with lines of their own has no line, and all rules hold. */
  const moved = new Map();
  if (usesEffect && settings.map)
    for (const path of code.filter((each) => /\.tsx?$/.test(each) && LAYERS.includes(kindOf(each)) && !isApart(each) && Object.keys(usesOf(packageOf(each) ?? {})).includes("effect"))) {
      const planted = join(dirname(path), "planted-by-standard.ts");
      const line = byLength.find((each) => under(each.path, planted));
      if (!isApart(planted) && (!line || LAYERS.includes(kindOf(planted)))) moved.set(line?.path ?? dirname(path), { folder: dirname(path), kind: line?.kind });
    }
  for (const { path, kind } of map.filter((line) => PLACES[line.kind]?.uses)) {
    const file = path.endsWith("/") ? `${path}planted-by-standard.ts` : path;
    const texts = patternsFor(file, kind);
    for (const { what, planted } of texts) if (!isApart(file) && !habits(file, kindOf(file), (({ bare, spoken }) => ({ bare, spoken, imports: importsIn({ bare, spoken }) }))(strip(WORK + planted))).length) problems.push(["proof", path, `The standard does not notice "${what}" here. Tell the owner of agent-kit.`]);
    const wrong = !hasOwnChecker && map.find((line) => ["services", "actions"].includes(line.kind) || (line.kind === "start" && !isOld(file)));
    if (wrong && !PLACES[kind].uses.includes(wrong.kind)) {
      const target = code.find((each) => under(wrong.path, each) && kindOf(each) === wrong.kind);
      const text = strip(`import { planted } from "./${posix.relative(posix.dirname(file), target ?? file)}";\n`);
      if (target && !wrongImports(file, kind, { ...text, imports: importsIn(text) }).length) problems.push(["proof", path, `The standard does not notice an import of ${target} here. Tell the owner of agent-kit.`]);
    }
  }
  const manager = (manifest.packageManager ?? "npm").split("@")[0];
  for (const by of ["lint", "typecheck"].filter((name) => scripts[name])) {
    let left = [...places].flatMap(([part, folder], at) =>
      MISTAKES.filter((one) => one.by === by).map((one, index) => ({ ...one, part, path: join(folder, `planted-by-standard-${at}-${index}.ts`) })),
    );
    if (by === "typecheck")
      left.push(...[...moved].flatMap(([part, { folder, kind }], at) => {
        const off = [...(LOOSE[kind] ?? []), ...(isPlain(join(folder, "planted-by-standard.ts")) ? PLAIN_RULE : []), ...(isShared(join(folder, "x")) ? ["unstableApiUsage", ...WRAPPED] : [])];
        return EFFECT_MISTAKES.filter(([rule]) => !off.includes(rule)).map(([rule, text, what], index) => ({ by, part, what, code: text, line: true, says: new RegExp(`\\(${rule}(InEffect)?\\)`), path: join(folder, `planted-effect-${at}-${index}.ts`) }));
      }));
    const all = left.length;
    // One command can hide the next, so what was noticed is taken out and the rest is tried again.
    while (left.length) {
      let output = "";
      let failed = false;
      try {
        for (const { path, code: text } of left) writeFileSync(at(path), text);
        const { status, stdout, stderr } = spawnSync(manager, ["run", by], { cwd: root, encoding: "utf8", maxBuffer: 1e9, timeout: 300_000, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
        output = stdout + stderr;
        failed = status !== 0;
      } finally {
        for (const { path } of left) rmSync(at(path), { force: true });
      }
      const missed = left.filter(({ path, says, line }) => {
        const name = path.split("/").at(-1);
        if (line) return !output.split("\n").some((each) => each.includes(name) && says.test(each));
        for (let at = output.indexOf(name); at !== -1; at = output.indexOf(name, at + 1)) if (says.test(output.slice(Math.max(0, at - 300), at + 300))) return false;
        return true;
      });
      if (failed && missed.length < left.length) {
        left = missed;
        continue;
      }
      // It never got to the code.
      const why = failed && left.length === all && /^.*\b(error|cannot|not found)\b.*$/im.exec(output)?.[0].trim();
      if (why && !output.includes("planted-")) problems.push(["proof", "package.json", `\`${manager} run ${by}\` ends before it looks at the code: ${why.slice(0, 200)}`]);
      else for (const { part, what } of left) problems.push(["proof", part, `\`${manager} run ${by}\` does not notice ${what} here${failed ? "" : ", and ends well"}. Let it look at all code, and fail.`]);
      break;
    }
  }
}

for (const [rule, path, fix] of problems) console.error(`${rule.padEnd(10)} ${path ?? ""}\n           ${fix}`);
console.error(problems.length ? `\n${problems.length} problems. The standard is explained in agent-kit/docs/repository-standard.md.` : "This repository meets the standard.");
process.exitCode = problems.length ? 1 : 0;
