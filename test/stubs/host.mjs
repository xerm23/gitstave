// The slice of Herdr's API the history fixtures need: exec, backed by a real
// git child process in the requested folder.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

export function exec(command, args = [], options = {}) {
  // A test may count real processes by setting this list.
  globalThis.__gcExecLog?.push([command, ...args]);
  // A test may record whole invocations, options included, by setting this
  // one; the process-count list above holds only argv.
  globalThis.__gcExecCalls?.push({ command, args, options: { ...options } });
  // A test may lower the cap so a command the host would time out after ten
  // minutes is cut off in seconds instead, and the rejection is real. Reads,
  // which set no timeout, keep theirs: a loaded machine must not cut them.
  const timeout = Math.min(options.timeout ?? 60_000, options.timeout ? globalThis.__gcExecTimeoutCap ?? Infinity : Infinity);
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd: options.cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

// changes.js resolves its granted patch directory from the app home; these
// fixtures point it at the harness directory before changes.js loads.
export function appHome() { return globalThis.__gcAppHome ?? ""; }

// The host's window facts, as the ignore write needs them for its copier.
// A test may override the platform through __gcPlatform.
export function window() {
  const platform = globalThis.__gcPlatform ?? (process.platform === "win32" ? "windows" : "macos");
  return { platform, visible: true };
}

// watch.js links watchFolder from the host; the watch fixtures drive
// WatchManager.dispatch directly and never start a real folder watch.
export function watchFolder() {
  throw new Error("watchFolder is not stubbed for fixtures");
}

// Like the host: the text of a file, null when the file or its folder is missing.
// Any other failure rejects.
export async function readTextFile(path) {
  const failing = globalThis.__gcReadFail?.(path);
  if (failing) throw new Error(failing);
  // A file Git keeps elsewhere (a reftable ref) reads as missing.
  if (globalThis.__gcReadMissing?.(path)) return null;
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}
