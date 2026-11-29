// A stand-in for changes.js in the UI-layer tests: an empty, clean worktree, so
// the history pagination path is the only thing under test.
import { sleep } from "./host.mjs";

const ctl = () => globalThis.__gcBackend;
const hash = (n) => n.toString(16).padStart(40, "0");

export async function readChanges() {
  const c = ctl();
  c.changesCalls++;
  await sleep(c.changesDelay ?? 0);
  return {
    head: hash(c.total - 1), branch: "main", detached: false, unborn: false,
    groups: { unstaged: [], staged: [], conflicts: [] },
    canCommit: true, review: null, operation: null,
  };
}

export function changeDiff() { return Promise.resolve({ rows: [], text: "" }); }
export function writeChanges() { return Promise.resolve({ ok: true }); }
