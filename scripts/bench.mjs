#!/usr/bin/env node
/**
 * Runs a benchmark, and says what got better or worse for users, and where. A benchmark never fails a change: it informs one.
 * The original is agent-kit/standard/bench.mjs. Copy it unchanged to scripts/bench.mjs.
 *
 *   "bench": "node scripts/bench.mjs tsx evals/headline.ts"
 *
 *   pnpm bench                  run it, and compare with the results in evals/baselines
 *   pnpm bench --against main   run that version too, now and on this computer, and compare the two
 *   pnpm bench --save           keep this result in evals/baselines
 *   node scripts/bench.mjs --check                 are the kept results complete? No run, no model
 *   node scripts/bench.mjs --compare old.json new.json
 *
 * The command after bench.mjs writes one result, as `problemsOf` describes it, to the path in BENCH_OUT. It also builds
 * what it needs, and uses only evals/ and what is released, because --against runs the same command in the older version:
 *   "bench": "node scripts/bench.mjs sh -c 'pnpm build && node evals/headline.ts'"
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const KEPT = "evals/baselines";
/** What was downloaded. It stays out of git, and can be large. */
const DATA = "evals/data";
const FORMS = ["public", "synthetic", "comparison"];
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const say = (text = "") => console.log(text);
/** Ends with this text alone. It is thrown, so that the older version is always cleaned up. */
const stop = (text) => {
  throw new Error(text);
};
process.on("uncaughtException", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});

/** What is wrong with a result. Totals are not in it: they are always counted from the cases. */
function problemsOf(result) {
  const problems = [];
  const need = (fine, fix) => fine || problems.push(fix);
  const text = (value) => typeof value === "string" && value.trim() !== "";
  need(/^[a-z0-9][a-z0-9-]*$/.test(result.benchmark ?? ""), "`benchmark`: a short name in lower case.");
  need(FORMS.includes(result.form), `\`form\`: ${FORMS.join(", ")}.`);
  need(text(result.question) && result.question.endsWith("?"), "`question`: what a user would ask, such as `Does search find the right conversation?`");
  need(text(result.data?.source) && text(result.data?.version) && text(result.data?.licence), "`data`: its source, exact version and licence. For our own: the script, its seed and Apache-2.0.");
  need(text(result.subject?.name) && text(result.subject?.version), "`subject`: name and version of what was measured, ours or other software.");
  need(text(result.run?.command) && text(result.run?.machine) && !Number.isNaN(Date.parse(result.run?.at)), "`run`: command, machine and `at`.");
  need(result.run?.model === null || text(result.run?.model), "`run.model`: the exact model, or null if none was called.");
  const metrics = Object.entries(result.metrics ?? {});
  need(metrics.length > 0 && metrics.every(([, { unit, better }]) => text(unit) && ["higher", "lower"].includes(better)), "`metrics`: each with a unit, and whether higher or lower is better.");
  need(metrics.some(([name]) => name === result.main), "`main`: the one metric that decides.");
  const cases = Array.isArray(result.cases) ? result.cases : [];
  need(cases.length > 0, "`cases`: at least one.");
  need(new Set(cases.map(({ id }) => id)).size === cases.length, "`cases`: every id once. Average repeated runs of a case.");
  for (const one of cases) {
    if (!text(one.id) || !text(one.group) || !(one.from === undefined || text(one.from))) problems.push(`Case ${one.id}: give it an id and a group. \`from\` is optional: the document or template it shares with others.`);
    else if (!Number.isFinite(one.values?.[result.main])) problems.push(`Case ${one.id}: no \`${result.main}\`. A case that crashed counts as the worst value, and is not left out.`);
    else for (const [name, value] of Object.entries(one.values)) if (!result.metrics?.[name] || !Number.isFinite(value)) problems.push(`Case ${one.id}: \`${name}\` is not a number, or not in \`metrics\`.`);
  }
  return problems;
}

const mean = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;
/**
 * The 95% interval of the mean difference, from drawing the cases again 2,000 times. The same input gives the same answer.
 * One of many groups looks different by chance, so the more there are, the wider the interval of each.
 * Cases with the same `from`, such as one document or one template, are drawn together, because they rise and fall together.
 */
function interval(some, difference, groups = 1) {
  const drawn = [...Map.groupBy(some, ([, { id, from }]) => from ?? id).values()].map((pairs) => pairs.map(difference));
  let seed = 1;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const means = Array.from({ length: 2000 }, () => mean(drawn.flatMap(() => drawn[Math.floor(random() * drawn.length)]))).sort((a, b) => a - b);
  const cut = Math.floor(50 / groups);
  return [means[cut], means[1999 - cut]];
}

