// Commit-level extras for the History row menu and drawer: the web URL of a
// commit on its remote host, the patch Git writes into a folder
// chosen by the user, and the worktree created at a commit. No Herdr UI
// imports; node fixtures drive it through git.js, the way changes.js is.
//
// ---- Contract -------------------------------------------------------------
//
//   remoteCommitUrl(repo, sha) -> Promise<{remote, host, url} | {remote, url: null} | null>
//     The repository's remotes, preferring "origin", then the first one git
//     lists. null: no remote is configured. { url: null }: a remote exists
//     but is not on GitHub or GitLab (https, ssh and scp-style URLs are all
//     parsed), so there is no web page to open. url is
//     the commit permalink for that host, including GitLab subgroups.
//
//   saveCommitPatch(repo, sha, folder) -> Promise<{ok, code, message, path?}>
//     Git writes a patch into the selected folder and returns its filename.
//     A merge commit has no single-commit patch: code "empty".
//
//   createWorktreeAt(repo, sha, folder, isCurrent?) -> Promise<{ok, code, message}>
//     `git worktree add --detach <folder> <sha>`, serialized on the shared
//     Git-directory queue (the same one stash writes take) because it writes
//     the common directory's worktree list. The commit is verified inside the
//     queue, and a missing one refuses as "stale". `folder` must be an
//     absolute path outside the repository's own tree. The command can run a
//     post-checkout hook, so it takes the host's maximum timeout. A host
//     rejection reports "unknown" after rereading the worktree list.
//
//   All results carry human-readable messages; git's first error line, not
//   its hints.
// ---------------------------------------------------------------------------

import { READ, WRITE, HOOK_TIMEOUT_MS, git, gitError, listWorktrees } from "./git.js";
import { commonQueueKey, enqueueGit } from "./changes.js";

const firstLine = (text) => {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
};

const gitMessage = (result, fallback = "git failed") =>
  firstLine(result?.stderr) || firstLine(result?.stdout) || `${fallback} (exit ${result?.code ?? "?"})`;

// The remote spellings that carry a web host: https, ssh:// and scp-style
// git@host:path. A trailing ".git" and slashes come off; anything else is not
// a remote this can turn into a page.
function webBase(raw) {
  let match = /^https?:\/\/([^/]+)\/(.+?)(?:\.git)?\/?$/i.exec(raw);
  if (!match) match = /^ssh:\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(raw);
  if (!match) match = /^git@([^:]+):(.+?)(?:\.git)?$/i.exec(raw);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const isWeb = /(^|\.)github\.com$/.test(host) || /(^|\.)gitlab\.com$/.test(host);
  if (!isWeb || !match[2]) return null;
  return { host, base: `https://${host}/${match[2]}`, route: /(^|\.)gitlab\.com$/.test(host) ? "/-/commit/" : "/commit/" };
}

/** The commit's page on its remote host, or why there is none. */
export async function remoteCommitUrl(repo, sha) {
  const root = repo?.root;
  if (!root) throw new Error("remoteCommitUrl needs a resolved repository");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(sha ?? ""))) {
    throw new Error("A full commit id is required.");
  }
  const remotes = await git(root, [...READ, "remote"]);
  if (remotes.code !== 0) throw new Error(gitError(remotes, "git remote failed"));
  const names = remotes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!names.length) return null;
  const remote = names.includes("origin") ? "origin" : names[0];
  const url = await git(root, [...READ, "remote", "get-url", remote]);
  if (url.code !== 0) throw new Error(gitError(url, "git remote get-url failed"));
  const parsed = webBase(url.stdout.trim());
  if (!parsed) return { remote, host: null, url: null };
  return { remote, host: parsed.host, url: `${parsed.base}${parsed.route}${sha}` };
}

