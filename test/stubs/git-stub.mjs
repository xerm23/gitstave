// The stub git.js that changes.test.mjs, changes-token.test.mjs,
// actions.test.mjs and stashes.test.mjs write beside their copy of the module
// under test. Its flags and gitError are re-exported from the real git.js
// (its `herdr` import resolves through hooks.mjs), so they can never drift
// from what the mod runs. Only `git` and `run` are the harness's own: they
// call Node's execFile directly and never reject on a nonzero exit.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Source of the stub git.js. `record` pushes every git argv to
 *  globalThis.__gitCalls; `run: false` makes `run` throw. */
export function gitStubSource(modDir, { record = false, run = true } = {}) {
  const real = pathToFileURL(join(modDir, "git.js")).href;
  return `
import { execFile } from "node:child_process";
export { READ, WRITE, HOOK_TIMEOUT_MS, DIFF_CONFIG, DIFF_SAFE, gitError } from ${JSON.stringify(real)};
export function git(cwd, args) {
  ${record ? "globalThis.__gitCalls.push(args);" : ""}
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && (error.code === "ENOENT" || error.code === "EACCES")) return reject(error);
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
  });
}
${run ? `export function run(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { ...options, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
  });
}` : `export function run() { throw new Error("unused"); }`}
`;
}