const isTime = (unit) => /^(ms|s)$/.test(unit);
/** Shares are averaged. Sizes and times are compared as a ratio, or the few largest cases would decide alone. */
const scaleOf = (unit, values) =>
  unit === "share" || values.some((value) => value <= 0)
    ? { to: (value) => value, from: (value) => value, change: (value) => change(value, unit) }
    : { to: Math.log, from: Math.exp, change: (value) => `${value > 0 ? "+" : ""}${(100 * (Math.exp(value) - 1)).toFixed(1)}%` };
const average = (values, unit) => {
  const scale = scaleOf(unit, values);
  return scale.from(mean(values.map(scale.to)));
};

const show = (value, unit) => (unit === "share" ? `${(100 * value).toFixed(1)}%` : `${Number(value.toPrecision(3))} ${unit}`);
const change = (value, unit) => (value > 0 ? "+" : "") + (unit === "share" ? `${(100 * value).toFixed(1)} points` : show(value, unit));
const label = ({ subject }) => `${subject.name} ${subject.version}`;

/** Why two results say nothing about each other, if so. */
function incomparable(old, now) {
  if (old.benchmark !== now.benchmark) return "They are different benchmarks.";
  if (old.data.version !== now.data.version) return "The data changed. Run the old version again on the new data: --against <version>.";
  if (old.run.model !== now.run.model) return "Another model did the work. Run both with the same one: --against <version>.";
  if (now.run.model && Math.abs(Date.parse(old.run.at) - Date.parse(now.run.at)) > 86_400_000) return "A model does not do the same on another day. Run both now: --against <version>.";
  return undefined;
}

function compare(old, now) {
  say(`\n${label(now)} next to ${label(old)}`);
  const why = incomparable(old, now);
  if (why) return say(`  Not compared. ${why}`);
  const before = new Map(old.cases.map((one) => [one.id, one]));
  const pairs = now.cases.filter(({ id }) => before.has(id)).map((one) => [before.get(one.id), one]);
  if (!pairs.length) return say("  Not compared. They share no case.");
  const alone = now.cases.length + old.cases.length - 2 * pairs.length;
  say(`  ${pairs.length} cases that both have${alone ? `, and ${alone} that only one has, not counted` : ""}`);
  for (const [name, { unit, better }] of Object.entries(now.metrics)) {
    if (isTime(unit) && old.run.machine !== now.run.machine) {
      say(`  ${name}: not compared, another computer`);
      continue;
    }
    const both = pairs.filter((pair) => pair.every(({ values }) => Number.isFinite(values[name])));
    if (!both.length) continue;
    const groups = new Set(both.map(([, { group }]) => group));
    const row = (title, some, among) => {
      const sides = [0, 1].map((side) => some.map((pair) => pair[side].values[name]));
      const scale = scaleOf(unit, sides.flat());
      const [low, high] = interval(some, ([a, b]) => scale.to(b.values[name]) - scale.to(a.values[name]), among);
      const sources = new Set(some.map(([, { id, from }]) => from ?? id)).size;
      const good = better === "higher" ? low > 0 : high < 0;
      const bad = better === "higher" ? high < 0 : low > 0;
      // Another run of the same version moves all its times together, and one run of each cannot show that.
      const verdict = isTime(unit) ? "times differ from run to run, no verdict" : sources < 10 ? "too few cases to say" : good ? "BETTER" : bad ? "WORSE" : "no difference shown";
      const [a, b] = sides.map((values) => average(values, unit));
      say(`  ${title.padEnd(32)} ${show(a, unit).padStart(10)} -> ${show(b, unit).padStart(10)}   ${scale.change(low)} to ${scale.change(high)}   ${verdict}`);
    };
    row(name + (name === now.main ? " (main)" : ""), both);
    if (name !== now.main) continue;
    for (const group of groups) row(`  ${group}`, both.filter(([, one]) => one.group === group), groups.size);
    const worse = both.filter(([a, b]) => !b.held && (better === "higher" ? b.values[name] < a.values[name] : b.values[name] > a.values[name]));
    if (worse.length) say(`  Got worse: ${worse.slice(0, 20).map(([, { id }]) => id).join("; ")}${worse.length > 20 ? ` and ${worse.length - 20} more` : ""}`);
  }
}

