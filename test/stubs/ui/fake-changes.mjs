// A controllable stand-in for changes.js, clean by default.
import { sleep } from "./host.mjs";

const ctl = () => globalThis.__gcBackend;
const hash = (n) => n.toString(16).padStart(40, "0");

export async function readChanges() {
  const c = ctl();
  c.changesCalls++;
  await sleep(c.changesDelay ?? 0);
  return {
    head: hash(c.total - 1), branch: "main", detached: false, unborn: false,
    upstream: c.upstream ?? null, ahead: c.ahead ?? 0, behind: c.behind ?? 0,
    groups: { unstaged: [], staged: [], conflicts: [], ...c.changeGroups },
    canCommit: true, review: null, operation: null,
  };
}

// No rows: the controller's normalizeChangeDiff parses the stub's text, so a
// test shapes the diff pane by setting backend.diffText.
export function changeDiff() { return Promise.resolve({ text: ctl().diffText ?? "" }); }
export function writeChanges() { return Promise.resolve({ ok: true }); }

export function writeDiffLines(_repo, _reviewed, entry, action, patch, picked) {
  const c = ctl();
  c.lineWrites ??= [];
  c.lineWrites.push({ key: entry?.key ?? null, action, patch, picked: [...picked] });
  return Promise.resolve({ ok: true, action, code: "ok", message: "", changes: null });
}
