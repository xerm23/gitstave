// A controllable stand-in for changes.js, clean by default.
import { sleep } from "./host.mjs";

const ctl = () => globalThis.__gcBackend;
const hash = (n) => n.toString(16).padStart(40, "0");

export async function readChanges() {
  const c = ctl();
  c.changesCalls++;
  await sleep(c.changesDelay ?? 0);
  if (c.changesGate) await c.changesGate();
  return {
    head: hash(c.total - 1), branch: "main", detached: false, unborn: Boolean(c.unborn),
    upstream: c.upstream ?? null, ahead: c.ahead ?? 0, behind: c.behind ?? 0,
    groups: { unstaged: [], staged: [], conflicts: [], ...c.changeGroups },
    canCommit: true, review: c.review ?? null, operation: c.operation ?? null,
  };
}

// No rows: the controller's normalizeChangeDiff parses the stub's text, so a
// test shapes the diff pane by setting backend.diffText, plus any other fields
// of the read in backend.diffExtra (a note, a kind).
export function changeDiff() { ctl().diffCalls = (ctl().diffCalls ?? 0) + 1; return Promise.resolve({ text: ctl().diffText ?? "", ...(ctl().diffExtra ?? {}) }); }
export function writeChanges() { return Promise.resolve({ ok: true }); }

// The row menu's commit actions, recorded for the UI-layer tests with the
// plan the controller captured at menu time.
export function writeCommitAction(repo, action, plan, isCurrent, openRebase) {
  const c = ctl();
  (c.actionWrites ??= []).push({ action, plan: { ...plan } });
  if (action === "rebase" && !c.actionResult && isCurrent()) {
    openRebase();
    return Promise.resolve({ ok: true, message: "Interactive rebase requested in a new terminal tab." });
  }
  return Promise.resolve(c.actionResult ?? { ok: true, action, code: "ok", message: "", changes: null });
}

// The discard confirmation's working-copy capture: a test answers through
// backend.worktreeState, or every path reads as unchanged.
export function worktreeState(_repo, paths) {
  const c = ctl();
  c.worktreeCalls ??= [];
  c.worktreeCalls.push([...paths]);
  const state = {};
  for (const path of paths) state[path] = (c.worktreeState ?? {})[path] ?? "digest-of-" + path;
  return Promise.resolve(state);
}

export function headCommitMessage() { return Promise.resolve(null); }

export function writeDiffLines(_repo, _reviewed, entry, action, patch, picked) {
  const c = ctl();
  c.lineWrites ??= [];
  c.lineWrites.push({ key: entry?.key ?? null, action, patch, picked: [...picked] });
  return Promise.resolve({ ok: true, action, code: "ok", message: "", changes: null });
}