/** Saves one commit as a patch in the chosen folder. */
export async function saveCommitPatch(repo, sha, folder) {
  const root = repo?.root;
  if (!root) throw new Error("saveCommitPatch needs a resolved repository");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(sha ?? ""))) {
    return { ok: false, code: "invalid", message: "A full commit id is required.", path: null };
  }
  if (typeof folder !== "string" || !/^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(folder)) {
    return { ok: false, code: "invalid", message: "Choose an absolute destination folder for the patch.", path: null };
  }
  // A merge has no single-commit patch: git silently skips one and writes a
  // patch for whatever else the range reaches, which is not what was asked.
  const parents = await git(root, [...READ, "show", "-s", "--format=%P", sha, "--"]);
  if (parents.code !== 0) return { ok: false, code: "git-error", message: gitMessage(parents), path: null };
  if (parents.stdout.trim().split(/\s+/).filter(Boolean).length > 1) {
    return { ok: false, code: "empty", message: "A merge commit has no single-commit patch. Compare it with its first parent instead.", path: null };
  }
  const result = await git(root, [...READ, "format-patch", "-1", "--no-cover-letter", "--filename-max-length=100",
    `--suffix=-${sha}.patch`, "--output-directory", folder, sha, "--"]);
  if (result.code !== 0) {
    return { ok: false, code: "git-error", message: gitMessage(result, "git format-patch failed"), path: null };
  }
  // git prints the path of every patch it wrote; nothing printed means the
  // commit could not be described as one.
  const path = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? null;
  if (!path) {
    return { ok: false, code: "empty", message: "The commit has no patch to save.", path: null };
  }
  return { ok: true, code: "ok", message: `Patch saved to ${path}.`, path };
}

/** Creates a detached worktree checking out `sha`, on the shared queue. */
export async function createWorktreeAt(repo, sha, folder, isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("createWorktreeAt needs a resolved repository");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(sha ?? ""))) {
    return { ok: false, code: "invalid", message: "A full commit id is required." };
  }
  const target = String(folder ?? "").replace(/[\\/]+$/, "");
  const forward = target.replace(/\\/g, "/");
  const repoRoot = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!/^(?:[a-zA-Z]:\/|\/|\\\\)/.test(forward)) {
    return { ok: false, code: "invalid", message: "Enter an absolute folder path for the new worktree." };
  }
  if (forward.toLowerCase() === repoRoot.toLowerCase()) {
    return { ok: false, code: "invalid", message: "The new worktree needs its own folder." };
  }
  if (forward.toLowerCase().startsWith(`${repoRoot.toLowerCase()}/`)) {
    return { ok: false, code: "invalid", message: "Choose a folder outside this checkout." };
  }
  const current = () => {
    try { return isCurrent === undefined || isCurrent === null ? true : isCurrent() !== false; }
    catch { return false; }
  };
  return enqueueGit(commonQueueKey(repo), async () => {
    if (!current()) {
      return { ok: false, code: "cancelled", message: "The worktree is no longer the selected one." };
    }
    // The commit must still exist exactly where the dialog saw it.
    const targetCheck = await git(root, [...READ, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    if (targetCheck.code !== 0 || targetCheck.stdout.trim() !== sha) {
      return { ok: false, code: "stale", message: `Commit ${sha.slice(0, 8)} is no longer available. Open the row again.` };
    }
    if (!current()) {
      return { ok: false, code: "cancelled", message: "The worktree is no longer the selected one." };
    }
    // worktree add checks out files and may run a post-checkout hook, so it
    // takes the host's maximum timeout instead of the 30 s default.
    let result;
    try {
      result = await git(root, [...WRITE, "worktree", "add", "--detach", target, sha], { timeout: HOOK_TIMEOUT_MS });
    } catch {
      const worktrees = await listWorktrees(root).catch(() => null);
      return { ok: false, code: "unknown", worktrees,
        message: "Worktree creation result is unknown. Git may still be running. Check the worktree list before trying again." };
    }
    if (result.code === 0) return { ok: true, code: "ok", message: `Created a detached worktree at ${target}.` };
    return { ok: false, code: "git-error", message: gitMessage(result, "git worktree add failed") };
  });
}
