// Runs bench/runtime/main.js in Herdr's real JavaScript runtime (QuickJS, no
// JIT) through `herdr-app check`, against a patched copy of the mod's sources:
// the host's async calls never answer, internals are exported, and virtual
// lists hand their row builders over, since a check never lays anything out. Uses a private
// HERDR_APP_HOME, so the installed app and its data are never touched.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stats } from "./measure.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const HERDR_SHIM = `export * from "herdr";
const never = () => new Promise(() => {});
export const checking = () => false, exec = never, readTextFile = never, watchFolder = never, nextCommand = never;
export const props = () => ({ folder: null });
`;
const BASE_SHIM = `export * from "gpui-base";
import { v_virtual_list as real } from "gpui-base";
export function v_virtual_list(id, count, size, key, build) {
  const px = Array.isArray(size) ? 24 : size;
  (globalThis.__lists ??= []).push(() => build({ start: 0, end: Math.min(count, Math.ceil(760 / px) + 4) })); // what layout asks for
  return real(id, count, size, key, build);
}
`;
const EXPORTS = {
  "changes.js": ["stagedFingerprint"],
  "history.js": ["parseLog", "layoutPage", "decorate"],
  "ui/app.js": ["normalizeChanges", "changesFingerprint", "normalizeChangeDiff"],
};

function buildMod() {
  const dir = mkdtempSync(join(tmpdir(), "gitstave-bench-mod-"));
  mkdirSync(join(dir, "ui")); mkdirSync(join(dir, "home"));
  const sources = [...readdirSync(ROOT).filter((f) => f.endsWith(".js") && f !== "main.js"),
    ...readdirSync(join(ROOT, "ui")).filter((f) => f.endsWith(".js")).map((f) => `ui/${f}`)];
  for (const file of sources) {
    const up = file.startsWith("ui/") ? "../" : "./";
    let text = readFileSync(join(ROOT, file), "utf8")
      .replace(/from "herdr"/g, `from "${up}shim-herdr.js"`)
      .replace(/from "gpui-base"/g, `from "${up}shim-base.js"`);
    const names = EXPORTS[file] ?? [];
    if (names.length) text += `\nexport { ${names.map((n) => `${n} as __${n}`).join(", ")} };\n`;
    writeFileSync(join(dir, file), text);
  }
  cpSync(join(ROOT, "icons"), join(dir, "icons"), { recursive: true });
  for (const f of ["mod.json", "gpui-shell.json"]) cpSync(join(ROOT, f), join(dir, f));
  writeFileSync(join(dir, "shim-herdr.js"), HERDR_SHIM);
  writeFileSync(join(dir, "shim-base.js"), BASE_SHIM);
  cpSync(join(ROOT, "bench/runtime/main.js"), join(dir, "main.js"));
  return dir;
}

// [case, sizes, where it runs in the app]. Render work must also survive one
// run inside a real render, under its much smaller script budget.
export const BUDGET = { render: 50, task: 500, info: null };
const PLAN = [
  ["1000 divs of 5 calls each", [0], "task"],
  ["hydrate at startup, changed files", [30, 600, 1500], "task"],
  ["parseStatus, changed files", [30, 600, 3000], "task"],
  ["stagedFingerprint, staged files", [10, 200, 1000, 3000, 6000, 9000], "task"],
  ["normalizeChanges, changed files", [30, 600, 2000], "task"],
  ["changesFingerprint, changed files", [30, 600, 2000], "task"],
  ["putChanges (every refresh), changed files", [30, 600, 1500], "task"],
  ["cached changes JSON, changed files", [30, 600, 1500], "info"],
  ["changeRows (every render), changed files", [30, 600, 1500, 2500], "render"],
  ["render Changes, changed files", [30, 300, 600, 1500, 2500], "render"],
  ["rows of Changes, changed files", [600], "render"],
  ["diffWidth (every render), lines", [200, 4000], "render"],
  ["parseDiffRows, lines", [200, 4000], "task"],
  ["decorate one 400-row slice, code of chars/line", [70, 200], "render"],
  ["decorate one 400-row slice, minified chars/line", [100, 200, 400, 800, 1200], "render"],
  ["render Changes, first render of a diff, lines", [200, 400, 1000, 4000], "render"],
  ["rows of a coloured diff, lines", [200, 1200], "render"],
  ["pumpDeco (1 s timer tick), lines", [1000, 4000], "task"],
  ["parseLog, page of 100", [0], "task"],
  ["parse + sort refs into the signature, refs", [100, 1000, 5000], "task"],
  ["decorate a page, refs", [100, 1000, 5000], "task"],
  ["layoutPage, open lanes", [5, 40, 300], "task"],
  ["ref signature size, refs", [100, 1000, 5000], "info"],
  ["putHistory first page, refs", [100, 1000, 5000], "task"],
  ["append a page, commits loaded", [1000, 10000, 40000], "task"],
  ["render History, lanes", [3, 60], "render"],
  ["rows of History, lanes", [3, 20, 60, 200], "render"],
];

export async function run({ quick }) {
  const dir = buildMod();
  const check = (name, size, mode) => {
    writeFileSync(join(dir, "case.js"), `export const CASE = ${JSON.stringify(name)}, SIZE = ${size}, MODE = "${mode}";\n`);
    const r = spawnSync("herdr-app", ["check", dir], { encoding: "utf8", env: { ...process.env, HERDR_APP_HOME: join(dir, "home") }, windowsHide: true });
    if (r.error) throw new Error(`herdr-app could not start: ${r.error.message}`);
    const out = `${r.stdout}${r.stderr}`;
    const hit = /@@BENCH(.*?)@@END/s.exec(out);
    const data = hit && JSON.parse(hit[1]);
    if (data && !data.error) return data;
    // A timed task that dies still leaves render to report it. No report at all
    // means init died building the input (or, in render mode, the render did).
    if (!data && /interrupted/.test(out)) return { interrupted: true, setup: mode === "task" };
    throw new Error(`benchmark "${name}" (${size}) failed:\n${data?.error ?? out.slice(0, 1500)}`);
  };
  const results = [];
  try {
    for (const [name, sizes, where] of PLAN) {
      for (const size of sizes) {
        const row = { name: size ? `${name}: ${size}` : name, where };
        const runs = [];
        for (let i = 0; i < (quick || where === "info" ? 1 : 3); i++) {
          const r = check(name, size, "task");
          runs.push(r);
          if (r.interrupted) break;
        }
        const dead = runs.find((r) => r.interrupted);
        if (dead) Object.assign(row, { interrupted: true, setup: dead.setup });
        else {
          Object.assign(row, { median: stats(runs.map((r) => r.median)).median, min: Math.min(...runs.map((r) => r.min)),
            p95: Math.max(...runs.map((r) => r.max)), n: runs.reduce((sum, r) => sum + r.n, 0), extra: runs[0].note });
          if (where === "render") row.survives = Boolean(check(name, size, "render").survived);
        }
        results.push(row);
        process.stderr.write(".");
      }
    }
    process.stderr.write("\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return results;
}

export function herdrVersion() {
  try { return execFileSync("herdr-app", ["--version"], { encoding: "utf8" }).trim(); } catch { return null; }
}
