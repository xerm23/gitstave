// A controllable stand-in for history.js, so the UI-layer tests can decide when
// a page resolves, when it fails, and whether it is empty. Shapes mirror the
// real module's contract (see the header of history.js).
import { sleep } from "./host.mjs";

const ctl = () => globalThis.__gcBackend;

const hash = (n) => n.toString(16).padStart(40, "0");

function commitsBetween(start, end) {
  const commits = [];
  for (let i = start; i < end; i++) {
    commits.push({
      hash: hash(i), short: hash(i).slice(0, 8), subject: `commit ${i}`,
      author: "Fixture", email: "fixture@example.com", time: 1_700_000_000 + i,
      parents: i > 0 ? [hash(i - 1)] : [], refs: [],
    });
  }
  return commits;
}

const rowsFor = (commits) => commits.map(() => ({ lane: 0, segments: [] }));

export async function resolveRepo(root) {
  const c = ctl();
  await sleep(c?.resolveDelay ?? 0);
  return {
    root, gitDir: `${root}/.git`, commonDir: `${root}/.git`, name: "fixture",
    branch: "main", head: hash(c.total - 1), bare: false,
  };
}

export function listWorktrees(root) {
  const c = ctl();
  return Promise.resolve([{
    path: root, branch: "main", head: hash(c.total - 1), name: "fixture",
    current: true, locked: null, prunable: null, bare: false, detached: false,
  }]);
}

export async function historySnapshot(repo, scope) {
  const c = ctl();
  c.snapshotCalls++;
  await sleep(c.snapshotDelay ?? 0);
  const commits = commitsBetween(0, Math.min(c.pageSize, c.total));
  return {
    scope, root: repo.root, commonDir: repo.commonDir,
    head: hash(c.total - 1), branch: "main", refs: [], tips: [hash(c.total - 1)],
    // The reference signature is what the controller uses to decide whether a
    // refresh is the same fixed view.
    signature: ["v1", scope, "main", hash(c.total - 1), `r${c.signatureVersion}`].join("\0"),
    pageSize: c.pageSize, empty: false,
    commits, rows: rowsFor(commits), width: 1,
    nextLanes: { width: 1, lanes: [] }, nextOffset: commits.length,
    hasMore: c.total > commits.length,
  };
}

export async function historyPage(repo, snapshot, offset, priorLanes) {
  const c = ctl();
  c.pageCalls.push({
    offset, signature: snapshot.signature,
    // The row builder must never be the caller; this records the context.
    layout: Boolean(globalThis.__bench?.layout),
    at: Date.now(),
  });
  await sleep(c.pageDelay ?? 0);
  if (c.pageFailures > 0) {
    c.pageFailures--;
    throw new Error("simulated git log failure");
  }
  if (c.emptyPage) {
    return { commits: [], rows: [], width: 1, nextLanes: priorLanes ?? { width: 1 }, nextOffset: offset, hasMore: true };
  }
  const end = Math.min(offset + c.pageSize, c.total);
  const commits = commitsBetween(offset, end);
  return {
    commits, rows: rowsFor(commits), width: 1,
    nextLanes: priorLanes ?? { width: 1, lanes: [] }, nextOffset: end,
    hasMore: end < c.total,
  };
}

export async function commitDetails(repo, sha, parent) {
  return {
    sha, short: sha.slice(0, 8), subject: "fixture commit", parents: [],
    author: "Fixture", email: "fixture@example.com", time: 1_700_000_000,
    files: [], stats: { files: 0, add: 0, del: 0 }, parent: parent ?? null,
  };
}

export async function commitDiff() {
  return { path: "", rows: [], text: "", add: 0, del: 0 };
}
