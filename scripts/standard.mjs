#!/usr/bin/env node
/**
 * What every Agent Kit repository must have so that an agent can work in it unsupervised.
 * The original is agent-kit/standard/standard.mjs. Copy it unchanged to scripts/standard.mjs.
 * Run: node scripts/standard.mjs [folder] [--prove]. Exceptions live in standard.json, each with a reason and an end date.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(process.argv.slice(2).find((word) => !word.startsWith("--")) ?? ".");
const at = (path) => join(root, path);
const read = (path) => readFileSync(at(path), "utf8");
const tracked = execFileSync("git", ["ls-files", "-sz"], { cwd: root, encoding: "utf8", maxBuffer: 1e8 }).split("\0");
const files = tracked
  .map((line) => line.split("\t")[1])
  .filter((path) => path && existsSync(at(path)));

/** @type {{ catalogue?: string, skip?: string[], maxLines?: Record<string, number>, exceptions?: { rule: string, path?: string, reason: string, until: string }[] }} */
const settings = existsSync(at("standard.json")) ? JSON.parse(read("standard.json")) : {};
const problems = [];
const today = new Date().toISOString().slice(0, 10);
const DAY = 86_400_000;
const latest = new Date(Date.now() + 92 * DAY).toISOString().slice(0, 10);
for (const { rule, path, reason, until } of settings.exceptions ?? [])
  if (["settings", "copies", "exceptions", "ci", "check", "lint", "proof"].includes(rule))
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

// 8. Settings can look right and still do nothing. So when they change, lint and the compiler get code with a mistake, and have to notice.
const MISTAKES = [
  { by: "lint", code: "export const planted = (value: any): unknown => value;\n", says: /no-?explicit-?any/i, what: "an `any`" },
  { by: "lint", code: "Promise.resolve(1);\nexport const planted = 1;\n", says: /no-?floating-?promises/i, what: "a lost promise" },
  { by: "typecheck", code: "export const planted: number = true;\n", says: /TS2322/, what: "a wrong type" },
];
const scriptsOnMain = JSON.parse(onMain("package.json") ?? "{}").scripts;
const changed =
  JSON.stringify(scriptsOnMain) !== JSON.stringify(scripts) ||
  files.some((path) => /(^|\/)(tsconfig[^/]*\.json|biome\.jsonc?|\.oxlintrc\.json)$/.test(path) && onMain(path) !== read(path));
if (process.argv.includes("--prove") || (judge === root && !problems.length && changed)) {
  /** One folder of each part that has code of the product. */
  const places = new Map();
  for (const path of code.filter((each) => /\.tsx?$/.test(each) && !/\.d\.ts$/.test(each) && !isTest(each) && !/^(scripts|examples?)\//.test(each) && each.includes("/")))
    if (!/\.config\./.test(path)) places.set(/^(.*?\bsrc)\//.exec(path)?.[1] ?? path.split("/").slice(0, path.startsWith("packages/") ? 2 : 1).join("/"), dirname(path));
  const manager = (manifest.packageManager ?? "npm").split("@")[0];
  for (const by of ["lint", "typecheck"].filter((name) => scripts[name])) {
    let left = [...places].flatMap(([part, folder], at) =>
      MISTAKES.filter((one) => one.by === by).map((one, index) => ({ ...one, part, path: join(folder, `planted-by-standard-${at}-${index}.ts`) })),
    );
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
      const missed = left.filter(({ path, says }) => {
        const name = path.split("/").at(-1);
        for (let at = output.indexOf(name); at !== -1; at = output.indexOf(name, at + 1)) if (says.test(output.slice(Math.max(0, at - 300), at + 300))) return false;
        return true;
      });
      if (failed && missed.length < left.length) {
        left = missed;
        continue;
      }
      for (const { part, what } of left) problems.push(["proof", part, `\`${manager} run ${by}\` does not notice ${what} here${failed ? "" : ", and ends well"}. Let it look at all code, and fail.`]);
      break;
    }
  }
}

for (const [rule, path, fix] of problems) console.error(`${rule.padEnd(10)} ${path ?? ""}\n           ${fix}`);
console.error(problems.length ? `\n${problems.length} problems. The standard is explained in agent-kit/docs/repository-standard.md.` : "This repository meets the standard.");
process.exitCode = problems.length ? 1 : 0;
