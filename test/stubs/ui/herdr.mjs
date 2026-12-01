// The slice of Herdr's runtime the Gitstave's UI imports, for the UI-layer
// tests. The Git reads themselves are replaced per test (see fake-history.mjs
// and fake-changes.mjs); this module only supplies the app host shape.
const bench = () => globalThis.__bench;

export function checking() { return false; }

export function props() {
  const b = bench();
  return { folder: b?.repo ?? null, ...(b?.props ?? {}) };
}

export function settings() {
  return { zoom: 1.1, font_family: "Consolas", ...(bench()?.settings ?? {}) };
}

const THEME_NAMES = [
  "foreground", "muted", "dim", "background", "raised", "border", "accent", "accent_foreground",
  "selected", "hover", "solid", "solid_foreground", "popover", "input", "blocked",
  "ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6", "ansi9", "ansi10",
  "ansi11", "ansi12", "ansi13", "ansi14",
];

// The stub app runs dark by default; a test that needs a light Herdr puts
// lighter colors on `bench.theme` (ui/theme.js reads the background).
export function theme() {
  const t = {};
  for (const name of THEME_NAMES) t[name] = "#131619";
  Object.assign(t, { foreground: "#e6e7e9", muted: "#8b8f95", dim: "#8b8f95", accent: "#8ab4f8" });
  return { ...t, ...bench()?.theme };
}

export function spaces() {
  return [{ id: "space", name: "test", folder: bench()?.repo ?? "", machine: null, active: true, tabs: [], ...bench()?.space }];
}
export function panes() { return bench()?.panes ?? []; }
export function focused() { return bench()?.focus ?? { pane: null, cwd: bench()?.repo ?? "", terminal: null }; }
export function window() { return { active: bench()?.active ?? true, visible: bench()?.visible ?? true, platform: bench()?.platform ?? "windows" }; }
export function layout() { return null; }
export function machines() { return bench()?.machines ?? [{ name: null, layout: "ready" }]; }
export function updates() { return { app: { version: "test" }, mods: {}, checks: true, checking: false }; }

export function pickFolder() { return Promise.resolve(bench().pickedFolder ?? null); }
export function closeOverlay() {}
export function openOverlay(spec) {
  const b = bench();
  (b.overlays ??= []).push(spec);
  return `ov-${b.overlays.length}`;
}
export function notify(spec) { const b = bench(); if (b) (b.notifications ??= []).push({ ...spec }); }
export function run(command, args) {
  const b = bench();
  if (b) (b.runs ??= []).push([command, args]);
  return b?.run?.(command, args) ?? null;
}
export function commands() {
  return bench()?.commands ?? [{ name: "terminal.open", args: ["argv", "folder", "place"].map((name) => ({ name })) }];
}
export function terminals() { return bench()?.terminals ?? []; }
export function hc(args) {
  return Promise.resolve().then(() => bench()?.hc?.(args) ?? { code: 0, stdout: "", stderr: "" });
}
export function home() { return ""; }
export function appHome() { return globalThis.__gcAppHome ?? ""; }
export function readTextFile(path) {
  if (path === "/mods/gitstave/mod.json") return Promise.resolve(bench()?.modManifest ?? null);
  // Anything else reads the real disk, as the host does: null when missing.
  return import("node:fs/promises").then((fs) => fs.readFile(path, "utf8")).catch((error) => {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  });
}
export function writeTextFile() { return Promise.resolve(null); }
export function knownAgents() { return Promise.resolve().then(() => bench()?.knownAgents?.() ?? []); }
export function setShared(key, value) { const b = bench(); if (b) (b.shared ??= {})[key] = value; }
export function shared(key) { return bench()?.shared?.[key]; }

export function exec(command, args, options) {
  const run = bench()?.exec;
  if (run) return run(command, args, options);
  return Promise.reject(new Error("Unexpected exec() in UI-layer test"));
}

// Count pending commands and watch events as holds so `Host.settle()` does
// not wait on them forever.
export function nextCommand() {
  const b = bench();
  if (b?.watchFails) return Promise.reject(new Error("watch failed"));
  if (b?.holds) b.holds.count++;
  return new Promise(() => {});
}

export function watchFolder(dir) {
  const b = bench();
  if (b?.watchFails) return Promise.reject(new Error("watch failed"));
  if (b?.holds) b.holds.count++;
  let released = false;
  const release = () => { if (!released) { released = true; if (b?.holds) b.holds.count--; } };
  let finish;
  const promise = new Promise((resolve) => { finish = resolve; });
  promise.cancel = () => finish([]);
  b?.watches?.push({ dir, emit: finish });
  promise.then(release, release);
  return promise;
}
