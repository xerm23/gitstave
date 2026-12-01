// Git process layer for the gitstave mod. No Herdr state and no Node APIs:
// every command is an argv array handed to Herdr's exec, never a shell line.
// history.js owns the read shapes; changes.js owns writes but calls `git` here.

import { exec } from "herdr";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor
// cookie), so a folder watch never wakes for the panel's own reads.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

// The host's exec timeout maximum (10 minutes), shared by every Git command
// that can run the person's hooks: commit and the commit actions (changes.js),
// and push through its pre-push hook (runRemote below). A hook may take
// minutes by design, so the default 30 s would cut a healthy command in half;
// what a rejection at this cap means is decided by the caller that owns the
// write, never reported as a plain failure.
export const HOOK_TIMEOUT_MS = 600_000;

/** Runs git in `cwd` and returns Herdr's raw ExecResult: {code, stdout, stderr}.
 *  `options` is passed through ({on} for another machine, {timeout}). */
export function git(cwd, args, options = {}) {
  return exec("git", args, { cwd, ...options });
}

/** Runs any program (tar, cp, the platform opener) with Herdr's exec, which
 *  takes an argv array and never a shell line. Used by the file actions that
 *  Git itself has no command for. */
export function run(command, args, options = {}) {
  return exec(command, args, options).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
}

/** Git's own words, without its hints, for a failed result. */
export function gitError(result, fallback = "git failed") {
  const lines = (result?.stderr || result?.stdout || "").split(/\r?\n/)
    .map((line) => line.trimEnd()).filter((line) => line && !line.startsWith("hint:"));
  return lines.slice(-6).join("\n") || `${fallback} (exit ${result?.code ?? "?"})`;
}

/** Runs a remote action using the active worktree's Git configuration.
 *   Throws on failure. A command the host rejects — a timeout, most likely a
 *  slow pre-push hook — is not a failure: a push is fetched and compared
 *  first, and what cannot be shown to have landed is thrown as an Error with
 *  code "unknown", its message worded for the possibility that Git may still
 *  be running, so no caller retries it by itself. */
export async function runRemote(repo, action) {
  if (action !== "fetch" && action !== "pull" && action !== "push") {
    throw new Error("Unknown Git remote action.");
  }
  if (action === "fetch") {
    const remotes = await git(repo.root, ["remote"]);
    if (remotes.code !== 0) throw new Error(gitError(remotes));
    if (!remotes.stdout.trim()) throw new Error("No Git remote is configured.");
  }
  const args = action === "pull" ? ["pull", "--ff-only", "--no-rebase", "--no-autostash"] : [action];
  let result;
  try {
    // Push runs pre-push hooks, so the host's maximum timeout applies.
    result = await git(repo.root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    return remoteUnknown(repo, action);
  }
  if (result.code !== 0) throw new Error(gitError(result, `git ${action} failed`));
}

// A remote action the host rejected: the command may have completed behind
// the rejection and Git may still be running, so the repository decides what
// is reported. A push is fetched and compared against its upstream — landed
// is landed — and everything else, including a fetch or pull that was cut
// off and a comparison that could not be made, is thrown as "unknown".
async function remoteUnknown(repo, action) {
  if (action === "push") {
    try {
      const fetch = await git(repo.root, ["fetch"]);
      if (fetch.code === 0) {
        const compare = await git(repo.root, ["rev-parse", "HEAD", "@{upstream}"]);
        const ids = compare.stdout.trim().split(/\r?\n/);
        if (compare.code === 0 && ids.length === 2 && ids[0] === ids[1]) return;
      }
    } catch { /* the comparison could not be made */ }
  }
  const unknown = new Error(`Git may still be running; the ${action} result is unknown.`);
  unknown.code = "unknown";
  throw unknown;
}

const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);

/** Git paths as the mod compares and displays them: forward slashes, no trailing slash. */
export const asPath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");

export const samePath = (a, b) => {
  const plain = (p) => asPath(p).replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
  const x = plain(a), y = plain(b);
  return x === y || (/^(?:[a-z]:|\/\/)/i.test(x) && x.toLowerCase() === y.toLowerCase());
};

/** Resolves the checkout containing `cwd`, or null when it isn't a repository.
 *  {root, gitDir, commonDir, branch, head, bare}
 *  root/gitDir/commonDir are absolute with forward slashes. branch is null
 *  when detached; head is null in an unborn repository. For a bare repository
 *  root is its Git directory (there is no work tree). One rev-parse answers a
 *  normal checkout; bare, unborn and failing cases run the stepwise sequence. */
