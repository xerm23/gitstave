// Gitstave benchmarks. See bench/README.md.
//
//   node --import ./bench/hooks.mjs bench/run.mjs [runtime] [git] [controller]
//     --quick            fewer repetitions, no large fixtures
//     --json <file>      also save the results
//     --compare <file>   show the change against saved results
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ms, table } from "./measure.mjs";
import { BUDGET, herdrVersion } from "./runtime.bench.mjs";

const argv = process.argv.slice(2);
const option = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv.splice(i, 2)[1]; };
const jsonFile = option("--json"), compareFile = option("--compare");
const quick = argv.includes("--quick");
const names = argv.filter((a) => !a.startsWith("--"));
const suites = names.length ? names : ["runtime", "git", "controller"];
const base = compareFile ? JSON.parse(readFileSync(compareFile, "utf8")) : null;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const out = (args) => { try { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return null; } };
const report = { env: { date: new Date().toISOString(), cpu: cpus()[0]?.model.trim(), node: process.version, git: out(["--version"]),
  herdr: herdrVersion(), commit: out(["rev-parse", "--short", "HEAD"]), dirty: Boolean(out(["status", "--porcelain", "--", "*.js", ":!bench", ":!test"])), quick }, suites: {} };
console.log(Object.entries(report.env).map(([k, v]) => `${k}: ${v}`).join("  |  "), "\n");

const delta = (suite) => (row) => {
  const before = base?.suites?.[suite]?.find((r) => r.name === row.name);
  if (before?.interrupted && row.median !== undefined) return "fixed";
  if (!before?.median || !row.median) return "";
  const pct = (row.median / before.median - 1) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(0)}%`;
};
const COLUMNS = {
  git: [["read", (r) => r.name], ["median ms", (r) => ms(r.median)], ["p95", (r) => ms(r.p95)], ["git procs", (r) => r.procs], ["rounds", (r) => r.rounds]],
  controller: [["scenario", (r) => r.name], ["median ms", (r) => ms(r.median)], ["p95", (r) => ms(r.p95)], ["git idle at", (r) => ms(r.settled)],
    ["git procs", (r) => r.procs], ["redraws", (r) => r.notifies], ["", (r) => r.extra]],
  runtime: [["case (QuickJS)", (r) => r.name], ["runs in", (r) => r.where === "info" ? "" : r.where],
    ["median ms", (r) => r.interrupted ? (r.setup ? "setup too big" : "INTERRUPTED") : r.extra ?? ms(r.median)],
    ["max", (r) => r.extra || r.interrupted ? "" : ms(r.p95)],
    ["of budget", (r) => r.extra || r.interrupted ? "" : `${(r.median / BUDGET[r.where] * 100).toFixed(1)}%`],
    ["in a real render", (r) => r.survives === undefined ? "" : r.survives ? "ok" : "INTERRUPTED"]],
};
for (const suite of suites) {
  if (!COLUMNS[suite]) { console.error(`unknown suite: ${suite}`); process.exit(2); }
  console.log(`== ${suite} ==`);
  const results = await (await import(`./${suite}.bench.mjs`)).run({ quick });
  report.suites[suite] = results;
  table(results, base ? [...COLUMNS[suite], ["vs base", delta(suite)]] : COLUMNS[suite]);
  // After every suite, so a later failure does not lose the earlier ones.
  if (jsonFile) {
    mkdirSync(dirname(jsonFile), { recursive: true });
    writeFileSync(jsonFile, JSON.stringify(report, null, 1));
  }
}
if (jsonFile) console.log(`saved ${jsonFile}`);
process.exit(0); // the stub host's timers would keep the process alive