/** Where to look next. Held-back cases count, and are never named: whoever sees them would tune for them. */
function summary(result) {
  const { unit, better } = result.metrics[result.main];
  const of = (some) => average(some.map(({ values }) => values[result.main]), unit);
  const held = result.cases.filter((one) => one.held);
  say(`${label(result)}: ${result.question}`);
  say(`  ${result.main} ${show(of(result.cases), unit)} over ${result.cases.length} cases${held.length ? `, ${show(of(held), unit)} over the ${held.length} held back` : ""}`);
  const groups = [...Map.groupBy(result.cases, ({ group }) => group)].sort(([, a], [, b]) => (better === "higher" ? 1 : -1) * (of(a) - of(b)));
  say(`  Weakest first: ${groups.slice(0, 8).map(([name, some]) => `${name} ${show(of(some), unit)} (${some.length})`).join(", ")}`);
  const best = (better === "higher" ? Math.max : Math.min)(...result.cases.map(({ values }) => values[result.main]));
  const worst = result.cases.filter((one) => !one.held && one.values[result.main] !== best).sort((a, b) => (better === "higher" ? 1 : -1) * (a.values[result.main] - b.values[result.main]));
  if (worst.length) say(`  Worst cases: ${worst.slice(0, 10).map(({ id }) => id).join("; ")}`);
}

const kept = () => (existsSync(KEPT) ? readdirSync(KEPT).filter((name) => name.endsWith(".json")).map((name) => join(KEPT, name)) : []);
const checked = (path) => {
  const result = read(path);
  const problems = problemsOf(result);
  if (problems.length) stop(`${path}\n  ${problems.slice(0, 10).join("\n  ")}`);
  return result;
};

function run(command, folder, version) {
  const out = join(mkdtempSync(join(tmpdir(), "bench-")), "result.json");
  const bin = join(folder, "node_modules/.bin");
  const machine = `${cpus()[0]?.model ?? "unknown"} x${cpus().length}`;
  const { status } = spawnSync(command[0], command.slice(1), {
    cwd: folder, stdio: "inherit",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BENCH_OUT: out, BENCH_VERSION: version, BENCH_MACHINE: machine },
  });
  if (status !== 0 || !existsSync(out)) stop(`The benchmark ended with ${status} and ${existsSync(out) ? "a" : "no"} result.`);
  return checked(out);
}

const INSTALL = {
  "pnpm-lock.yaml": ["pnpm", "install", "--frozen-lockfile"],
  "package-lock.json": ["npm", "ci"],
  "bun.lock": ["bun", "install", "--frozen-lockfile"],
};
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
/** The older version in a folder of its own, measured with the benchmark of today. */
function runOld(command, ref) {
  const commit = git("rev-parse", "--short", `${ref}^{commit}`);
  const folder = join(mkdtempSync(join(tmpdir(), "bench-old-")), "repo");
  git("worktree", "add", "--detach", "--quiet", folder, commit);
  try {
    rmSync(join(folder, "evals"), { recursive: true, force: true });
    cpSync("evals", join(folder, "evals"), { recursive: true, filter: (path) => path !== DATA });
    if (existsSync(DATA)) symlinkSync(resolve(DATA), join(folder, DATA));
    // The older version can have had another package manager.
    const [, install] = Object.entries(INSTALL).find(([lockfile]) => existsSync(join(folder, lockfile))) ?? [];
    if (install) execFileSync(install[0], install.slice(1), { cwd: folder, stdio: ["ignore", 2, 2] });
    return run(command, folder, `${ref} (${commit})`);
  } finally {
    git("worktree", "remove", "--force", folder);
  }
}

const command = process.argv.slice(2);
if (command[0] === "--check") {
  const paths = kept();
  if (!paths.length) stop(`${KEPT}\n  Keep the result of a benchmark here: pnpm bench --save.`);
  for (const path of paths) checked(path);
  say(`${paths.length} benchmark results are complete.`);
} else if (command[0] === "--compare") compare(checked(command[1]), checked(command[2]));
else {
  const take = (flag, values) => {
    const at = command.indexOf(flag);
    return at === -1 ? undefined : command.splice(at, values + 1);
  };
  const against = take("--against", 1)?.[1];
  const save = take("--save", 0);
  if (!command.length) stop("Say how to run the benchmark: node scripts/bench.mjs tsx evals/headline.ts");
  const old = against && runOld(command, against);
  const changed = git("status", "--porcelain", "--", ".", `:!${KEPT}`) ? ", with changes" : "";
  const now = run(command, resolve("."), `${read("package.json").version ?? "0.0.0"} (${git("rev-parse", "--short", "HEAD")}${changed})`);
  summary(now);
  if (old) compare(old, now);
  else for (const path of kept()) if (read(path).benchmark === now.benchmark) compare(checked(path), now);
  if (save) {
    const path = join(KEPT, `${now.benchmark}.${now.subject.name}.json`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(now, null, 1).replace(/\n {3,}/g, " ").replace(/\n {2}(?=[}\]])/g, " ") + "\n");
    say(`\nKept in ${path}`);
  }
}
