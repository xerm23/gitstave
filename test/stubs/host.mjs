// The slice of Herdr's API the history fixtures need: exec, backed by a real
// git child process in the requested folder.
import { execFile } from "node:child_process";

export function exec(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd: options.cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: options.timeout ?? 60_000,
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