export async function resolveRepo(cwd) {
  if (!cwd) return null;
  return (await resolveInOne(cwd)) ?? resolveStepwise(cwd);
}

// Everything in one rev-parse: bare flag, root, git dir, common dir, HEAD's
// id and its full name ("HEAD" when detached). Six lines or nothing. A bare
// repository (no work tree), an unborn HEAD, a folder inside .git, a failed
// safe.directory check and anything else unexpected fail or print a different
// shape, and the caller then runs the stepwise sequence, which says why. The
// branch is the plain short name even when a tag has the same one.
async function resolveInOne(cwd) {
  const result = await git(cwd, ["rev-parse", "--path-format=absolute", "--is-bare-repository",
    "--show-toplevel", "--git-dir", "--git-common-dir", "HEAD", "--symbolic-full-name", "HEAD"]).catch(() => null);
  if (!result || result.code !== 0) return null;
  const lines = result.stdout.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 6 || lines[0] !== "false" || lines.slice(1, 4).some((line) => !line)) return null;
  const [, root, gitDir, commonDir, head, full] = lines;
  if (!objectId(head)) return null;
  let branch = null;
  if (full.startsWith("refs/heads/")) branch = full.slice(11) || null;
  else if (full !== "HEAD") return null;
  return { root: asPath(root), gitDir: asPath(gitDir), commonDir: asPath(commonDir), branch, head, bare: false };
}

// The stepwise sequence: bare flag, directories, then HEAD and the branch.
async function resolveStepwise(cwd) {
  const bare = await git(cwd, ["rev-parse", "--is-bare-repository"]).catch(() => null);
  if (!bare || bare.code !== 0) return null;
  const isBare = bare.stdout.trim() === "true";
  const args = ["rev-parse", "--path-format=absolute"];
  if (!isBare) args.push("--show-toplevel");
  args.push("--git-dir", "--git-common-dir");
  const dirs = await git(cwd, args);
  if (dirs.code !== 0) return null;
  const lines = dirs.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length < (isBare ? 2 : 3)) return null;
  const root = lines[0];
  const gitDir = isBare ? lines[0] : lines[1];
  const commonDir = isBare ? lines[1] : lines[2];
  const [sym, head] = await Promise.all([
    git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]),
    git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]),
  ]);
  const branch = sym.code === 0 ? sym.stdout.trim() || null : null;
  const value = head.code === 0 ? head.stdout.trim() : "";
  return {
    root: asPath(root), gitDir: asPath(gitDir), commonDir: asPath(commonDir),
    branch, head: objectId(value) ? value : null, bare: isBare,
  };
}

/** The repository's worktrees, in Git's order (the main checkout first).
 *  Each: {path, head, short, branch, detached, bare, main, current,
 *         locked, prunable}. locked/prunable are null or a reason string
 *  ("" when git records a lock without one). `current` is the checkout
 *  containing `root`, and `main` is Git's first entry. */
export async function listWorktrees(root) {
  const result = await git(root, [...READ, "worktree", "list", "--porcelain", "-z"]);
  if (result.code !== 0) throw new Error(gitError(result, "git worktree list failed"));
  const worktrees = [];
  let current = null;
  for (const field of result.stdout.split("\0")) {
    if (!field) {
      if (current) { worktrees.push(current); current = null; }
      continue;
    }
    const space = field.indexOf(" ");
    const key = space < 0 ? field : field.slice(0, space);
    const value = space < 0 ? "" : field.slice(space + 1);
    if (key === "worktree") {
      if (current) worktrees.push(current);
      current = { path: asPath(value), head: null, branch: null, detached: false, bare: false, locked: null, prunable: null };
    } else if (current) {
      if (key === "HEAD") current.head = objectId(value) ? value : null;
      else if (key === "branch") current.branch = value.replace(/^refs\/heads\//, "");
      else if (key === "detached") current.detached = true;
      else if (key === "bare") current.bare = true;
      else if (key === "locked") current.locked = value;
      else if (key === "prunable") current.prunable = value;
    }
  }
  if (current) worktrees.push(current);
  for (let i = 0; i < worktrees.length; i++) {
    const worktree = worktrees[i];
    worktree.main = i === 0;
    worktree.current = samePath(worktree.path, root);
    worktree.short = worktree.head ? worktree.head.slice(0, 8) : null;
  }
  return worktrees;
}
