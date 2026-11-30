// Timing, process accounting and reporting shared by the suites.
import { execFile } from "node:child_process";

export const now = () => performance.now();
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Every program Gitstave starts goes through here, so each one is counted. */
export const spawned = { count: 0, active: 0, peak: 0, rounds: 0, log: [], last: 0 };
export function resetSpawned() { Object.assign(spawned, { count: 0, peak: spawned.active, rounds: 0, log: [] }); }

export function exec(command, args = [], options = {}) {
  spawned.count++;
  spawned.log.push(args.join(" ").replaceAll("\0", "\\0").slice(0, 200));
  // A round is a sequential step: it starts when nothing else is running.
  if (spawned.active++ === 0) spawned.rounds++;
  spawned.peak = Math.max(spawned.peak, spawned.active);
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd: options.cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeout ?? 60_000, windowsHide: true,
    }, (error, stdout, stderr) => {
      spawned.active--;
      spawned.last = now();
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

export function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q) => s[Math.max(0, Math.min(s.length - 1, Math.ceil(q * s.length) - 1))];
  return { median: at(0.5), p95: at(0.95), min: s[0], max: s.at(-1), n: s.length };
}

/** Times several async actions round-robin, after one untimed pass, so a busy
 *  moment on the machine lands on every row instead of skewing one. */
export async function measureTogether(cases, reps) {
  const rows = cases.map(({ name }) => ({ name, times: [] }));
  for (let i = -1; i < reps; i++) {
    for (const [k, { run }] of cases.entries()) {
      resetSpawned();
      const t = now();
      await run();
      const took = now() - t;
      if (i < 0) continue;
      Object.assign(rows[k], { procs: spawned.count, rounds: spawned.rounds, peak: spawned.peak });
      rows[k].times.push(took);
    }
  }
  return rows.map(({ times, ...row }) => ({ ...row, ...stats(times) }));
}

export async function until(check, what, timeout = 60_000) {
  const start = now();
  while (!check()) {
    if (now() - start > timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setImmediate(done));
  }
}

export const ms = (n) => n === null || n === undefined ? "" : n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : String(Math.round(n));

export function table(rows, columns) {
  const cells = rows.map((row) => columns.map(([, get]) => String(get(row) ?? "")));
  const widths = columns.map(([head], i) => Math.max(head.length, ...cells.map((c) => c[i].length)));
  const line = (c) => c.map((x, i) => (i === 0 ? x.padEnd(widths[i]) : x.padStart(widths[i]))).join("  ");
  console.log(line(columns.map(([head]) => head)));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const c of cells) console.log(line(c));
  console.log("");
}
