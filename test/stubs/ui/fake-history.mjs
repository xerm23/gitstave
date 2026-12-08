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
  return c?.resolveResult ?? {
    root, gitDir: `${root}/.git`, commonDir: `${root}/.git`, name: "fixture",
    branch: "main", head: hash(c.total - 1), bare: false,
  };
}

function worktreeList(root) {
  const c = ctl();
  return [{
    path: root, branch: "main", head: hash(c.total - 1), name: c.worktreeName ?? "fixture",
    current: true, locked: null, prunable: null, bare: false, detached: false,
  }];
}

export function listWorktrees(root) {
  const c = ctl();
  return Promise.resolve(c.worktreesGate?.()).then(() => worktreeList(root));
}

export async function historySnapshot(repo, scope, options = {}) {
  const c = ctl();
  c.snapshotCalls++;
  await sleep(c.snapshotDelay ?? 0);
  if (c.snapshotGate) await c.snapshotGate();
  const worktrees = worktreeList(repo.root);
  const signature = ["v2", scope, "main", hash(c.total - 1), `r${c.signatureVersion}`].join("\0");
  (c.snapshotOptions ??= []).push({ known: options?.known ?? null, count: options?.count ?? null });
  // Same as the real module: a matching signature answers without a page.
  if (typeof options?.known === "string" && options.known === signature) {
    return { unchanged: true, head: hash(c.total - 1), branch: "main", signature, worktrees };
  }
  const count = Math.floor(Number(options?.count));
  const first = count > c.pageSize ? Math.min(2000, count) : c.pageSize;
  const commits = commitsBetween(0, Math.min(first, c.total));
  return {
    scope, root: repo.root, commonDir: repo.commonDir,
    head: hash(c.total - 1), branch: "main", refs: [], tips: [hash(c.total - 1)], worktrees,
    // The reference signature is what the controller uses to decide whether a
    // refresh is the same fixed view.
    signature,
    pageSize: c.pageSize, empty: false,
    commits, rows: rowsFor(commits), width: 1,
    nextLanes: { width: 1, lanes: [] }, nextOffset: commits.length,
    hasMore: c.total > commits.length,
    // Same as the real module: a longer first read names its first page.
    ...(commits.length > c.pageSize ? {
      firstPage: { count: c.pageSize, width: 1, nextLanes: { width: 1, lanes: [] }, nextOffset: c.pageSize, hasMore: true },
    } : {}),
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
  const c = ctl();
  (c.detailsCalls ??= []).push({ sha, parent: parent ?? null });
  await sleep(c.detailsDelay ?? 0);
  if (c.detailsFailures > 0) {
    c.detailsFailures--;
    throw new Error("simulated details failure");
  }
  return c.detailsResult ?? {
    sha, short: sha.slice(0, 8), subject: "fixture commit", parents: [],
    author: "Fixture", email: "fixture@example.com", time: 1_700_000_000,
    files: [], stats: { files: 0, add: 0, del: 0 }, parent: parent ?? null,
  };
}

export async function commitDiff(repo, sha, parent, file, options = {}) {
  const c = ctl();
  (c.diffCalls ??= []).push({
    sha, parent: parent ?? null, parents: options?.parents ?? null,
    ignoreWhitespace: Boolean(options?.ignoreWhitespace), context: options?.context ?? null,
  });
  await sleep(c.diffDelay ?? 0);
  return c.diffResult ?? { path: file?.path ?? "", rows: [], text: "", add: 0, del: 0 };
}

// The comparison pair's reads: recorded and controllable like the pages. The
// default file list is tagged with the pair it belongs to, so a test can see
// which request's result actually landed.
export async function compareDetails(repo, from, to) {
  const c = ctl();
  (c.compareCalls ??= []).push({ from, to });
  await sleep(c.compareDelay ?? 0);
  if (c.compareFailures > 0) {
    c.compareFailures--;
    throw new Error("simulated compare failure");
  }
  return c.compareResult ?? {
    from, to,
    files: [{ path: `between-${from.slice(-4)}-${to.slice(-4)}.txt`, status: "M", add: 1, del: 0 }],
    stats: { files: 1, add: 1, del: 0 },
    totalFiles: 1, filesOffset: 0, filesLimit: 1, filesTruncated: false, nextFilesOffset: null,
  };
}

export async function compareDiff(repo, from, to, file, options = {}) {
  const c = ctl();
  (c.compareDiffCalls ??= []).push({
    from, to, path: file?.path ?? String(file ?? ""),
    ignoreWhitespace: Boolean(options?.ignoreWhitespace), context: options?.context ?? null,
  });
  await sleep(c.compareDiffDelay ?? 0);
  return c.compareDiffResult ?? { path: file?.path ?? "", rows: [], text: "", add: 0, del: 0 };
}

export async function commitAncestor(repo, base, tip) {
  const c = ctl();
  (c.ancestorCalls ??= []).push({ base, tip });
  await sleep(c.ancestorDelay ?? 0);
  return c.ancestorResult ?? true;
}

// The row menu's rebase read: backend.rebaseTargetResult answers it
// ("ancestor" unless set; "onto" or null for the other cases).
export async function rebaseTarget(repo, base, tip) {
  const c = ctl();
  (c.ancestorCalls ??= []).push({ base, tip });
  await sleep(c.ancestorDelay ?? 0);
  return c.rebaseTargetResult === undefined ? "ancestor" : c.rebaseTargetResult;
}

export async function rebaseRange(repo, base, tip) {
  const c = ctl();
  (c.rebaseCalls ??= []).push({ base, tip });
  await sleep(c.rebaseDelay ?? 0);
  if (c.rebaseFailures > 0) {
    c.rebaseFailures--;
    throw new Error("simulated rebase read failure");
  }
  return c.rebaseReplay ?? [];
}

export async function commitAvailable(_root, sha) { return !(ctl().unavailable ?? []).includes(sha); }
// The one-file log behind the History... menu command: a test answers through
// backend.fileHistoryCommits.
export async function fileHistory(_repo, path) {
  const c = ctl();
  c.fileHistoryCalls ??= [];
  c.fileHistoryCalls.push(path);
  return { path, commits: c.fileHistoryCommits ?? [] };
}
