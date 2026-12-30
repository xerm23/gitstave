// Local changes for the Gitstave: what Git reports as staged, unstaged or
// conflicted, one file's preview, and the serialized writes behind the panel's
// Stage, Unstage and Commit actions. Every Git call is an argv array through
// ./git.js; nothing here runs a shell, and reads pass --no-optional-locks so the
// folder watch does not wake for the panel's own refreshes.
//
// Shapes
//
// Repo: { root, gitDir, commonDir?, branch?, head? }. `root` is the worktree
// folder Git runs in, `gitDir` is that worktree's own Git directory (use the
// per-worktree one in a linked worktree), and `commonDir` is shared. `branch`
// and `head` are only display hints; readChanges re-reads both.
//
// Changes (readChanges):
//   {
//     head: string | null,          // HEAD's object id, null before the first commit
//     branch: string | null,        // null on detached HEAD
//     detached: boolean,
//     unborn: boolean,              // no commit yet
//     upstream: string | null,
//     upstreamKnown: boolean,      // Git could compare HEAD with the upstream
//     ahead: number, behind: number,
//     entries: Entry[],             // every row, in Git's status order
//     groups: { unstaged: Entry[], staged: Entry[], conflicts: Entry[] },
//     stagedCount: number,          // index entries that differ from HEAD (renames count once)
//     unstagedCount: number,        // tracked changes in the working tree
//     untrackedCount: number,
//     conflictCount: number,
//     operation: { name, label, startHead, target, step, total, edit } | null,
//       // merge/rebase/cherry-pick/revert/am, or an unreadable "sequencer";
//       // identity uses the starting HEAD and target, with step for progress.
//     bisect: boolean,              // independent of operation and canCommit
//     canCommit: boolean,
//     commitBlock: string | null,   // why canCommit is false
//     review: Review,               // pass back to writeChanges
//   }
//
// Entry (one row; a file changed in both index and working tree has two):
//   {
//     key: "staged:path" | "unstaged:path" | "conflict:path",  // stable selection id
//     group: "staged" | "unstaged" | "conflict",
//     side: "staged" | "unstaged",  // same as group except conflicts use "unstaged"
//     path: string,                 // repo-relative, Git's slash form
//     origPath: string | null,      // rename/copy source, else null
//     code: "A"|"M"|"D"|"R"|"C"|"T"|"U"|"?",  // what to draw beside the name
//     status: "added"|"modified"|"deleted"|"renamed"|"copied"|"typechange"|"conflict"|"untracked",
//     indexCode: string,            // raw X from porcelain v2 (".")
//     worktreeCode: string,         // raw Y from porcelain v2 (".")
//     untracked, unmerged, intentToAdd, submodule, rename, copy: boolean,
//     conflict: string | null,      // the XY pair of an unmerged record, e.g. "UU"
//     stages: { base, ours, theirs } | null,  // unmerged stage ids
//     conflictModes: [base, stage2, stage3] | null,
//     indexMode, indexOid, worktreeMode: string | null,
//   }
//
// Review (readChanges -> writeChanges):
//   { version: 1, root, gitDir, head, staged, keys: string[], operation, bisect,
//     unstagedRenames: { [key]: string } }
//   `head` and `staged` (a plain string built from HEAD and the index side of
//   the staged and unmerged status records; it can be long, so it is kept out
//   of the persisted cache and a review restored from it is always stale) must still
//   match, and each acted-on row must still be present, or the write is refused
//   as stale so the person can look again. Pass null only when the caller has
//   no reviewed selection to protect. Working-tree content is deliberately not
//   part of the token: a changed file keeps its status code, and the watch
//   refreshes the open preview on its own; hashing every untracked file merely
//   to list status would cost more than it protects.
//
// Diff (changeDiff): one `diff --numstat --patch` process for a text file, run
// with core.bigFileThreshold=1 MiB so Git itself withholds the patch of any
// bigger side (it then reads as binary and the numstat-then-patch path runs).
// opts.ignoreWhitespace passes -w and opts.context passes -U<n> (default 3);
// both are echoed on the diff as { whitespace, context } so the caller knows
// which text was shown. The format is pinned whatever the person's config
// (DIFF_CONFIG and DIFF_SAFE in git.js): a/ and b/ prefixes, no color, no
// external diff or textconv, diff.suppressBlankEmpty off. writeDiffLines's
// patch path check relies on it.
//   {
//     key, side, path, origPath,
//     kind: "text" | "binary" | "oversized" | "empty",
//     text: string,                 // unified diff (empty unless kind is "text")
//     added: number, removed: number,   // 0 for binary/empty
//     truncated: boolean,           // text was cut at MAX_DIFF_BYTES
//     note: string | null,          // why there is no text, or that it was cut
//     whitespace: boolean, context: number,
//   }
//
// WriteResult (writeChanges):
//   {
//     ok: boolean,
//     action: "stage" | "unstage" | "commit" | string,
//     code: "ok" | "nothing" | "empty" | "stale" | "operation" | "conflict"
//         | "cancelled" | "invalid" | "git-error" | "commit-failed" | "unknown" | "markers",
//     message: string,              // human-readable; Git's first error line
//     changes: Changes | null,      // fresh status after either outcome
//     stderr?: string,
//   }
//   A failed commit keeps its draft in the caller: this module never stores the
//   message, and always refreshes status so hooks or another terminal's edits
//   are visible. `unknown` is the host rejecting the command (a timeout while a
//   hook runs): the action may have completed behind it, so the fresh
//   repository state decides between "ok" and "unknown" - never a plain
//   failure - and the message says Git may still be running; no caller retries
//   it by itself.
//   Commits and amends require the reviewed branch, including at the same HEAD.
//   writeOperation takes a fresh Review, checks the operation and its step,
//   and uses the same queue and hook timeout. bisect-reset is separate from
//   continue/skip/abort. "markers" carries warnings: { markers, binary } with
//   file paths. A confirmed Continue passes those warnings back in the review
//   as operationWarnings; the files are checked again before Git runs.
//   readConflictMarkers(root) returns paths with leftover markers in the
//   worktree or index. The agent review uses the same check as Continue.
//
// Writes
//
// - writeChanges serializes per worktree (queue keyed by gitDir), so two mod
//   actions cannot interleave their index updates. The queue itself is
//   exported so stashes.js can serialize stash mutations across linked
//   worktrees (keyed by the common directory) while still coordinating with
//   each worktree's own queue.
// - writeCommitAction runs the History row menu's branch/tag/merge/reset/
//   cherry-pick/revert on the same queue, rechecking HEAD and the
//   source ref against the state the menu captured and refusing as stale
//   when they moved. With plan.shas (an ordered array of full ids) a
//   cherry-pick or a revert takes every commit in one git command, in the
//   order given: the caller passes cherry-picks oldest first and reverts
//   newest first, and a list holding a merge is refused as invalid. A merge
//   of the reviewed OID passes the message Git would write for the ref it
//   came from (mergeMessage), not "Merge commit '<oid>'".
// - Commit, amend, merge, reset and rebase journal the before and after refs
//   for ref-only Undo. Merge and rebase can keep a pending record across
//   Continue or Skip when Gitstave started the operation.
// - writeDiffLines stages, unstages or discards the picked rows of one file's
//   displayed diff, through `git apply` with a patch rebuilt to carry only
//   those rows. It rides the same queue and the same review token, and refuses
//   unless the file's diff at the displayed context still matches that text.
//   It refuses as "unsupported" when that text holds U+FFFD (the file is not
//   valid UTF-8, so the rebuilt patch could not carry its bytes; a file that
//   really holds U+FFFD is refused too), and as "stale"
//   when the patch header does not name the entry's path with a/ and b/.
//   Line endings are kept as Git printed them, so CRLF blobs apply.
// - writeRestoreFile restores one file's working copy from a commit
//   (`git restore --worktree --source=<sha>`), on the same queue with the
//   same review token. It rechecks inside the queue that the commit still
//   exists and still holds the file, and compares the fingerprint captured
//   for the dialog when supplied. It refuses as "dirty" when the path has
//   local changes and the caller did not pass opts.force after asking.
//   File restores and discards refuse obstructed parents and directory targets.
//   A discard and a conflict write also refuse a file on disk whose name
//   differs in case and belongs to another path; a restore asks about it.
//   A hard reset refuses while an assume-unchanged file has edits, which no
//   row shows.
//
// - Before touching Git it re-reads HEAD, the index and the selected entries.
//   A changed HEAD/index (or selected content) returns "stale" without writing.
// - `isCurrent`, when given, is called before the write starts and again just
//   before the mutating command. It must return false once the person has
//   switched worktrees; the write is then abandoned as "cancelled".
// - Stage and unstage refuse a path that has become a folder with rows that
//   are not selected. Selections too long for a command line go to Git in a
//   file (gitWithPaths), or in groups where it takes none.
// - Paths are literal pathspecs after `--`; renames act on both names. Unstage
//   uses `git reset HEAD -- <paths>` (index only) or, before the first commit,
//   `git rm --cached` so the working file survives.
// - Commit refuses while a merge/rebase/cherry-pick/revert/am is in progress or
//   while conflicts remain. Commit all stages the reviewed unstaged paths
//   on the same queue, then commits the index. A failed commit leaves the
//   files staged. Commit can pass --no-verify and --signoff on request.
//   It and the commit actions below pass the
//   host's maximum timeout (HOOK_TIMEOUT_MS in git.js), since a hook may take
//   minutes by design. With opts.amend it appends `--amend`
//   instead: the message always comes from the form (no editor), the tree is
//   rewritten from the index, and an empty index rewrites only the message.
//   Commit to a new branch checks the source branch and HEAD, switches with
//   the index intact, and uses the shared ref queue for branch creation. A
//   host rejection during the switch returns "unknown" without committing. Fixup
//   checks the same source and lets Git generate the message for the picked OID.
// - Discard (action "discard") restores tracked unstaged rows from the index
//   with `git restore --worktree`, leaving the staged side alone, and deletes
//   selected untracked rows with `git clean`. opts.expected carries the
//   working-copy content digests captured when the person confirmed; a file
//   that changed since - even in a way that keeps its status letter - makes
//   the whole write stale.
// - Ignore (action "ignore") appends one anchored, escaped literal rule per
//   untracked path to the worktree's root .gitignore, preserving the file's
//   bytes and line endings, skipping paths already ignored, and reporting
//   paths a nested ignore file keeps visible after the write.
import { git, HOOK_TIMEOUT_MS, DIFF_CONFIG, DIFF_SAFE, READ as GIT_READ, WRITE as GIT_WRITE } from "./git.js";
import { recordHeadUndo, recordOperationUndo } from "./undo-record.js";
import { appHome, readTextFile, window } from "herdr";
// Hunk patches and large Commit all path lists reach Git as files since
// Herdr's exec takes no stdin. The host grants one write root for them,
// the mod's `.patches` directory (`capabilities.fs.write` in gpui-shell.json).
// Each file has a unique name and is unlinked in a finally after Git runs.
import { mkdir, writeFile, unlink } from "fs/promises";

// The granted directory: the installed mod's own `.patches`. Herdr's host
// leaves `import.meta.url` undefined, so the directory cannot be derived
// from this module's URL; the app home names the one location both the
// overlay and a pane load the mod from, and the `${pluginDir}` of that load
// is this directory. A write that cannot use it says so in its refusal,
// which the red error line above the Commit button copies out.
const PATCH_DIR = (() => {
  const home = String(appHome()).replace(/[\\/]+$/, "");
  return home ? `${home}/mods/gitstave/.patches` : "";
})();
export { PATCH_DIR };

export const MAX_DIFF_LINES = 4000;
export const MAX_DIFF_BYTES = 512 * 1024;

// git.js's flags, so they cannot drift; WRITE there gives the reason per flag
// (index writes keep fsmonitor).
const READ = ["--no-pager", ...GIT_READ];
const WRITE = ["--no-pager", ...GIT_WRITE];
const LITERAL = "--literal-pathspecs";
const NULL_DEVICE = "/dev/null";

// Gitstave merges the reviewed OID, so Git alone would write "Merge commit
// '<oid>'". mergeMessage gives the subject Git writes when the same merge
// names the ref: "Merge branch 'x'" for refs/heads/x, "Merge remote-tracking
// branch 'origin/x'" for refs/remotes/origin/x, and null for anything else
// (Git's default then applies). Like fmt-merge-msg, " into <branch>" follows
// unless the current branch matches a merge.suppressDest pattern (an empty
// value clears the list); with none configured Git suppresses main and
// master. Patterns follow Git's wildmatch with WM_PATHNAME, as fmt-merge-msg
// uses them: * and ? never match "/", ** matches across "/" only as a whole
// path component ("**/", "/**/", "/**"), [...] classes take ranges, "!" or "^"
// negation and [:name:] sets, and a backslash quotes the next character.
const CLASS_SETS = {
  alnum: /[A-Za-z0-9]/, alpha: /[A-Za-z]/, blank: /[ \t]/, cntrl: /[\x00-\x1f\x7f]/, digit: /[0-9]/,
  graph: /[!-~]/, lower: /[a-z]/, print: /[ -~]/, punct: /[!-\/:-@[-`{-~]/,
  space: /[ \t\n\r\f\v]/, upper: /[A-Z]/, xdigit: /[0-9A-Fa-f]/,
};
// One [...] at pattern[p] (just past "["): { end, matches } or null when the
// class is malformed, which Git treats as no match.
function wildClass(pattern, p, ch) {
  let negate = false;
  if (pattern[p] === "!" || pattern[p] === "^") { negate = true; p++; }
  let matched = false;
  let first = true;
  let prev = null;
  for (;;) {
    if (p >= pattern.length) return null;
    let c = pattern[p];
    if (c === "]" && !first) break;
    first = false;
    if (c === "\\") {
      if (++p >= pattern.length) return null;
      c = pattern[p];
      if (c === ch) matched = true;
      prev = c;
    } else if (c === "-" && prev !== null && p + 1 < pattern.length && pattern[p + 1] !== "]") {
      let hi = pattern[++p];
      if (hi === "\\") {
        if (++p >= pattern.length) return null;
        hi = pattern[p];
      }
      if (ch >= prev && ch <= hi) matched = true;
      prev = null;
    } else if (c === "[" && pattern[p + 1] === ":") {
      const close = pattern.indexOf(":]", p + 2);
      if (close < 0) return null;
      const set = CLASS_SETS[pattern.slice(p + 2, close)];
      if (!set) return null;
      if (set.test(ch)) matched = true;
      p = close + 1;
      prev = null;
    } else {
      if (c === ch) matched = true;
      prev = c;
    }
    p++;
  }
  return { end: p + 1, matches: ch !== "/" && matched !== negate };
}
function wildMatch(pattern, text, p = 0, t = 0) {
  while (p < pattern.length) {
    const c = pattern[p];
    if (c === "*") {
      const double = pattern[p + 1] === "*";
      let next = p + 1;
      while (pattern[next] === "*") next++;
      const whole = double && (p === 0 || pattern[p - 1] === "/")
        && (next === pattern.length || pattern[next] === "/");
      if (whole) {
        if (next === pattern.length) return true;
        // "**/" also matches no directory at all.
        for (let i = t; i <= text.length; i++) {
          if ((i === t || text[i - 1] === "/") && wildMatch(pattern, text, next + 1, i)) return true;
        }
        return false;
      }
      for (let i = t; i <= text.length; i++) {
        if (wildMatch(pattern, text, next, i)) return true;
        if (text[i] === "/") break;
      }
      return false;
    }
    if (t >= text.length) return false;
    if (c === "?") {
      if (text[t] === "/") return false;
      p++;
    } else if (c === "[") {
      const result = wildClass(pattern, p + 1, text[t]);
      if (!result?.matches) return false;
      p = result.end;
    } else {
      let literal = c;
      if (c === "\\") {
        if (p + 1 >= pattern.length) return false;
        literal = pattern[++p];
      }
      if (literal !== text[t]) return false;
      p++;
    }
    t++;
  }
  return t === text.length;
}
const globMatch = (pattern, name) => wildMatch(pattern, name);
export async function mergeMessage(root, ref, branch) {
  const name = /^refs\/heads\/(.+)$/.exec(ref ?? "")?.[1];
  const remote = /^refs\/remotes\/(.+)$/.exec(ref ?? "")?.[1];
  if (!name && !remote) return null;
  const subject = name ? `Merge branch '${name}'` : `Merge remote-tracking branch '${remote}'`;
  if (!branch) return subject;
  const config = await git(root, [...READ, "config", "--get-all", "merge.suppressDest"]);
  let patterns = ["main", "master"];
  if (config.code === 0) {
    patterns = [];
    for (const value of config.stdout.split(/\r?\n/).slice(0, -1)) {
      if (value) patterns.push(value);
      else patterns = [];
    }
  }
  return patterns.some((pattern) => globMatch(pattern, branch)) ? subject : `${subject} into ${branch}`;
}
const STATUS_ARGS = [...READ, LITERAL, "status", "--porcelain=v2", "-z", "--branch", "--ahead-behind", "--untracked-files=all"];
const STATUS_NAMES = {
  A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied",
  T: "typechange", U: "conflict", "?": "untracked",
};
const OPERATION_LABELS = {
  merge: "a merge",
  rebase: "a rebase",
  "cherry-pick": "a cherry-pick",
  revert: "a revert",
  am: "git am",
};

// ---- small helpers ---------------------------------------------------------

function rootOf(repo) {
  if (!repo || typeof repo.root !== "string" || !repo.root) {
    throw new Error("A repository with a root folder is required.");
  }
  return repo.root;
}

function gitDirOf(repo) {
  if (!repo || typeof repo.gitDir !== "string" || !repo.gitDir) {
    throw new Error("A repository with its Git directory is required.");
  }
  return repo.gitDir;
}

// Paths Git prints are repo-relative with slashes. Only used to compare the
// worktree a review came from with the one being written to.
function samePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const norm = (s) => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function joinInside(dir, rest) {
  return `${String(dir).replace(/[\\/]+$/, "")}/${rest}`;
}

function firstLine(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function gitMessage(result) {
  return firstLine(result?.stderr) || firstLine(result?.stdout) || `git exited with code ${result?.code ?? "?"}`;
}

// Splits a porcelain record into `count` single-space fields followed by the
// rest (the path), because a path may contain spaces.
function splitFields(record, count) {
  const fields = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const end = record.indexOf(" ", start);
    if (end < 0) throw new Error("Invalid git status record.");
    fields.push(record.slice(start, end));
    start = end + 1;
  }
  fields.push(record.slice(start));
  return fields;
}

function codeOf(letter) {
  return STATUS_NAMES[letter] ? letter : "M";
}

function makeEntry(fields) {
  return {
    key: "",
    group: "unstaged",
    side: "unstaged",
    path: "",
    origPath: null,
    code: "M",
    status: "modified",
    indexCode: ".",
    worktreeCode: ".",
    untracked: false,
    unmerged: false,
    intentToAdd: false,
    submodule: false,
    rename: false,
    copy: false,
    conflict: null,
    stages: null,
    conflictModes: null,
    indexMode: null,
    indexOid: null,
    worktreeMode: null,
    ...fields,
  };
}

// ---- reading status --------------------------------------------------------

/**
 * Parses `git status --porcelain=v2 -z --branch`. Pure and exported so the
 * record handling can be tested without a repository.
 * @param {string} text
 */
export function parseStatus(text) {
  if (typeof text !== "string") throw new Error("Invalid git status output.");
  const result = {
    head: null, branch: null, detached: false, unborn: true,
    upstream: null, upstreamKnown: false, ahead: 0, behind: 0, entries: [],
    index: [], // the index side of staged and unmerged records, for stagedFingerprint
  };
  const fields = text.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    if (record.startsWith("# ")) {
      const header = record.slice(2);
      const space = header.indexOf(" ");
      const name = space < 0 ? header : header.slice(0, space);
      const value = space < 0 ? "" : header.slice(space + 1);
      if (name === "branch.oid") {
        result.head = value === "(initial)" ? null : value;
        result.unborn = result.head === null;
      } else if (name === "branch.head") {
        if (value === "(detached)") result.detached = true;
        else result.branch = value;
      } else if (name === "branch.upstream") {
        result.upstream = value;
      } else if (name === "branch.ab") {
        const match = /^\+(\d+) -(\d+)$/.exec(value);
        if (match) {
          result.upstreamKnown = true;
          result.ahead = Number(match[1]);
          result.behind = Number(match[2]);
        }
      }
      continue;
    }

    const kind = record[0];
    if (kind === "!") continue; // ignored paths are only asked for with --ignored
    if (kind === "?") {
      const path = record.slice(2);
      result.entries.push(makeEntry({
        key: `unstaged:${path}`,
        group: "unstaged",
        side: "unstaged",
        path,
        code: "?",
        status: "untracked",
        worktreeCode: "?",
        untracked: true,
      }));
      continue;
    }
    if (kind === "1" || kind === "2") {
      const before = kind === "1" ? 8 : 9;
      const parts = splitFields(record, before);
      const xy = parts[1] ?? "..";
      const sub = parts[2] ?? "...";
      const mI = parts[4], mW = parts[5];
      const hI = parts[7];
      const path = parts[before];
      let origPath = null;
      if (kind === "2") {
        origPath = fields[i + 1] ?? null;
        i++;
      }
      const indexCode = xy[0] ?? ".";
      const worktreeCode = xy[1] ?? ".";
      if (indexCode !== "." && indexCode !== " ") {
        // Mode and id columns, no worktree ones. A rename moves its HEAD side
        // to the source path, so it is written as the delete and add that
        // `diff --no-renames` shows; a copy leaves its source alone.
        const mH = parts[3], hH = parts[6];
        if (indexCode === "R") {
          result.index.push(`D ${mH} 000000 ${hH} ${"0".repeat(hI.length)} ${origPath}\0`);
          result.index.push(`A 000000 ${mI} ${"0".repeat(hI.length)} ${hI} ${path}\0`);
        } else if (indexCode === "C") {
          result.index.push(`A 000000 ${mI} ${"0".repeat(hI.length)} ${hI} ${path}\0`);
        } else {
          result.index.push(`${indexCode} ${mH} ${mI} ${hH} ${hI} ${path}\0`);
        }
      }
      // Only the intent-to-add shape, "1 .A N...", has no index side. The N
      // flag also rides on ordinary added and deleted worktree entries.
      const intentToAdd = indexCode === "." && worktreeCode === "A" && sub.includes("N");
      const submodule = sub.includes("S");
      const common = {
        path,
        origPath,
        indexCode,
        worktreeCode,
        intentToAdd,
        submodule,
        indexMode: mI,
        indexOid: hI,
        worktreeMode: mW,
      };
      if (indexCode !== "." && indexCode !== " ") {
        result.entries.push(makeEntry({
          ...common,
          key: `staged:${path}`,
          group: "staged",
          side: "staged",
          code: codeOf(indexCode),
          status: STATUS_NAMES[indexCode] ?? "modified",
          rename: indexCode === "R",
          copy: indexCode === "C",
        }));
      }
      if (worktreeCode !== "." && worktreeCode !== " ") {
        result.entries.push(makeEntry({
          ...common,
          key: `unstaged:${path}`,
          group: "unstaged",
          side: "unstaged",
          code: codeOf(worktreeCode),
          status: STATUS_NAMES[worktreeCode] ?? "modified",
          rename: false,
          copy: false,
        }));
      }
      continue;
    }
    if (kind === "u") {
      const parts = splitFields(record, 10);
      const xy = parts[1] ?? "UU";
      const sub = parts[2] ?? "...";
      const h1 = parts[7], h2 = parts[8], h3 = parts[9];
      const path = parts[10];
      result.index.push(`u ${xy} ${parts[3]} ${parts[4]} ${parts[5]} ${h1} ${h2} ${h3} ${path}\0`);
      result.entries.push(makeEntry({
        key: `conflict:${path}`,
        group: "conflict",
        side: "unstaged",
        path,
        code: "U",
        status: "conflict",
        indexCode: xy[0] ?? "U",
        worktreeCode: xy[1] ?? "U",
        conflict: xy,
        unmerged: true,
        submodule: sub.includes("S"),
        indexMode: parts[3],
        worktreeMode: parts[6],
        stages: { base: h1, ours: h2, theirs: h3 },
        conflictModes: parts.slice(3, 6),
      }));
      continue;
    }
    throw new Error("Invalid git status record.");
  }
  return result;
}

// A fingerprint of what a commit would record: HEAD plus the index side of
// every staged and unmerged record, as one plain string built from the status
// output (no process, no hashing). Worktree columns, submodule dirty flags and
// untracked files are left out, so an unstaged edit never makes a review stale.
// The records come from parseStatus. Renames and copies are written as the
// delete and add `diff --cached --no-renames` shows, and the records are
// sorted, so rename pairing cannot change the token.
function stagedFingerprint(head, records) {
  return `${head ?? "(unborn)"}\n${[...records].sort().join("")}`;
}

// ---- partial writes ----------------------------------------------------------

// Rebuilds a unified patch that carries only the picked change rows - the "+"
// and "-" lines the person chose, by their row index in the same order
// ui/diff-rows.js parseDiffRows numbers them: one row per line from the first
// "@@", hunk headers included. Unpicked rows survive as context on the side
// the apply target already matches and vanish on the other side:
//
//   contextSide "old" - staging. The patch applies forward to the index with
//     `git apply --cached`, and the index is the patch's old side: an unpicked
//     "-" line stays (as context), an unpicked "+" line drops, so the index
//     gains exactly the picked changes.
//   contextSide "new" - unstaging and discarding. The patch applies in
//     reverse, and the target (the index for --cached --reverse, the working
//     tree for --reverse) is the patch's new side: an unpicked "+" line stays,
//     an unpicked "-" line drops, so reversing removes exactly the picked
//     changes from the target.
//
// The headers are recomputed (starts, counts, and each hunk's trailing
// section heading kept). Hunks with no picked rows drop out entirely. Pure
// and exported so the mapping itself can be tested without a repository.
export function filterPatch(text, picked, contextSide) {
  const pick = new Set(Array.isArray(picked) ? picked.filter((n) => Number.isInteger(n) && n >= 0) : []);
  // Split on LF only: a CR before it belongs to the line (a blob stored with
  // CRLF), and dropping it would make the patch miss that blob. parseDiffRows
  // hides the CR for display without adding a row, so indexes still align.
  const lines = String(text ?? "").replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  if (first < 0) return "";
  // The file header (diff --git, index, rename from/to, --- and +++) is kept
  // verbatim: git apply needs it exactly as the original diff spelled it.
  const out = lines.slice(0, first);
  let i = first, row = 0;
  const unpickedKeep = contextSide === "new" ? "+" : "-";
  while (i < lines.length) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\n]*)$/.exec(lines[i]);
    if (!match) { i++; row++; continue; }
    const oldStart = Number(match[1]);
    const newStart = Number(match[3]);
    const tail = match[5] ?? "";
    const body = [];
    // How the row before a "\ No newline" marker was kept: "same" keeps its
    // original kind, so the marker still tells the truth; anything else drops
    // the marker rather than describing a line that changed sides.
    const keptAs = new Map();
    let oldCount = 0, newCount = 0;
    let oldFirst = -1, newFirst = -1;
    let oldPos = oldStart, newPos = newStart;
    let pickedAny = false;
    const context = (text2, r) => {
      keptAs.set(r, "mapped");
      oldFirst = oldFirst < 0 ? oldPos : oldFirst;
      newFirst = newFirst < 0 ? newPos : newFirst;
      oldCount++; newCount++;
      body.push(` ${text2}`);
    };
    i++; row++;
    while (i < lines.length && !lines[i].startsWith("@@")) {
      const line = lines[i];
      const kind = line[0];
      const rest = line.slice(1);
      if (kind === "+") {
        if (pick.has(row)) {
          keptAs.set(row, "same");
          pickedAny = true;
          newFirst = newFirst < 0 ? newPos : newFirst;
          newCount++;
          body.push(line);
        } else if (unpickedKeep === "+") {
          context(rest, row);
          // A synthetic old-side line: it takes the current old position but
          // does not advance it, so the original "-" rows after it keep their
          // own numbering.
        }
        newPos++;
      } else if (kind === "-") {
        if (pick.has(row)) {
          keptAs.set(row, "same");
          pickedAny = true;
          oldFirst = oldFirst < 0 ? oldPos : oldFirst;
          oldCount++;
          body.push(line);
        } else if (unpickedKeep === "-") {
          context(rest, row);
        }
        oldPos++;
      } else if (kind === "\\" || line === "") {
        // "\ No newline at end of file" rides the previous line when its kind
        // survived; an empty line inside a hunk is context of empty text.
        if (kind === "\\") {
          if (keptAs.get(row - 1) === "same") body.push(line);
        } else {
          keptAs.set(row, "same");
          oldFirst = oldFirst < 0 ? oldPos : oldFirst;
          newFirst = newFirst < 0 ? newPos : newFirst;
          oldCount++; newCount++;
          body.push(line);
        }
      } else {
        // A context line always survives, whichever side is being filtered.
        keptAs.set(row, "same");
        oldFirst = oldFirst < 0 ? oldPos : oldFirst;
        newFirst = newFirst < 0 ? newPos : newFirst;
        oldCount++; newCount++;
        body.push(line);
        oldPos++; newPos++;
      }
      i++; row++;
    }
    if (!pickedAny) continue;
    // A side with no lines keeps its original start: for a whole-file addition
    // or deletion that is the -0,0 / +0,0 git itself prints.
    const oldOut = oldCount ? oldFirst : oldStart;
    const newOut = newCount ? newFirst : newStart;
    out.push(`@@ -${oldOut},${oldCount} +${newOut},${newCount} @@${tail}`, ...body);
  }
  return out.length > lines.slice(0, first).length ? `${out.join("\n")}\n` : "";
}

export const NOT_UTF8_LINES = "This file is not valid UTF-8 or contains U+FFFD, so its lines cannot be staged or discarded one by one. Use the whole file instead.";

// Whether a filtered patch names the file it is meant for: git apply strips
// one leading component (-p1), so a header without the a/ and b/ prefixes
// (diff.noprefix) would land on another path. The new side must read
// b/<path>, or /dev/null with the old side a/<path>; the old side must be
// a/<something> or /dev/null (a rename keeps its old name there). A name Git
// quoted (tabs, quotes, newlines) is not decoded: the check is skipped for
// that side rather than refusing a legitimate file. Null when it matches.
export function patchPathProblem(patch, path) {
  const head = String(patch ?? "").split("\n");
  const end = head.findIndex((line) => line.startsWith("@@"));
  const lines = end < 0 ? head : head.slice(0, end);
  const name = (prefix) => {
    const line = lines.find((l) => l.startsWith(prefix));
    if (line === undefined) return undefined;
    // Git ends a name holding a space with a tab, for patch(1).
    return line.slice(prefix.length).replace(/\t$/, "");
  };
  const oldName = name("--- "), newName = name("+++ ");
  const wrong = "The diff names another file than the one selected. Review it again.";
  if (oldName === undefined || newName === undefined) return wrong;
  const quoted = (n) => n.startsWith("\"");
  if (!quoted(oldName) && oldName !== "/dev/null" && !oldName.startsWith("a/")) return wrong;
  if (quoted(newName)) return null;
  if (newName === "/dev/null") {
    return quoted(oldName) || oldName === `a/${path}` ? null : wrong;
  }
  return newName === `b/${path}` ? null : wrong;
}

// ---- operations ------------------------------------------------------------

// A state file in the worktree's own Git directory is present when it reads
// at all, empty or not; the host answers null for a missing file or folder.
// A read that fails (a branch name that is not UTF-8, a file over 1 MiB, a
// lock) means something is there, so it counts as present: hiding an
// operation would let a commit conclude it.
function stateText(dir, root, rest) {
  return readTextFile(statePath(dir, root, rest)).then((text) => text?.trim() ?? null, () => "");
}

// A state file's full path: an absolute Git directory is used as is, anything
// else is read from the root, the way the host is handed relative forms.
function statePath(dir, root, rest) {
  const base = /^([a-zA-Z]:)?[\\/]/.test(dir) ? dir : joinInside(root, dir);
  return joinInside(base, rest);
}

// The sequencer's todo names the operation when its HEAD files are gone (V3):
// a cherry-pick or revert whose conflicted step was committed by hand keeps
// only sequencer/. The first command names it, and a todo that cannot be
// read - or whose first command is neither pick nor revert - still counts as
// present, like any other state file, under a name that blocks committing
// without guessing which of the two it is. One readTextFile, no process.
async function sequencerOperation(root, dir, pick, revert) {
  const todo = await stateText(dir, root, "sequencer/todo");
  if (todo === null && pick === null && revert === null) return null;
  const lines = (todo ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const [verb, oid] = lines[0]?.split(/\s+/) ?? [];
  const name = pick !== null || verb === "pick" || verb === "p" ? "cherry-pick"
    : revert !== null || verb === "revert" ? "revert" : "sequencer";
  const startHead = todo === null ? null : await stateText(dir, root, "sequencer/head");
  return operation(name, { startHead, target: pick ?? revert ?? oid ?? null, step: lines.length || null });
}

const operation = (name, fields) => ({
  name, label: OPERATION_LABELS[name] ?? "a cherry-pick or revert",
  startHead: null, target: null, step: null, total: null, edit: false, ...fields,
});

function operationNumber(text) {
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The Git operation currently in progress, or null. Rebase is tested before
 * merge: a `rebase --rebase-merges` that stops inside a replayed merge has
 * both state files, and aborting only the merge would leave the rebase
 * running (V2). When no state file answers, the sequencer's todo still names
 * a cherry-pick or revert whose conflicted step was committed by hand (V3).
 */
export async function detectOperation(repo) {
  const root = rootOf(repo);
  const dir = gitDirOf(repo);
  const read = (path) => stateText(dir, root, path);
  // MERGE_HEAD stays a file under every ref backend. CHERRY_PICK_HEAD and
  // REVERT_HEAD are refs, which a reftable repository (Git 2.45+) keeps in
  // `reftable/` instead. This runs on every Changes refresh, so the files are
  // read as before with the reftable's `tables.list` beside them; only when
  // that exists and neither file does are the two resolved with `rev-parse`,
  // so the files backend pays no extra Git process and no extra round trip.
  let [rebase, merge, pick, revert, apply, applying, reftable] = await Promise.all([
    read("rebase-merge/head-name"), read("MERGE_HEAD"),
    read("CHERRY_PICK_HEAD"), read("REVERT_HEAD"),
    read("rebase-apply/next"), read("rebase-apply/applying"), read("reftable/tables.list"),
  ]);
  if (reftable !== null && pick === null && revert === null) {
    [pick, revert] = await Promise.all(["CHERRY_PICK_HEAD", "REVERT_HEAD"].map((name) =>
      git(root, [...READ, "rev-parse", "--verify", "-q", name])
        .then((res) => res.code === 0 ? res.stdout.trim() : null, () => "")));
  }
  if (rebase !== null) {
    const [startHead, target, step, total, amend] = await Promise.all([
      read("rebase-merge/orig-head"), read("rebase-merge/onto"),
      read("rebase-merge/msgnum"), read("rebase-merge/end"), read("rebase-merge/amend"),
    ]);
    return operation("rebase", { startHead, target, step: operationNumber(step), total: operationNumber(total), edit: Boolean(amend) });
  }
  // `git am` and `git rebase --apply` share the directory; `applying` marks am.
  if (apply !== null && applying === null) {
    const [startHead, target, total] = await Promise.all([
      read("rebase-apply/orig-head"), read("rebase-apply/onto"), read("rebase-apply/last"),
    ]);
    return operation("rebase", { startHead, target, step: operationNumber(apply), total: operationNumber(total) });
  }
  if (merge !== null) return operation("merge", { target: merge });
  if (pick !== null || revert !== null) return sequencerOperation(root, dir, pick, revert);
  if (apply !== null) {
    let [startHead, total, target] = await Promise.all([
      read("ORIG_HEAD"), read("rebase-apply/last"), read("rebase-apply/original-commit"),
    ]);
    // ORIG_HEAD is a ref too: a reftable repository keeps it in `reftable/`.
    if (startHead === null && reftable !== null) {
      startHead = await git(root, [...READ, "rev-parse", "--verify", "-q", "ORIG_HEAD"])
        .then((res) => res.code === 0 ? res.stdout.trim() || null : null, () => null);
    }
    return operation("am", { startHead, target, step: operationNumber(apply), total: operationNumber(total) });
  }
  return sequencerOperation(root, dir, null, null);
}

// ---- readChanges -----------------------------------------------------------

/**
 * Reads the worktree's local changes, their review token and whether a commit
 * is currently allowed.
 * @param {{root: string, gitDir: string, commonDir?: string, branch?: string|null, head?: string|null}} repo
 * @returns {Promise<object>} Changes, as documented above.
 */
export async function readChanges(repo) {
  const root = rootOf(repo);
  const dir = gitDirOf(repo);

  const [statusResult, activeOperation, bisectLog] = await Promise.all([
    git(root, STATUS_ARGS),
    detectOperation(repo),
    stateText(dir, root, "BISECT_LOG"),
  ]);
  if (statusResult.code !== 0) {
    throw new Error(`git status failed: ${gitMessage(statusResult)}`);
  }
  const parsed = parseStatus(statusResult.stdout);
  const staged = stagedFingerprint(parsed.head, parsed.index);
  const operation = activeOperation && { ...activeOperation, startHead: activeOperation.startHead || parsed.head };
  const bisect = bisectLog !== null;

  const groups = { unstaged: [], staged: [], conflicts: [] };
  const unstagedRenames = Object.create(null);
  for (const entry of parsed.entries) {
    if (entry.group === "conflict") groups.conflicts.push(entry);
    else if (entry.group === "staged") groups.staged.push(entry);
    else {
      groups.unstaged.push(entry);
      if (entry.worktreeCode === "R" && entry.origPath) unstagedRenames[entry.key] = entry.origPath;
    }
  }

  const stagedCount = groups.staged.length;
  const untrackedCount = groups.unstaged.filter((entry) => entry.untracked).length;
  const conflictCount = groups.conflicts.length;

  let commitBlock = null;
  if (operation) commitBlock = `Finish ${operation.label} before committing.`;
  else if (conflictCount > 0) {
    commitBlock = `${conflictCount} unresolved conflict${conflictCount === 1 ? "" : "s"} must be resolved before committing.`;
  }

  return {
    head: parsed.head,
    branch: parsed.branch,
    detached: parsed.detached,
    unborn: parsed.unborn,
    upstream: parsed.upstream,
    upstreamKnown: parsed.upstreamKnown,
    ahead: parsed.ahead,
    behind: parsed.behind,
    entries: parsed.entries,
    groups,
    stagedCount,
    unstagedCount: groups.unstaged.length - untrackedCount,
    untrackedCount,
    conflictCount,
    operation, bisect,
    canCommit: commitBlock === null,
    commitBlock,
    review: {
      version: 1,
      root: repo.root,
      gitDir: repo.gitDir,
      head: parsed.head,
      staged,
      keys: parsed.entries.map((entry) => entry.key),
      unstagedRenames,
      operation, bisect,
    },
  };
}

// ---- one file's diff -------------------------------------------------------

function numstatRow(added, removed, path) {
  return { added, removed, path };
}

// Parses `--numstat -z` rows. A rename (or --no-index pair) leaves the path
// field empty and puts the two names in the following NUL fields.
function parseNumstat(text) {
  const rows = [];
  const fields = text.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    let path = record.slice(second + 1);
    if (path === "") {
      path = fields[i + 2] ?? fields[i + 1] ?? "";
      i += 2;
    }
    rows.push(numstatRow(
      added === "-" ? null : Number(added),
      removed === "-" ? null : Number(removed),
      path,
    ));
  }
  return rows;
}

function diffBase(root, extra) {
  return git(root, [...READ, LITERAL, ...DIFF_CONFIG, "-c", "core.quotePath=false", "diff", ...DIFF_SAFE, ...extra]);
}

// The counts of a plain (not -z) numstat: one "added<TAB>removed<TAB>path" line
// per file, "-" for binary. Null when any line is not that shape.
function countRows(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!m) return null;
    rows.push(numstatRow(m[1] === "-" ? null : Number(m[1]), m[2] === "-" ? null : Number(m[2]), ""));
  }
  return rows;
}

// Files over this many bytes (on disk, in the index or in HEAD) are binary to
// Git while the combined read below runs, so it can never print a patch for
// them; that read then hands over to the two-step path.
const SMALL_FILE = 1024 * 1024;

// The numstat and the patch of a tracked or untracked file in ONE process.
// Safe only because core.bigFileThreshold makes Git itself withhold the patch
// of any side over SMALL_FILE, so the output is bounded by two small blobs
// (the preflight's job in the two-step path). Returns {code, numstat, patch},
// or null when the output isn't the expected "numstat, then the patch from its
// first `diff --git`" shape, so the caller runs the two-step path. Numstat is
// read without -z: Git quotes a path holding a newline or tab, so no record
// can contain the patch's first line, and only the counts are used.
async function combinedDiff(root, args, expected) {
  const result = await git(root, [...READ, LITERAL, "-c", "core.quotePath=false", "-c", `core.bigFileThreshold=${SMALL_FILE}`,
    ...DIFF_CONFIG, "diff", ...DIFF_SAFE, "--numstat", "--patch", ...args]);
  if (!expected.includes(result.code)) return null;
  const out = result.stdout;
  if (!out) return { numstat: "", patch: "" };
  const at = out.startsWith("diff --git ") ? 0 : out.indexOf("\ndiff --git ");
  if (at < 0) return null;
  const cut = at === 0 ? 0 : at + 1;
  return { numstat: out.slice(0, cut), patch: out.slice(cut) };
}

function pathsOf(entry) {
  const paths = [];
  if (typeof entry.path === "string" && entry.path) paths.push(entry.path);
  // A staged rename/copy needs both names in the pathspec for Git to match it.
  if (entry.side === "staged" && typeof entry.origPath === "string" && entry.origPath && entry.origPath !== entry.path) {
    paths.push(entry.origPath);
  }
  return paths;
}

/**
 * Loads the preview of one row from readChanges. Only that file is asked of
 * Git. Binary files and diffs over the line or byte caps return a note instead
 * of a patch; newlines and special characters in paths stay intact.
 * @param {{root: string, gitDir: string}} repo
 * @param {object} entry a row from readChanges
 * @returns {Promise<object>} Diff, as documented above.
 */
export async function changeDiff(repo, entry, opts = {}) {
  const root = rootOf(repo);
  if (!entry || typeof entry.path !== "string" || !entry.path) throw new Error("A changed file is required.");
  const side = entry.group === "conflict" ? "conflict" : entry.group === "staged" ? "staged" : "unstaged";
  // The drawers' whitespace and context toggles: -w and -U<n> on every diff
  // read, echoed on the result so the caller knows which text was shown.
  const whitespace = Boolean(opts.ignoreWhitespace);
  const context = Number.isInteger(opts.context) && opts.context >= 0 ? Math.min(1000, opts.context) : 3;
  const tweaks = whitespace ? ["-w", `-U${context}`] : context === 3 ? [] : [`-U${context}`];
  const base = {
    key: entry.key,
    side,
    path: entry.path,
    origPath: entry.origPath ?? null,
    kind: "text",
    text: "",
    added: 0,
    removed: 0,
    truncated: false,
    note: null,
    whitespace,
    context,
  };
  const paths = pathsOf(entry);

  // Untracked files have no index entry; compare the empty tree with the file.
  // Conflicted paths use Git's combined diff, whose numstat is per stage, so
  // they go straight to the patch.
  const untracked = Boolean(entry.untracked) || (side === "unstaged" && entry.code === "?");
  let added = 0;
  let removed = 0;
  // --no-index exits 1 when the files differ, which is the normal case here.
  const expected = untracked ? [0, 1] : [0];
  let rows = null;
  let combined = null;
  if (!entry.unmerged) {
    // One process for numstat and patch. A binary (or over-1-MiB) answer, an
    // error or an unexpected shape drops to the two commands, unchanged.
    const where = untracked ? ["--no-index", ...tweaks, "--", NULL_DEVICE, ...paths]
      : side === "staged" ? ["--cached", "--find-renames", ...tweaks, "--", ...paths]
      : ["--find-renames", ...tweaks, "--", ...paths];
    combined = await combinedDiff(root, where, expected);
    rows = combined ? countRows(combined.numstat) : null;
    if (!rows || rows.some((row) => row.added === null || row.removed === null)) { combined = null; rows = null; }
  }
  if (!entry.unmerged) {
    if (!rows) {
      const args = untracked
        ? ["--no-index", ...tweaks, "--numstat", "-z", "--", NULL_DEVICE, ...paths]
        : side === "staged"
          ? ["--cached", "--find-renames", ...tweaks, "--numstat", "-z", "--", ...paths]
          : ["--find-renames", ...tweaks, "--numstat", "-z", "--", ...paths];
      const numstat = await diffBase(root, args);
      if (!expected.includes(numstat.code)) {
        return { ...base, kind: "empty", note: gitMessage(numstat) };
      }
      rows = parseNumstat(numstat.stdout);
    }
    const binary = rows.some((row) => row.added === null || row.removed === null);
    added = rows.reduce((sum, row) => sum + (row.added ?? 0), 0);
    removed = rows.reduce((sum, row) => sum + (row.removed ?? 0), 0);
    if (binary) return { ...base, kind: "binary", added, removed, note: "Binary file: no text preview." };
    if (added + removed > MAX_DIFF_LINES) {
      return {
        ...base,
        kind: "oversized",
        added,
        removed,
        note: `Diff is too large to show (${added} added, ${removed} removed; limit ${MAX_DIFF_LINES} lines).`,
      };
    }
  }

  let patch;
  if (combined) {
    patch = { code: 0, stdout: combined.patch };
  } else if (untracked) {
    patch = await diffBase(root, ["--no-index", ...tweaks, "--", NULL_DEVICE, ...paths]);
    if (patch.code !== 0 && patch.code !== 1) {
      return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
    }
  } else if (entry.unmerged) {
    patch = await diffBase(root, [...tweaks, "--", ...paths]);
    if (patch.code !== 0) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  } else if (side === "staged") {
    patch = await diffBase(root, ["--cached", "--find-renames", ...tweaks, "--", ...paths]);
    if (patch.code !== 0) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  } else {
    patch = await diffBase(root, ["--find-renames", ...tweaks, "--", ...paths]);
    if (patch.code !== 0) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  }

  let text = patch.stdout;
  if (text.includes("\0") || /^Binary files /m.test(text)) {
    return { ...base, kind: "binary", added, removed, note: "Binary file: no text preview." };
  }
  if (!text.trim()) {
    return { ...base, kind: "empty", added, removed, note: "No differences to show." };
  }

  let truncated = false;
  if (text.length > MAX_DIFF_BYTES) {
    text = text.slice(0, MAX_DIFF_BYTES);
    truncated = true;
  }
  return {
    ...base,
    kind: "text",
    text,
    added,
    removed,
    truncated,
    note: truncated ? `Diff cut at ${Math.round(MAX_DIFF_BYTES / 1024)} KiB.` : null,
  };
}

// ---- writes ----------------------------------------------------------------

const queues = new Map();

// One worktree's writes run in order. Reads and the guard checks happen inside
// the queued task so they see the previous write's result.
function enqueue(key, task) {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => {}, () => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

function queueKey(repo) {
  return String(repo.gitDir || repo.root).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// The queue key of the directory every linked worktree shares. Stash
// mutations serialize on this one as well, so a stash created in one checkout
// cannot interleave with another checkout's writes to the shared ref.
export function commonQueueKey(repo) {
  return String(repo.commonDir || repo.gitDir || repo.root).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// One worktree's writes run in order. Reads and the guard checks happen inside
// the queued task so they see the previous write's result. Exported for
// stashes.js, which chains a shared-directory queue onto a worktree queue.
export function enqueueGit(key, task) {
  return enqueue(key, task);
}

export function gitQueueKey(repo) {
  return queueKey(repo);
}

export function currentCheck(isCurrent) {
  if (typeof isCurrent === "function") {
    return () => {
      try {
        return isCurrent() !== false;
      } catch {
        return false;
      }
    };
  }
  if (isCurrent === undefined || isCurrent === null) return () => true;
  return () => isCurrent !== false;
}

function entryKeys(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry) => (typeof entry === "string" ? entry : entry?.key))
    .filter((key) => typeof key === "string" && key.length > 0);
}

// Returns a reason string when the reviewed snapshot no longer matches what is
// on disk, otherwise null. Only the acted-on rows are checked; an unrelated
// working-tree edit does not invalidate a stage action. Exported for
// stashes.js, whose writes carry the same review token.
export function staleReason(repo, reviewed, before, keys) {
  if (reviewed === null || reviewed === undefined) return null;
  if (typeof reviewed !== "object") return "The reviewed changes are not usable. Review them again.";
  if (reviewed.root !== undefined && !samePath(reviewed.root, repo.root)) {
    return "The selected worktree changed. Review the changes there again.";
  }
  if (reviewed.gitDir !== undefined && !samePath(reviewed.gitDir, repo.gitDir)) {
    return "The selected worktree changed. Review the changes there again.";
  }
  if ((reviewed.head ?? null) !== before.head) {
    return "HEAD changed since the changes were loaded. Review them again.";
  }
  if (reviewed.staged !== before.review.staged) {
    return "The index changed since the changes were loaded. Review them again.";
  }
  if (!keys.length) return null;
  const current = new Set(before.entries.map((entry) => entry.key));
  for (const key of keys) {
    if (!current.has(key)) return "A selected file is no longer changed. Review the changes again.";
  }
  return null;
}

function writeResult(action, code, message, changes, stderr) {
  const result = { ok: code === "ok", action, code, message, changes };
  if (stderr !== undefined) result.stderr = stderr;
  return result;
}

async function refresh(repo) {
  try {
    return await readChanges(repo);
  } catch {
    return null;
  }
}

// Only these commands can go through the shell alias. Git forwards the
// action flag as an argument, and its editor setting overrides the inherited
// GIT_EDITOR for this command and any steps it runs.
const OPERATION_COMMANDS = new Map([
  ["merge", "!GIT_EDITOR=true git merge"],
  ["rebase", "!GIT_EDITOR=true git rebase"],
  ["cherry-pick", "!GIT_EDITOR=true git cherry-pick"],
  ["revert", "!GIT_EDITOR=true git revert"],
  ["am", "!GIT_EDITOR=true git am"],
]);

export function operationKey(op) {
  return op ? JSON.stringify([op.name, op.startHead, op.target, op.step, op.total, op.edit]) : null;
}

function staleOperation(repo, reviewed, before, reset) {
  if (!reviewed || (reset ? !reviewed.bisect || !before.bisect
    : !reviewed.operation || operationKey(reviewed.operation) !== operationKey(before.operation))) {
    return reset ? "The bisect changed. Review it again." : "The Git operation changed. Review it again.";
  }
  return staleReason(repo, reviewed, before, reviewed.keys ?? [])
    ?? (reviewed.keys?.length !== before.entries.length ? "The changed files moved. Review them again." : null);
}

// Shared by Continue and the agent's post-turn review. Both the working
// tree and the index can contain markers, independently of each other.
export async function readConflictMarkers(root) {
  const check = (scope) => git(root, [...READ, "-c", "core.quotePath=false",
    "-c", "alias.gitstave-check-markers=!LC_ALL=C git diff --no-ext-diff --no-textconv --no-color --check",
    "gitstave-check-markers", ...scope, "--"]);
  const [worktree, index] = await Promise.all([check([]), check(["--cached"])]);
  for (const result of [worktree, index]) {
    if (result.code !== 0 && result.code !== 2) throw new Error(gitMessage(result));
  }
  const markers = new Set();
  for (const line of `${worktree.stdout}\n${index.stdout}`.split(/\r?\n/)) {
    const match = /^(.*):\d+: leftover conflict marker\.?$/.exec(line);
    if (match) markers.add(match[1]);
  }
  return [...markers].sort();
}

async function operationWarnings(root, head) {
  const [markers, resolved] = await Promise.all([
    readConflictMarkers(root), git(root, [...READ, "ls-files", "--resolve-undo", "-z"]),
  ]);
  if (resolved.code !== 0) throw new Error(gitMessage(resolved));

  // Git's resolve-undo records survive staging. Compare those paths with
  // the empty tree too, so choosing the HEAD version of a binary resolution
  // still reports it even when it vanished from both ordinary diffs.
  const paths = [...new Set(resolved.stdout.split("\0").filter(Boolean).map((line) => line.slice(line.indexOf("\t") + 1)))];
  const binary = new Set();
  if (paths.length) {
    const empty = head?.length === 64
      ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
      : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const stats = ["--no-renames", "--no-ext-diff", "--no-textconv", "--numstat", "-z"];
    const results = await Promise.all([
      diffBase(root, [...stats, "--", ...paths]),
      diffBase(root, [...stats, "--cached", "--", ...paths]),
      diffBase(root, [...stats, "--cached", empty, "--", ...paths]),
    ]);
    for (const result of results) {
      if (result.code !== 0) throw new Error(gitMessage(result));
      for (const row of parseNumstat(result.stdout)) if (row.added === null) binary.add(row.path);
    }
  }
  return { markers, binary: [...binary].sort() };
}

/**
 * Finishes or advances the reviewed operation on the worktree write queue.
 * A Continue with warnings has to be confirmed with the same warning lists.
 */
export async function writeOperation(repo, reviewed, action, isCurrent) {
  const root = rootOf(repo);
  const current = currentCheck(isCurrent);
  const reset = action === "bisect-reset";
  if (!reset && action !== "continue" && action !== "skip" && action !== "abort") {
    return writeResult(action, "invalid", "Unknown Git operation action.", null);
  }
  return enqueue(queueKey(repo), async () => {
    let before = await refresh(repo);
    if (!before) return writeResult(action, "git-error", "Could not read the worktree.", null);
    let stale = staleOperation(repo, reviewed, before, reset);
    if (stale) return writeResult(action, "stale", stale, before);
    if (reset && (before.operation || before.conflictCount)) {
      return writeResult(action, "operation", "Finish resolving the current operation or conflicts before resetting the bisect.", before);
    }
    const command = OPERATION_COMMANDS.get(before.operation?.name);
    if (!reset && (!command || (action === "skip" && before.operation.name === "merge"))) {
      return writeResult(action, "invalid", "Git does not support this action for the current operation.", before);
    }
    if (!current()) return writeResult(action, "cancelled", "The worktree is no longer the selected one.", before);
    if (action === "continue") {
      if (before.conflictCount) return writeResult(action, "conflict", "Resolve the conflicts before continuing.", before);
      let warnings;
      try {
        warnings = await operationWarnings(root, before.head);
      } catch (error) {
        return writeResult(action, "git-error", `Could not check for conflict markers. ${error.message}`, before);
      }
      before = await refresh(repo);
      if (!before) return writeResult(action, "git-error", "Could not recheck the worktree.", null);
      stale = staleOperation(repo, reviewed, before, reset);
      if (stale) return writeResult(action, "stale", stale, before);
      const confirmed = reviewed.operationWarnings;
      if ((warnings.markers.length || warnings.binary.length) &&
          (JSON.stringify(warnings.markers) !== JSON.stringify(confirmed?.markers) ||
           JSON.stringify(warnings.binary) !== JSON.stringify(confirmed?.binary))) {
        return { ...writeResult(action, "markers", "Review the files before continuing.", before), warnings };
      }
    }

    if (!current()) return writeResult(action, "cancelled", "The worktree is no longer the selected one.", before);
    let result;
    try {
      const args = reset ? ["bisect", "reset"] : ["-c", `alias.gitstave-operation=${command}`, "gitstave-operation", `--${action}`];
      result = await git(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch {
      const changes = await refresh(repo);
      if (changes && !changes.conflictCount && (reset ? !changes.bisect : !changes.operation)) {
        if (!reset) await recordOperationUndo(repo, before, changes, action, true);
        return writeResult(action, "ok", "", changes);
      }
      return writeResult(action, "unknown",
        `The ${action} result is unknown. Git may still be running; check the repository before trying again.`, changes);
    }
    const changes = await refresh(repo);
    if (!reset) await recordOperationUndo(repo, before, changes, action, result.code === 0);
    if (changes?.conflictCount && (!before.conflictCount || operationKey(before.operation) !== operationKey(changes.operation))) {
      return writeResult(action, "conflict", gitMessage(result), changes, result.stderr);
    }
    if (result.code === 0) return writeResult(action, "ok", "", changes);
    const kind = before.operation?.name;
    if (action === "continue" && !before.stagedCount && changes && !changes.conflictCount &&
        operationKey(before.operation) === operationKey(changes.operation) &&
        ((kind === "am" && result.code === 128) || (kind === "cherry-pick" && result.code === 1))) {
      return writeResult(action, "empty", "Nothing left to commit. Use Skip to move past this step.", changes, result.stderr);
    }
    return writeResult(action, "git-error", gitMessage(result), changes, result.stderr);
  });
}

// Exported for stashes.js, whose writes carry paths from the same status
// records and need the same shape check before they reach Git. A leading
// drive letter ("C:...") only names an absolute path on Windows; on macOS
// "a:b.txt" is a plain file name. Without a platform answer the rule stays on.
function drivePaths() {
  try { return window()?.platform !== "macos"; } catch { return true; }
}

export function validPath(path) {
  return typeof path === "string" && path.length > 0 && !path.includes("\0")
    && !path.startsWith("/") && !(/^[A-Za-z]:/.test(path) && drivePaths())
    && path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

// ---- amend prefill ----------------------------------------------------------

function splitCommitMessage(raw) {
  const [first, ...rest] = raw.replace(/\r\n/g, "\n").split("\n");
  const body = rest.join("\n").replace(/^\n+|\n+$/g, "");
  return { subject: first.trim(), body: body.trim() ? body : "" };
}

/** HEAD's commit message, split the way the commit form draws it, or null in
 *  an unborn repository. One read, cached by the caller until HEAD moves. */
export async function headCommitMessage(repo, { raw = false } = {}) {
  const root = rootOf(repo);
  const result = await git(root, [...READ, "-c", "core.warnAmbiguousRefs=false", "log", "-1", "--format=%B", repo.head || "HEAD", "--"]);
  if (result.code !== 0) return null;
  if (raw) return result.stdout.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  return splitCommitMessage(result.stdout);
}

/** Up to eight recent messages from the captured HEAD's first-parent history. */
export async function recentCommitMessages(repo) {
  if (!repo.head) return [];
  const result = await git(rootOf(repo), [...READ, "-c", "core.warnAmbiguousRefs=false", "log", "--first-parent", "-8", "-z", "--format=%B", repo.head, "--"]);
  if (result.code !== 0) throw new Error(gitMessage(result));
  return result.stdout.split("\0").map(splitCommitMessage).filter(({ subject, body }) => subject || body);
}

export async function recentFixupTargets(repo) {
  if (!repo.head) return [];
  const result = await git(rootOf(repo), [...READ, "log", "--first-parent", "-8", "-z", "--format=%H%x00%s", repo.head, "--"]);
  if (result.code !== 0) throw new Error(gitMessage(result));
  const fields = result.stdout.split("\0");
  const commits = [];
  for (let i = 0; i + 1 < fields.length; i += 2) commits.push({ oid: fields[i], subject: fields[i + 1] });
  return commits;
}

// ---- working-copy fingerprints ---------------------------------------------

/** Calls `read` with the paths in groups that fit a Windows command line. */
export async function inPathGroups(paths, read) {
  for (let i = 0; i < paths.length;) {
    const group = [];
    for (let size = 0; i < paths.length && (!group.length || size + paths[i].length * 4 + 3 < 20_000); i++) {
      size += paths[i].length * 4 + 3;
      group.push(paths[i]);
    }
    await read(group);
  }
}

// Names the filesystem may take for one another, going by case and by the
// composed or decomposed form of an accent. Matches are checked on disk.
const foldName = (name) => name.normalize("NFC").toUpperCase().toLowerCase();

// Every folder is listed once, in one process for the whole group. `ls -p`
// marks real folders with a slash and leaves links alone. A folder's heading
// is its "./" path and a colon, which no entry can look like. The last line
// proves that the output is complete. Settings that color or quote names are
// unset, not empty: some systems only look whether they are there. Git
// supplies ls on Windows as well.
async function listFolders(repo, folders) {
  const command = 'alias.gitstave-file-paths=!f() { unset CLICOLOR CLICOLOR_FORCE COLORTERM LS_COLORS QUOTING_STYLE; '
    + 'LC_ALL=C ls -1Ap -- "$@" 2>/dev/null; echo //; }; f';
  const listings = new Map();
  await inPathGroups(["./.", ...folders], async (group) => {
    const result = await git(rootOf(repo), [...READ, "-c", command, "gitstave-file-paths", "./.", ...group]);
    if (result.code !== 0) throw new Error(gitMessage(result));
    const lines = result.stdout.split("\n");
    if (lines.pop() !== "" || lines.pop() !== "//") throw new Error("Could not list the folders to write.");
    let listing = null;
    for (const line of lines) {
      if (line.startsWith("./") && line.endsWith(":")) {
        listing = { names: new Map(), folded: new Map() };
        listings.set(line.slice(0, -1), listing);
      } else if (listing && line) {
        const isFolder = line.endsWith("/");
        const name = isFolder ? line.slice(0, -1) : line;
        listing.names.set(name, isFolder);
        listing.folded.set(foldName(name), name);
      }
    }
  });
  if (!listings.has("./.")) throw new Error("Could not list the worktree.");
  return listings;
}

/** What is on disk at each path, following neither links nor the spelling:
 *  { path, kind, at } with `at` spelled as on disk. "file" is a file or link
 *  at the path, "folder" a folder there, "parent" a file or link in place of
 *  one of its parent folders. `nested` tells that a folder above it, below the
 *  root, is a repository of its own. Paths with nothing on disk are left out,
 *  in a folder that cannot be listed as well. */
async function worktreeLayout(repo, paths) {
  if (!paths.length) return [];
  if (!paths.every(validPath)) throw new Error("Invalid working-copy path.");
  // A line break cannot be told apart in the listing, so refuse the check
  // and name the file (only macOS can hold such a name).
  const broken = paths.find((path) => path.includes("\n"));
  if (broken !== undefined) {
    throw new Error(`${JSON.stringify(broken)} has a line break in its name, so Gitstave cannot check it on disk. Use Git in a terminal for this file.`);
  }
  const folders = new Set();
  for (const path of paths) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const folder = "./" + path.slice(0, slash);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  const listings = await listFolders(repo, [...folders]);
  const found = [], uncertain = [];
  for (const path of paths) {
    const parts = path.split("/");
    let at = "", asked = ".", folded = false, nested = false;
    for (let i = 0; i < parts.length; i++) {
      const listing = listings.get(i ? asked : "./.");
      if (!listing) {
        // Unlistable, or seen through a name that only folds to this one on
        // a filesystem that keeps the two apart.
        uncertain.push({ asked: asked + "/" + parts[i], unlisted: at });
        break;
      }
      nested ||= i > 0 && listing.folded.has(".git");
      let name = parts[i];
      if (!listing.names.has(name)) {
        name = listing.folded.get(foldName(name));
        if (name === undefined) break;
        folded = true;
      }
      const isFolder = listing.names.get(name);
      // Git composes the names it reads from disk, so those are the same.
      if (name.normalize("NFC") === parts[i].normalize("NFC")) name = parts[i];
      at += (i ? "/" : "") + name;
      asked += "/" + parts[i];
      const last = i === parts.length - 1;
      if (isFolder && !last) continue;
      const item = { path, kind: !last ? "parent" : isFolder ? "folder" : "file", at, nested };
      if (folded) uncertain.push({ item, asked });
      else found.push(item);
      break;
    }
  }
  // Whether the path as spelled reaches that file is up to the filesystem.
  const command = 'alias.gitstave-present=!f() { for p do '
    + 'if test -e "$p" || test -L "$p"; then echo 1; else echo 0; fi; done; }; f';
  const present = new Set();
  await inPathGroups([...new Set(uncertain.map(({ asked }) => asked))], async (group) => {
    const result = await git(rootOf(repo), [...READ, "-c", command, "gitstave-present", ...group]);
    const answers = result.stdout.trim().split("\n");
    if (result.code !== 0 || answers.length !== group.length) throw new Error(gitMessage(result));
    group.forEach((path, i) => { if (answers[i] === "1") present.add(path); });
  });
  for (const { item, asked, unlisted } of uncertain) {
    if (!present.has(asked)) continue;
    if (!item) throw new Error(`Could not list ${unlisted}.`);
    found.push(item);
  }
  return found;
}

/** Where the filesystem does not have room for these paths as files:
 *  { kind: "parent" | "folder", at, path } for a parent that is a file or
 *  link, or a path that is now a folder. Looks from the root down without
 *  following links: an obstruction can be ignored or absent from the status. */
export async function worktreeObstructions(repo, paths) {
  return (await worktreeLayout(repo, paths)).filter(({ kind }) => kind !== "file");
}

/** Why a Git command must not write these paths as individual files, or null.
 *  Checked right before each such command. A failed check is a reason too,
 *  so it never escapes a write. A file spelled differently on disk is the
 *  path's own unless the index, or the untracked files, hold it by its name.
 *  `anyName` skips that check, for a caller that asks about such a file. */
export async function worktreePathProblem(repo, paths, { anyName = false } = {}) {
  try {
    const layout = await worktreeLayout(repo, paths);
    const first = layout.find(({ kind }) => kind !== "file");
    if (first) {
      return first.kind === "parent"
        ? `The parent ${first.at} of ${first.path} is not a real folder. Review the path again.`
        : `${first.path} is now a folder. Review the path again.`;
    }
    const renamed = anyName ? [] : layout.filter(({ path, at }) => path !== at).map(({ at }) => at);
    const foreign = await firstListed(repo, ["--cached", "--others"], renamed, (path) => renamed.includes(path));
    return foreign ? `${foreign} on disk is a different file of the same name. Move it away first.` : null;
  } catch (error) {
    return error?.message || "Could not check the selected paths.";
  }
}

/** The first path of `git ls-files <flags> -- <paths>` that passes the test. */
async function firstListed(repo, flags, paths, test) {
  let first = null;
  await inPathGroups([...new Set(paths)], async (group) => {
    if (first) return;
    const found = await git(rootOf(repo), [...READ, LITERAL, "ls-files", ...flags, "-z", "--", ...group]);
    if (found.code !== 0) throw new Error(gitMessage(found));
    first = found.stdout.split("\0").find((path) => path && test(path)) ?? null;
  });
  return first;
}

/** The first of these folders that is a repository of its own, or else the
 *  first one below them that Git lists as a folder. */
async function firstNested(repo, folders) {
  if (!folders.length) return null;
  const listings = await listFolders(repo, folders.map((folder) => "./" + folder));
  return folders.find((folder) => listings.get("./" + folder)?.folded.has(".git"))
    ?? firstListed(repo, ["--others"], folders, (path) => path.endsWith("/"));
}

/** The first of these files on disk ({ path, mode, oid }) that differs from
 *  its blob, as it is or as Git would check it out, or null. With `clean` a
 *  file that Git would store as that blob counts as the same too. */
async function firstDifferent(repo, files, clean) {
  const root = rootOf(repo);
  const state = await worktreeState(repo, files.map(({ path }) => path));
  const now = ({ path }) => state[path]?.replace(/^executable:/, "") ?? "";
  // A link is the same only as a link. Without links Git writes its text.
  let rest = files.filter((file) => now(file) !== file.oid && !(file.mode === "120000" && now(file) === "link:" + file.oid));
  const other = rest.find((file) => !file.mode.startsWith("100") || !/^[0-9a-f]+$/.test(now(file)));
  if (other) return other.path;
  // Git reads the names itself, so nothing rewrites them on the way.
  const cleaned = new Map();
  if (clean) {
    const command = 'alias.gitstave-clean=!f() { printf "%s\\n" "$@" | git hash-object --stdin-paths; }; f';
    await inPathGroups(rest.map(({ path }) => path), async (group) => {
      const result = await git(root, [...READ, "-c", command, "gitstave-clean", ...group]);
      const hashes = result.stdout.trim().split("\n");
      if (result.code !== 0 || hashes.length !== group.length) throw new Error(gitMessage(result));
      group.forEach((path, i) => cleaned.set(path, hashes[i]));
    });
    rest = rest.filter(({ path, oid }) => cleaned.get(path) !== oid);
  }
  // A blob that cannot be read ends in its name, so it equals no file.
  const command = 'alias.gitstave-checked-out=!f() { '
    + '{ MSYS2_ARG_CONV_EXCL=--path= git cat-file --filters "--path=$1" "$2" || printf %s "$2"; } '
    + '| git hash-object --stdin; }; f';
  for (const file of rest) {
    const result = await git(root, [...READ, "-c", command, "gitstave-checked-out", file.path, file.oid]);
    if (result.code !== 0) throw new Error(gitMessage(result));
    if (result.stdout.trim() !== now(file)) return file.path;
  }
  return null;
}

/** Why a command that resets every tracked file must not run, or null: an
 *  assume-unchanged file with edits, which Git hides and would wipe. Files
 *  marked skip-worktree it leaves alone, so those are fine. One process when
 *  nothing is marked. `what` starts the sentence. */
export async function hiddenEditProblem(repo, what) {
  try {
    const listed = async (args) => {
      const result = await git(rootOf(repo), [...READ, LITERAL, "ls-files", "-z", ...args]);
      if (result.code !== 0) throw new Error(gitMessage(result));
      return result.stdout.split("\0").filter(Boolean);
    };
    const marked = (await listed(["-v"])).filter((line) => line.startsWith("h ")).map((line) => line.slice(2));
    if (!marked.length) return null;
    const files = [];
    await inPathGroups(marked, async (group) => {
      for (const line of await listed(["-s", "--", ...group])) {
        const [mode, oid] = line.split(" ");
        // A reset does not enter submodules.
        if (mode !== "160000") files.push({ path: line.slice(line.indexOf("\t") + 1), mode, oid });
      }
    });
    const onDisk = new Set((await worktreeLayout(repo, files.map(({ path }) => path)))
      .filter(({ kind }) => kind === "file").map(({ path }) => path));
    const different = files.find(({ path }) => !onDisk.has(path))?.path ?? await firstDifferent(repo, files, true);
    return different
      ? `${what} would discard the edits of ${different}, which is marked assume-unchanged. Clear the mark or undo the edits first.` : null;
  } catch (error) {
    return error?.message || "Could not check the assume-unchanged files.";
  }
}

/** Why a stash must not be applied, or null: the first file that applying it
 *  would replace and Git does not protect. That is an ignored file at a path,
 *  in a folder of that name or in place of a parent, however it is spelled on
 *  disk, and anything the index does not hold below a nested repository. A
 *  file that already is what Git would write may stay, and so may the folder
 *  of a submodule. Called in the queue right before the command. */
export async function applyProblem(repo, oid) {
  try {
    const diff = await git(rootOf(repo), [...READ, "diff", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--diff-filter=d", "-z",
      `${oid}^1`, oid, "--"]);
    if (diff.code !== 0) throw new Error(gitMessage(diff));
    const written = new Map(), fields = diff.stdout.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [, mode, , blob] = fields[i].split(" ");
      written.set(fields[i + 1], { mode, oid: blob });
    }
    const places = (await worktreeLayout(repo, [...written.keys()]))
      .filter(({ path, kind }) => kind !== "folder" || written.get(path).mode !== "160000");
    const files = new Map(places.filter(({ kind }) => kind === "file").map((place) => [place.at, place]));
    // Files go by their content; whatever else is listed is in the way.
    const suspects = new Set();
    let covered = await firstListed(repo, ["--others", "--ignored", "--exclude-standard"],
      places.flatMap(({ path, kind, at }) => kind === "parent" ? [at] : [path, at]), (found) => {
        if (files.has(found)) suspects.add(found);
        return !files.has(found);
      });
    covered ??= await firstNested(repo, places.filter(({ kind }) => kind === "folder").map(({ at }) => at));
    // Git lists nothing inside a nested repository.
    const nested = [...new Set(places.filter((place) => place.nested).map(({ at }) => at))];
    const held = new Set();
    if (!covered) await firstListed(repo, ["--cached"], nested, (found) => { held.add(found); return false; });
    for (const at of nested) {
      if (held.has(at)) continue;
      if (files.has(at)) suspects.add(at);
      else covered ??= at;
    }
    covered ??= await firstDifferent(repo, [...suspects].map((at) => ({ ...written.get(files.get(at).path), path: at })), false);
    return covered ? `Applying this stash would overwrite ${covered}, which Git does not protect. Move it away first.` : null;
  } catch (error) {
    return error?.message || "Could not check the files to write.";
  }
}

/** Stashing restores the paths of these rows, and Git then deletes whatever
 *  took their place, ignored files included. Only files of the rows, all of
 *  which the stash saves, may be there. Returns the first other one. */
export async function unsavedInTheWay(repo, rows) {
  const selected = new Set(rows.flatMap((row) => [row.path, row.origPath].filter(Boolean)));
  const restored = new Set(rows.filter((row) => !row.untracked).flatMap((row) => [row.path, row.origPath].filter(Boolean)));
  const found = await worktreeObstructions(repo, [...restored]);
  const parent = found.find(({ kind, at }) => kind === "parent" && !selected.has(at));
  if (parent) return parent.at;
  // A nested repository is listed as its folder, and no stash holds its files.
  const folders = found.filter(({ kind }) => kind === "folder").map(({ at }) => at);
  return await firstNested(repo, folders) ?? firstListed(repo, ["--others"], folders, (path) => !selected.has(path));
}

/** The current content digest of each path's working-copy file, by path:
 *  a blob id, or null when the file is absent from disk. The discard
 *  confirmation captures these, and the write refuses as stale when they no
 *  longer match - catching same-status edits the review token cannot see. */
export async function worktreeState(repo, paths) {
  const root = rootOf(repo);
  const all = [...new Set(paths)];
  if (!all.every(validPath)) throw new Error("Invalid working-copy path.");
  const state = Object.create(null);
  // Git supplies a POSIX shell on Windows as well. Paths are positional
  // arguments, never interpolated into the script. Distinguish a link's
  // target text from regular-file bytes, and a missing file from a read error.
  // The files are hashed together, by one process for the whole group. Their
  // names start with "./", or MSYS takes k=/y and -e/f for paths of its own.
  const command = 'alias.gitstave-state=!f() { for p do shift; '
    + 'if test -L "$p"; then link=$(readlink "./$p" && printf .) || exit 1; '
    + 'printf "link:"; printf %s "$link" | git hash-object --stdin || exit 1; '
    + 'elif test -f "$p"; then set -- "$@" "./$p"; if test -x "$p"; then echo executable:; else echo file; fi; '
    + 'elif test -e "$p"; then exit 1; else echo missing; fi; done; '
    + 'echo; test $# -eq 0 || git hash-object --no-filters -- "$@"; }; f';
  await inPathGroups(all, async (list) => {
    const check = await git(root, ["-c", command, "gitstave-state", ...list]);
    const [kinds, hashes] = check.stdout.split("\n\n").map((part) => part.split("\n").filter(Boolean));
    const files = kinds?.filter((kind) => kind === "file" || kind === "executable:").length;
    if (check.code !== 0 || list.length !== kinds.length || hashes?.length !== files) {
      throw new Error("Could not fingerprint the selected files.");
    }
    let next = 0;
    list.forEach((p, i) => {
      const kind = kinds[i];
      state[p] = kind === "missing" ? null : kind === "file" ? hashes[next++]
        : kind === "executable:" ? kind + hashes[next++] : kind;
    });
  });
  return state;
}

// ---- ignore rules -----------------------------------------------------------

// One anchored, escaped literal rule for a repo-relative path: a leading "/"
// pins it to the root, and every character Git's ignore patterns give a
// meaning to is escaped so the rule matches exactly this path and nothing
// else. A path a single rule cannot describe (it contains a newline, so no
// line of an ignore file can hold it) returns null and the caller reports it.
export function ignoreRule(path) {
  if (typeof path !== "string" || !path || path.includes("\0") || /[\r\n]/.test(path)) return null;
  let rule = "";
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if ("\\*?[]".includes(ch)) rule += `\\${ch}`;
    else if ((ch === "#" || ch === "!") && (i === 0 || path[i - 1] === "/")) rule += `\\${ch}`;
    // Git trims a trailing space unless it is escaped; interior spaces are
    // already literal. Only the path's final character can be trailing.
    else if (ch === " " && i === path.length - 1) rule += "\\ ";
    else rule += ch;
  }
  return `/${rule}`;
}

export class PathListError extends Error {}

/** Runs a Git command on these paths, or returns null once it is not current.
 *  Paths that cannot fit in a Windows command line go through a file, so it
 *  stays one index write. The list uses the same grant as hunk files. Only a
 *  PathListError means that Git never started. */
export async function gitWithPaths(root, args, paths, current) {
  const bytes = paths.reduce((size, path) => size + path.length * 4 + 3, 0);
  // Writing the index runs the post-index-change hook.
  const options = { timeout: HOOK_TIMEOUT_MS };
  if (bytes < 24_000) return current() ? git(root, [...args, "--", ...paths], options) : null;
  if (!PATCH_DIR) throw new PathListError("The app home could not be resolved for the path list.");
  const name = `gitstave-paths-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const file = `${PATCH_DIR}/${name}`;
  try {
    try {
      await mkdir(PATCH_DIR, { recursive: true });
      await writeFile(file, paths.join("\0") + "\0", "utf8");
    } catch (error) {
      throw new PathListError(error?.message ?? "Could not write the path list.");
    }
    return current() ? await git(root, [...args, `--pathspec-from-file=${file}`, "--pathspec-file-nul"], options) : null;
  } finally {
    try { await unlink(file); } catch {}
  }
}

// Literal Git pathspecs still recurse into directories. True if a selected
// path was replaced by a folder holding rows that are not selected.
function folderInPlace(paths, rows) {
  const targets = new Set(paths);
  for (const { path } of rows) {
    if (targets.has(path)) continue;
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (targets.has(path.slice(0, slash))) return true;
    }
  }
  return false;
}

/**
 * Stages, unstages, discards, ignores or commits. Serialized per worktree;
 * guards against a changed HEAD/index/content or a worktree switch; refuses
 * commits during an operation or with conflicts. Always returns fresh Changes
 * when it can.
 * @param {{root: string, gitDir: string}} repo
 * @param {object|null} reviewed the review token from readChanges
 * @param {"stage"|"unstage"|"discard"|"ignore"|"commit"} action
 * @param {Array<object|string>} entries selected rows (or their keys)
 * @param {string} message commit message
 * @param {boolean|(() => boolean)} [isCurrent] false once the worktree is no longer shown
 * @param {{amend?: boolean, all?: boolean, skipHooks?: boolean, signOff?: boolean, newBranch?: string, fixup?: string, push?: object, expected?: object|null}} [opts]
 *   all stages the supplied unstaged rows before committing. newBranch and
 *   fixup select a new branch or a full fixup target OID. The remote writer's
 *   push check and reservation run inside the queue. expected carries
 *   the working-copy digests a discard confirmation captured.
 * @returns {Promise<object>} WriteResult, as documented above.
 */
export async function writeChanges(repo, reviewed, action, entries, message, isCurrent, opts = {}) {
  const root = rootOf(repo);
  gitDirOf(repo);
  const act = String(action ?? "");
  const current = currentCheck(isCurrent);
  const keys = entryKeys(entries);
  const amend = Boolean(opts.amend);
  const all = Boolean(opts.all);
  const { newBranch, fixup, push } = opts;
  const flags = [amend && "--amend", opts.skipHooks && "--no-verify", opts.signOff && "--signoff"].filter(Boolean);
  const expected = opts.expected ?? null;

  const write = () => enqueue(queueKey(repo), async () => {
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", null);
    }
    if (act !== "stage" && act !== "unstage" && act !== "commit" && act !== "discard" && act !== "ignore") {
      return writeResult(act, "invalid", "Unknown change action.", null);
    }

    let before;
    try {
      before = await readChanges(repo);
    } catch (error) {
      return writeResult(act, "git-error", error?.message ?? "Could not read the repository.", null);
    }

    const stale = staleReason(repo, reviewed, before, act === "commit" && !all ? [] : keys);
    if (stale) return writeResult(act, "stale", stale, before);

    if (act === "commit") {
      if (before.operation) {
        return writeResult(act, "operation", `Finish ${before.operation.label} before committing.`, before);
      }
      if (before.conflictCount > 0) {
        const count = before.conflictCount;
        return writeResult(act, "conflict", `${count} unresolved conflict${count === 1 ? "" : "s"} must be resolved before committing.`, before);
      }
      if (amend && before.head === null) {
        return writeResult(act, "unborn", "An unborn worktree has no commit to amend.", before);
      }
      if (all && amend) return writeResult(act, "invalid", "Choose one commit mode.", before);
      if (newBranch != null && (typeof newBranch !== "string" || !newBranch || /^-|^@\{|\0/.test(newBranch)
        || amend || all || fixup || push)) {
        return writeResult(act, "invalid", "Enter a valid new branch name.", before);
      }
      if (fixup && (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(fixup) || amend || all || push)) {
        return writeResult(act, "invalid", "Choose a recent commit to fix up.", before);
      }
      if (before.branch !== repo.branch || ((newBranch || fixup) && before.head !== repo.head)) {
        return writeResult(act, "stale", "The branch or HEAD changed. Review the commit again.", before);
      }
      if (all && !Array.isArray(reviewed?.keys)) {
        return writeResult(act, "invalid", "Commit all needs reviewed changes.", before);
      }
      if (before.stagedCount === 0 && !amend && !(all && keys.length)) {
        return writeResult(act, "nothing", "There are no staged files to commit.", before);
      }
      const text = typeof message === "string" ? message : "";
      if (!fixup && !text.trim()) return writeResult(act, "empty", "Enter a commit message.", before);
      if (text.includes("\0")) return writeResult(act, "invalid", "The commit message cannot contain NUL.", before);
      if (push) {
        const refused = await push.check(before);
        if (refused) return refused;
      }
      if (!current()) {
        return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
      }
      let stagedMessage = all ? " The files remain staged." : "";
      if (newBranch) {
        let switched;
        try {
          switched = await git(root, ["switch", "--no-track", "-c", newBranch], { timeout: HOOK_TIMEOUT_MS });
        } catch {
          return writeResult(act, "unknown",
            "The branch switch result is unknown. Git may still be running; check the repository before trying again.",
            await refresh(repo));
        }
        if (switched.code !== 0) return writeResult(act, "git-error", gitMessage(switched), await refresh(repo), switched.stderr);
        stagedMessage = ` Switched to ${newBranch}. The files remain staged.`;
        const afterSwitch = await refresh(repo);
        if (!afterSwitch) return writeResult(act, "git-error", "Could not read the worktree." + stagedMessage, null);
        const moved = staleReason(repo, reviewed ?? before.review, afterSwitch, []);
        if (moved || afterSwitch.branch !== newBranch) {
          return writeResult(act, "stale", (moved || "The branch changed before committing.") + stagedMessage, afterSwitch);
        }
        before = afterSwitch;
        if (!current()) return writeResult(act, "cancelled", "The worktree is no longer selected." + stagedMessage, before);
      }
      if (all && keys.length) {
        const selected = new Set(keys);
        const rows = before.groups.unstaged.filter((entry) => selected.has(entry.key));
        const renames = before.review.unstagedRenames;
        const paths = [...new Set(rows.flatMap(({ key, path }) => renames[key] ? [path, renames[key]] : [path]))];
        const reviewedKeys = new Set(reviewed?.keys ?? []);
        if (rows.length !== selected.size || keys.some((key) => !reviewedKeys.has(key))
          || paths.some((path) => !validPath(path))) {
          return writeResult(act, "invalid", "Commit all needs reviewed unstaged files.", before);
        }
        if (rows.some(({ key }) => reviewed.unstagedRenames?.[key] !== renames[key])) {
          return writeResult(act, "stale", "A selected rename changed. Review the changes again.", before);
        }
        if (folderInPlace(paths, before.groups.unstaged)) {
          return writeResult(act, "stale", "A reviewed file is now a folder. Review the changes again.", before);
        }
        let staged;
        try {
          staged = await gitWithPaths(root, [...WRITE, LITERAL, "add", "-A"], paths, current);
        } catch (error) {
          if (error instanceof PathListError) return writeResult(act, "git-error", error.message, await refresh(repo));
          return writeResult(act, "unknown",
            "The staging result is unknown. Git may still be running; check the repository before trying again.",
            await refresh(repo));
        }
        if (!staged) return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
        if (staged.code !== 0) {
          return writeResult(act, "git-error", gitMessage(staged), await refresh(repo), staged.stderr);
        }
        const stagedChanges = await refresh(repo);
        if (!stagedChanges) return writeResult(act, "git-error", "Could not read the worktree." + stagedMessage, null);
        if (stagedChanges.branch !== before.branch || stagedChanges.head !== before.head) {
          return writeResult(act, "stale", "The branch or HEAD changed. Review the commit again." + stagedMessage, stagedChanges);
        }
        if (push) {
          const refused = await push.check(stagedChanges);
          if (refused) return { ...refused, message: refused.message + stagedMessage, changes: stagedChanges };
        }
        if (!current()) {
          return writeResult(act, "cancelled", "The worktree is no longer the selected one." + stagedMessage, await refresh(repo));
        }
      }
      // `--amend` with an empty index rewrites only the message: the tree
      // comes back identical, so no staged files are required for it.
      // Hooks run here (pre-commit, commit-msg, post-commit, signing), so the
      // host's maximum timeout applies.
      let commit;
      try {
        const args = ["--no-pager", ...(push ? ["-c", "core.abbrev=no"] : []), "commit", ...flags];
        if (fixup) args.push(`--fixup=${fixup}`);
        else args.push("-m", text);
        commit = await git(root, args,
          { timeout: HOOK_TIMEOUT_MS });
      } catch {
        // The host rejected the command - a timeout while a hook still runs,
        // or the program could not start. The commit may have been made
        // anyway, and Git may still be running: the fresh repository decides
        // what is reported, never a plain failure, and with its own code so
        // no caller retries it by itself.
        const changes = await refresh(repo);
        if (changes && changes.branch === before.branch && (changes.head ?? null) !== (before.head ?? null)) {
          await recordHeadUndo(repo, amend ? "amend" : "commit", before, changes);
          push?.reserve(null, changes);
          return writeResult(act, "ok", amend ? "Amended HEAD." : "", changes);
        }
        return writeResult(act, "unknown",
          "The commit result is unknown. Git may still be running; check the repository before trying again."
            + (all && changes?.stagedCount ? stagedMessage : ""),
          changes);
      }
      const changes = await refresh(repo);
      if (commit.code === 0) {
        await recordHeadUndo(repo, amend ? "amend" : "commit", before, changes);
        push?.reserve(commit, changes);
        return writeResult(act, "ok", amend ? "Amended HEAD." : "", changes);
      }
      return writeResult(act, "commit-failed", gitMessage(commit) + (!changes || changes.stagedCount ? stagedMessage : ""), changes, commit.stderr);
    }

    if (act === "discard") {
      // Every acted-on row must be an unstaged one: tracked rows restore from
      // the index, untracked rows are deleted by name. Staged rows are not
      // eligible (unstage first), and conflicts and submodules need their own
      // handling, so a selection holding any of those is refused whole.
      if (!keys.length) return writeResult(act, "nothing", "Nothing to discard.", before);
      const targets = [];
      for (const key of keys) {
        const entry = before.entries.find((candidate) => candidate.key === key);
        if (!entry) continue;
        if (entry.group !== "unstaged") continue;
        if (entry.submodule) continue;
        targets.push(entry);
      }
      if (targets.length !== keys.length) {
        return writeResult(act, "invalid",
          "Every selected row must be an unstaged file. Unstage staged edits first; conflicts and submodules need their own handling.",
          before);
      }
      const paths = [];
      const untracked = [];
      for (const entry of targets) {
        if (!validPath(entry.path)) {
          return writeResult(act, "invalid", "A selected path is not a repository-relative path.", before);
        }
        if (entry.untracked) untracked.push(entry.path);
        else if (!paths.includes(entry.path)) paths.push(entry.path);
      }
      // The content recheck: whatever the confirmation captured must still be
      // what is on disk, including edits that leave the status letter alone.
      if (!expected || [...paths, ...untracked].some(path => !Object.prototype.hasOwnProperty.call(expected, path))) {
        return writeResult(act, "stale", "Review every working copy before discarding.", before);
      }
      const allPaths = [...paths, ...untracked];
      try {
        const problem = await worktreePathProblem(repo, allPaths);
        if (problem) return writeResult(act, "stale", problem, before);
        const now = await worktreeState(repo, allPaths);
        for (const path of allPaths) {
          const want = expected[path];
          const have = Object.prototype.hasOwnProperty.call(now, path) ? now[path] : undefined;
          if ((want ?? null) !== (have ?? null)) {
            return writeResult(act, "stale", `${path} changed since the discard was confirmed. Review it again.`, before);
          }
        }
      } catch (error) {
        return writeResult(act, "git-error", error?.message ?? "Could not check the selected paths.", before);
      }
      if (!paths.length && !untracked.length) {
        return writeResult(act, "nothing", "Nothing to discard.", before);
      }
      if (!current()) {
        return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
      }
      const results = [];
      // Tracked unstaged rows go back to their index content; the index and
      // the staged side are never touched by a worktree-only restore.
      if (paths.length) {
        const problem = await worktreePathProblem(repo, paths);
        if (problem) return writeResult(act, "stale", problem, before);
        if (!current()) return writeResult(act, "cancelled", "The selected worktree changed.", before);
        try {
          const restored = await gitWithPaths(root, [...WRITE, LITERAL, "restore", "--worktree"], paths, current);
          if (!restored) return writeResult(act, "cancelled", "The selected worktree changed.", before);
          results.push(restored);
        } catch (error) {
          if (error instanceof PathListError) return writeResult(act, "git-error", error.message, before);
          return writeResult(act, "unknown", "The restore result is unknown. Git may still be running.", await refresh(repo));
        }
      }
      // An untracked row's discard is the file's deletion, by name.
      if (untracked.length && results.every(r => r.code === 0)) {
        const problem = await worktreePathProblem(repo, untracked);
        if (problem) return writeResult(act, "stale", problem, await refresh(repo));
        if (!current()) return writeResult(act, "cancelled", "The selected worktree changed.", await refresh(repo));
        try {
          // Clean takes no path list from a file.
          await inPathGroups(untracked, async (group) => {
            if (results.some(({ code }) => code !== 0)) return;
            results.push(await git(root, [...READ, LITERAL, "clean", "-f", "--", ...group], { timeout: HOOK_TIMEOUT_MS }));
          });
        } catch {
          return writeResult(act, "unknown", "The discard result is unknown. Git may still be running.", await refresh(repo));
        }
      }
      const failed = results.find((result) => result.code !== 0);
      const changes = await refresh(repo);
      if (failed) return writeResult(act, "git-error", gitMessage(failed), changes, failed.stderr);
      const said = [];
      if (paths.length) said.push(`restored ${paths.length} tracked file${paths.length === 1 ? "" : "s"} from the index`);
      if (untracked.length) said.push(`deleted ${untracked.length} untracked file${untracked.length === 1 ? "" : "s"}`);
      return writeResult(act, "ok", `Discarded: ${said.join("; ")}.`, changes);
    }

    if (act === "ignore") {
      return writeIgnores(repo, act, before, keys, current);
    }

    // Stage and unstage act only on rows that still exist with the same side.
    if (!keys.length) return writeResult(act, "nothing", `Nothing to ${act}.`, before);
    const targets = [];
    for (const key of keys) {
      const entry = before.entries.find((candidate) => candidate.key === key);
      if (!entry) continue;
      const applicable = act === "stage"
        ? entry.group === "unstaged" || entry.group === "conflict"
        : entry.group === "staged" || entry.group === "conflict";
      if (applicable) targets.push(entry);
    }
    if (!targets.length) return writeResult(act, "nothing", `Nothing to ${act}.`, before);

    const paths = [];
    for (const entry of targets) {
      const paired = act === "stage" ? before.review.unstagedRenames[entry.key] : undefined;
      if (act === "stage" && reviewed && reviewed.unstagedRenames?.[entry.key] !== paired) {
        return writeResult(act, "stale", "A selected rename changed. Review the changes again.", before);
      }
      for (const path of paired ? [entry.path, paired] : pathsOf(entry)) {
        if (!validPath(path)) {
          return writeResult(act, "invalid", "A selected path is not a repository-relative path.", before);
        }
        if (!paths.includes(path)) paths.push(path);
      }
    }
    if (!paths.length) return writeResult(act, "invalid", "No path to act on.", before);
    if (folderInPlace(paths, before.entries.filter(({ group }) => group === "conflict" || (group === "staged") === (act === "unstage")))) {
      return writeResult(act, "stale", "A reviewed file is now a folder. Review the changes again.", before);
    }

    let args;
    if (act === "stage") {
      // -A also records deletions and picks up untracked files, but only
      // for the paths after --.
      args = [...WRITE, LITERAL, "add", "-A"];
    } else if (before.head === null) {
      // Before the first commit there is no HEAD to reset to. Removing the
      // index entries leaves the working files exactly as they are; -f also
      // allows the working copy to differ from what was staged.
      args = [...WRITE, LITERAL, "rm", "--cached", "-q", "-f"];
    } else {
      // Index only: reset never touches the working tree, and it also clears
      // unmerged entries and intent-to-add entries.
      args = [...WRITE, LITERAL, "reset", "-q", "HEAD"];
    }

    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
    }
    let result;
    try {
      result = await gitWithPaths(root, args, paths, current);
    } catch (error) {
      if (error instanceof PathListError) return writeResult(act, "git-error", error.message, before);
      return writeResult(act, "unknown", `The ${act} result is unknown. Git may still be running.`, await refresh(repo));
    }
    if (!result) return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
    const changes = await refresh(repo);
    if (result.code === 0) return writeResult(act, "ok", "", changes);
    return writeResult(act, "git-error", gitMessage(result), changes, result.stderr);
  });
  const common = commonQueueKey(repo);
  return newBranch && act === "commit" && common !== queueKey(repo) ? enqueue(common, write) : write();
}

// ---- commit actions ----------------------------------------------------------
//
// The History row menu's writes: branch, tag, merge, reset, cherry-pick
// and revert. They ride the same per-worktree queue as stage and
// commit, and recheck the worktree, HEAD and the source ref against the state
// the menu captured before touching Git, so a moved ref or a row opened on a
// stale HEAD is refused instead of written.

// git check-ref-format's rules, enough to refuse the names the UI should
// never hand to `git branch`/`git tag` as an argument-shaped option.
function validRefName(name) {
  return typeof name === "string" && name.length > 0 && !name.startsWith("-")
    && !name.includes("\0") && !/[\x00-\x20\x7f~^:?*\[\\]/.test(name)
    && !name.includes("..") && !name.includes("@{") && !name.endsWith("/")
    && !name.endsWith(".") && !name.endsWith(".lock") && !name.startsWith("/")
    && name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

const RESET_MODES = new Set(["soft", "mixed", "hard"]);

/**
 * One commit action from the History row menu, serialized with stage, unstage
 * and commit on the same queue. `plan` is the state the menu captured:
 *   { sha, head, branch?, name?, ref?, mode?, mainline?, shas?, todo? }
 * `head` is the HEAD the row was right-clicked under (required for the
 * actions; a mismatch refuses as stale), `ref` the full name of the
 * merge source, `mode` the reset mode, `mainline` the
 * chosen parent of a merge cherry-pick/revert. `shas` is an ordered list of
 * full ids for a cherry-pick or a revert of several commits in one git
 * command: the caller passes cherry-picks oldest first and reverts newest
 * first, and a list holding a merge is refused as invalid. `todo` is the
 * rebase plan: every commit Git would replay onto `sha`, in replay order,
 * as `{ sha, action }` with pick, squash, fixup or drop (see runRebase).
 * @param {{root: string, gitDir: string}} repo
 * @param {"branch"|"tag"|"merge"|"reset"|"cherry-pick"|"revert"|"rebase"} action
 * @param {object} plan
 * @param {boolean|(() => boolean)} [isCurrent] false once the worktree is no longer shown
 * @returns {Promise<object>} WriteResult, as documented above. A Git failure
 *   that left a merge/rebase/cherry-pick/revert in progress or conflicts
 *   behind reports code "conflict" with Git's own message, so the caller can
 *   point at the operation state instead of a plain error.
 */
export async function writeCommitAction(repo, action, plan = {}, isCurrent) {
  const root = rootOf(repo);
  gitDirOf(repo);
  const act = String(action ?? "");
  const current = currentCheck(isCurrent);
  const sha = typeof plan?.sha === "string" && plan.sha ? plan.sha : null;
  // Several commits at once: an ordered list of full ids, cherry-pick or
  // revert only. `sha` stays the single-commit form.
  const shas = Array.isArray(plan?.shas) ? plan.shas.map((id) => String(id ?? "")).filter(Boolean) : null;
  const multi = Boolean(shas && shas.length >= 2);

  return enqueue(queueKey(repo), async () => {
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", null);
    }
    if (!["branch", "tag", "merge", "reset", "cherry-pick", "revert", "rebase"].includes(act)) {
      return writeResult(act, "invalid", "Unknown commit action.", null);
    }
    if (multi) {
      if (act !== "cherry-pick" && act !== "revert") {
        return writeResult(act, "invalid", "Only cherry-pick and revert take several commits.", null);
      }
      if (shas.length > 64) {
        return writeResult(act, "invalid", "Pick fewer commits at once (64 at most).", null);
      }
      if (!shas.every((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))) {
        return writeResult(act, "invalid", "Full commit IDs are required.", null);
      }
      if (new Set(shas).size !== shas.length) {
        return writeResult(act, "invalid", "The selection repeats a commit.", null);
      }
    } else if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha ?? "")) {
      return writeResult(act, "invalid", "A full commit ID is required.", null);
    }
    const identity = await git(root, [...READ, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir"]);
    const [actualRoot, actualDir] = identity.stdout.trimEnd().split(/\r?\n/);
    if (identity.code !== 0 || !samePath(actualRoot, root) || !samePath(actualDir, repo.gitDir)) {
      return writeResult(act, "stale", "The selected worktree changed. Open the row again.", null);
    }

    let before;
    try {
      before = await readChanges(repo);
    } catch (error) {
      return writeResult(act, "git-error", error?.message ?? "Could not read the repository.", null);
    }

    // A branch or tag only writes a ref; every other action would collide
    // with an operation already holding the index and working tree.
    const touchesWorktree = act !== "branch" && act !== "tag";
    if (touchesWorktree && before.operation) {
      return writeResult(act, "operation", `Finish ${before.operation.label} before running ${act}.`, before);
    }

    // The commit the person clicked must still exist exactly where the menu
    // saw it. A bare --verify accepts any well-formed hex id, so ^{commit}
    // is what makes it check the object is really there.
    if (multi) {
      // One --no-walk log answers for every picked commit: it still exists,
      // and it is not a merge (a list cherry-pick or revert cannot name a
      // mainline for one).
      const walk = await git(root, [...READ, "log", "--no-walk", "--format=%H%x00%P", ...shas]);
      if (walk.code !== 0) {
        return writeResult(act, "stale", "A picked commit is no longer available. Review the rows and try again.", before);
      }
      const found = new Map();
      for (const record of walk.stdout.split(/\r?\n/).filter(Boolean)) {
        const [id, parents] = record.split("\0");
        found.set(id, parents ? parents.split(" ").filter(Boolean) : []);
      }
      for (const id of shas) {
        const parents = found.get(id);
        if (!parents) {
          return writeResult(act, "stale", `Commit ${id.slice(0, 8)} is no longer available. Review the rows and try again.`, before);
        }
        if (parents.length > 1) {
          return writeResult(act, "invalid", `Commit ${id.slice(0, 8)} is a merge; pick it on its own to choose its mainline.`, before);
        }
      }
    } else {
      const target = await git(root, [...READ, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
      if (target.code !== 0 || target.stdout.trim() !== sha) {
        return writeResult(act, "stale", `Commit ${sha.slice(0, 8)} is no longer available. Review the row and try again.`, before);
      }
    }

    if ((plan.head ?? null) !== (before.head ?? null)) {
      return writeResult(act, "stale", "HEAD changed since the action was chosen. Review the row and try again.", before);
    }

    if ("branch" in plan && plan.branch !== before.branch) {
      return writeResult(act, "stale", "The checked-out branch changed. Open the row again.", before);
    }
    if ((act === "rebase" || act === "merge") && !before.branch) {
      return writeResult(act, "invalid", "Check out a branch before running this action.", before);
    }
    if (act === "rebase") return runRebase(repo, sha, plan.todo, before, current);

    if (act === "branch" || act === "tag") {
      const name = typeof plan.name === "string" ? plan.name.trim() : "";
      if (!validRefName(name)) {
        return writeResult(act, "invalid", "Enter a valid Git ref name.", before);
      }
    }
    if (act === "reset" && plan.mode != null && !RESET_MODES.has(String(plan.mode))) {
      return writeResult(act, "invalid", "The reset mode must be soft, mixed or hard.", before);
    }
    if ((act === "cherry-pick" || act === "revert") && plan.mainline != null
      && !(Number.isInteger(plan.mainline) && plan.mainline >= 1)) {
      return writeResult(act, "invalid", "The mainline must be a parent number.", before);
    }

    // A merge sourced at a named ref must still find that ref where the menu
    // saw it; a moved source would merge the wrong history.
    const mergeRef = plan.ref;
    if (act === "merge") {
      if (typeof mergeRef !== "string" || !/^refs\/(heads|remotes)\//.test(mergeRef) || !validRefName(mergeRef)) {
        return writeResult(act, "invalid", "Choose a branch to merge.", before);
      }
      const at = await git(root, [...READ, "show-ref", "--verify", "--hash", mergeRef]);
      if (at.code !== 0 || at.stdout.trim() !== sha) {
        return writeResult(act, "stale",
          `${mergeRef} no longer points at ${sha.slice(0, 8)}. Review the row and try again.`, before);
      }
    }

    let args;
    if (multi) {
      // The order is the caller's: cherry-picks oldest first, reverts newest
      // first. One git command runs the whole sequence and leaves its own
      // operation state behind when it stops on a conflict.
      args = act === "cherry-pick" ? ["cherry-pick", ...shas] : ["revert", "--no-edit", ...shas];
    } else if (act === "branch") args = ["branch", plan.name.trim(), sha];
    else if (act === "tag") args = ["tag", "--no-sign", plan.name.trim(), sha];
    // An autostash of Git's own would skip the stash checks and can delete
    // ignored files.
    else if (act === "merge") {
      const message = await mergeMessage(root, mergeRef, before.branch);
      args = ["merge", "--no-edit", "--no-autostash", ...(message ? ["-m", message] : []), sha];
    }
    else if (act === "reset") args = ["reset", `--${RESET_MODES.has(String(plan.mode)) ? plan.mode : "mixed"}`, sha];
    else if (act === "cherry-pick") {
      args = plan.mainline != null ? ["cherry-pick", "-m", String(plan.mainline), sha] : ["cherry-pick", sha];
    } else {
      // revert: --no-edit keeps the editor out of a background write.
      args = plan.mainline != null
        ? ["revert", "--no-edit", "-m", String(plan.mainline), sha]
        : ["revert", "--no-edit", sha];
    }

    if (act === "reset" && plan.mode === "hard") {
      const problem = await hiddenEditProblem(repo, "Resetting");
      if (problem) return writeResult(act, "stale", problem, before);
    }
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
    }
    // Hooks run here too (post-merge, post-checkout after a reset), so the host's maximum
    // timeout applies.
    let result;
    try {
      result = await git(root, [...WRITE, ...args], { timeout: HOOK_TIMEOUT_MS });
    } catch {
      // The host rejected the command - a timeout while a hook still runs.
      // The action may have completed behind it and Git may still be
      // running, so the fresh repository decides: what it proves happened is
      // reported as done, everything else as "unknown" - never a failure, so
      // no caller retries it by itself.
      const changes = await refresh(repo);
      const head = changes?.head ?? null;
      const moved = head !== (before.head ?? null);
      // For a merge, cherry-pick or revert, a moved HEAD with no conflicts
      // left behind is the action concluded - even if its state files linger,
      // because the host cut Git mid-hook and it may still be running just
      // to clean them up. State without a moved HEAD (a stop on conflicts,
      // half of a reset) proves nothing, and a branch or tag
      // cannot be told from HEAD at all: both stay "unknown".
      const done = Boolean(!multi && changes && changes.conflictCount === 0 && (
        (act === "merge" || act === "cherry-pick" || act === "revert") ? moved
        : act === "reset" ? head === sha && moved : false));
      if (act === "merge" || act === "reset") await recordHeadUndo(repo, act, before, changes, done);
      if (done) return writeResult(act, "ok", "", changes);
      return writeResult(act, "unknown",
        `The ${act} result is unknown. Git may still be running; check the repository before trying again.`,
        changes);
    }
    const changes = await refresh(repo);
    if (act === "merge" || act === "reset") await recordHeadUndo(repo, act, before, changes, result.code === 0);
    if (result.code === 0) return writeResult(act, "ok", "", changes);
    const message = gitMessage(result);
    // A merge, cherry-pick or revert that stops on conflicts leaves its state
    // behind: report that shape so the caller can show it as resolvable.
    if (changes && (changes.operation || changes.conflictCount > 0)) {
      return writeResult(act, "conflict", message, changes, result.stderr);
    }
    return writeResult(act, "git-error", message, changes, result.stderr);
  });
}

const TODO_ACTIONS = new Set(["pick", "squash", "fixup", "drop"]);

// The todo reaches Git as a file in the patch grant, copied over Git's own by
// the sequence editor; GIT_EDITOR=true keeps a squash's combined message.
// Both are set in the alias, so the inherited environment cannot override
// them. An empty file name keeps Git's own todo.
const REBASE_ALIAS = "alias.gitstave-rebase=!f() { GITSTAVE_TODO=\"$1\"; export GITSTAVE_TODO; shift; "
  + "GIT_EDITOR=true GIT_SEQUENCE_EDITOR='[ -z \"$GITSTAVE_TODO\" ] || cp \"$GITSTAVE_TODO\"' git rebase \"$@\"; }; f";

// Rebase HEAD's branch on `sha` with the dialog's plan, inside the commit
// queue. `todo` lists every commit Git would replay, in the order to replay
// them, each with pick, squash, fixup or drop; it is checked against a fresh
// read of that range. A range holding a merge is replayed as it is, merges
// kept, and its todo must be the range in order with every commit picked.
async function runRebase(repo, sha, todo, before, current) {
  const root = repo.root, act = "rebase";
  if (sha === before.head) return writeResult(act, "invalid", "Choose a commit other than HEAD.", before);
  // Any commit that shares history with HEAD and is not ahead of it: an
  // ancestor edits the commits after it, a diverged one takes HEAD's own
  // commits onto it.
  const fork = await git(root, [...READ, "merge-base", sha, before.head]);
  const forkSha = fork.code === 0 ? fork.stdout.trim() : "";
  if (!forkSha) return writeResult(act, "invalid", "That commit shares no history with HEAD.", before);
  if (forkSha === before.head) {
    return writeResult(act, "invalid", "HEAD is already behind that commit; there is nothing to replay.", before);
  }
  const range = await git(root, [...READ, "log", "-z", "--reverse", "--date-order", "--cherry-pick", "--right-only",
    "--format=%H%x00%P", `${sha}...${before.head}`, "--"]);
  if (range.code !== 0) return writeResult(act, "git-error", gitMessage(range), before);
  const fields = range.stdout.split("\0");
  const replay = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const id = fields[i].replace(/^\n/, "");
    if (id) replay.push({ sha: id, merge: fields[i + 1].trim().split(" ").length > 1 });
  }
  const steps = Array.isArray(todo) ? todo.map((step) => ({ sha: String(step?.sha ?? ""), action: String(step?.action ?? "") })) : null;
  if (!steps || steps.length !== replay.length || new Set(steps.map((s) => s.sha)).size !== steps.length
    || !steps.every((s) => replay.some((r) => r.sha === s.sha))) {
    return writeResult(act, "stale", "The commits to replay changed. Open the row again.", before);
  }
  if (!steps.every((s) => TODO_ACTIONS.has(s.action))) {
    return writeResult(act, "invalid", "Each commit takes pick, squash, fixup or drop.", before);
  }
  const kept = steps.filter((s) => s.action !== "drop");
  if (kept[0] && kept[0].action !== "pick") {
    return writeResult(act, "invalid", "The first kept commit has nothing above it to fold into.", before);
  }
  const asIs = steps.every((s, i) => s.action === "pick" && s.sha === replay[i].sha);
  const merges = replay.some((r) => r.merge);
  if (merges && !asIs) {
    return writeResult(act, "invalid", "This range holds a merge commit, so it can only be replayed as it is.", before);
  }
  if (forkSha === sha && asIs) {
    return writeResult(act, "invalid", "Nothing to change: pick another action or order first.", before);
  }

  let file = "";
  const args = ["-c", "rebase.updateRefs=false", "-c", REBASE_ALIAS, "gitstave-rebase"];
  try {
    if (!merges) {
      if (!PATCH_DIR) return writeResult(act, "invalid", "The app home could not be resolved for the rebase plan.", before);
      file = `${PATCH_DIR}/gitstave-todo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await mkdir(PATCH_DIR, { recursive: true });
        await writeFile(file, steps.map((s) => `${s.action} ${s.sha}\n`).join(""), "utf8");
      } catch (error) {
        file = "";
        return writeResult(act, "invalid", error?.message ?? "Could not write the rebase plan.", before);
      }
    }
    args.push(file.replace(/\\/g, "/"), "-i", "--no-autostash", "--no-autosquash", ...(merges ? ["--rebase-merges"] : []), "--", sha);
    if (!current()) return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
    let result;
    try {
      // A rebase replays commits and runs post-checkout and post-rewrite
      // hooks; the host's maximum timeout applies.
      result = await git(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch {
      const changes = await refresh(repo);
      await recordHeadUndo(repo, act, before, changes, false, sha);
      return writeResult(act, "unknown",
        "The rebase result is unknown. Git may still be running, so check the repository before trying again.", changes);
    }
    const changes = await refresh(repo);
    await recordHeadUndo(repo, act, before, changes, result.code === 0, sha);
    if (result.code === 0) return writeResult(act, "ok", "", changes);
    if (changes && (changes.operation || changes.conflictCount > 0)) {
      return writeResult(act, "conflict", gitMessage(result), changes, result.stderr);
    }
    return writeResult(act, "git-error", gitMessage(result), changes, result.stderr);
  } finally {
    if (file) { try { await unlink(file); } catch {} }
  }
}

// ---- restore one file --------------------------------------------------------

// Capture the content as well as HEAD/index: another edit can leave the
// status letters unchanged. A file on disk is dirty unless the index holds
// exactly that path and it has no row: an ignored file has none, and on some
// filesystems the file there is another path whose name differs in case.
// Git hides edits of assume-unchanged and skip-worktree files (their tag is
// not H), so those count as dirty too.
export async function restoreFileState(repo, path, before = null) {
  if (!before) {
    const problem = await worktreePathProblem(repo, [path], { anyName: true });
    if (problem) throw new Error(problem);
  }
  const changes = before ?? await readChanges(repo);
  const fingerprint = (await worktreeState(repo, [path]))[path];
  let dirty = changes.entries.some((entry) => entry.path === path);
  if (!dirty && fingerprint !== null) {
    const held = await git(repo.root, [...READ, LITERAL, "ls-files", "--cached", "-v", "-z", "--", path]);
    if (held.code !== 0) throw new Error(gitMessage(held));
    dirty = !held.stdout.split("\0").includes("H " + path);
  }
  return { review: changes.review, fingerprint, dirty };
}

/**
 * Restores one file's working copy from a commit, serialized on the same
 * queue as the other writes and guarded by the same review token. The
 * commit and its copy of the path are rechecked inside the queue; a path
 * with local changes (staged or unstaged) is refused as "dirty" unless the
 * caller passes opts.force after asking.
 * @param {{root: string, gitDir: string}} repo
 * @param {object|null} reviewed the review token from readChanges
 * @param {string} sha the commit to take the file from
 * @param {string} path a repository-relative path
 * @param {boolean|(() => boolean)} [isCurrent] false once the worktree is no longer shown
 * @param {{force?: boolean, fingerprint?: string|null}} [opts]
 * @returns {Promise<object>} WriteResult, as documented above.
 */
export async function writeRestoreFile(repo, reviewed, sha, path, isCurrent, opts = {}) {
  const root = rootOf(repo);
  gitDirOf(repo);
  const current = currentCheck(isCurrent);
  const act = "restore";

  return enqueue(queueKey(repo), async () => {
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", null);
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(sha ?? ""))) {
      return writeResult(act, "invalid", "A full commit ID is required.", null);
    }
    if (!validPath(path)) {
      return writeResult(act, "invalid", "A repository-relative path is required.", null);
    }

    let before;
    try {
      before = await readChanges(repo);
    } catch (error) {
      return writeResult(act, "git-error", error?.message ?? "Could not read the repository.", null);
    }
    // The review token covers the whole tree; the restored path itself may
    // be clean, so only HEAD and the index are compared.
    const stale = staleReason(repo, reviewed, before, []);
    if (stale) return writeResult(act, "stale", stale, before);

    // The commit must still exist exactly where the dialog saw it.
    const target = await git(root, [...READ, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    if (target.code !== 0 || target.stdout.trim() !== sha) {
      return writeResult(act, "stale", `Commit ${sha.slice(0, 8)} is no longer available. Open the row again.`, before);
    }
    // And it must still hold the path the person looked at.
    const blob = await git(root, [...READ, "cat-file", "-t", `${sha}:${path}`]);
    if (blob.code !== 0 || blob.stdout.trim() !== "blob") {
      return writeResult(act, "stale", `${path} is not in ${sha.slice(0, 8)} anymore. Open the row again.`, before);
    }
    let state;
    try {
      const problem = await worktreePathProblem(repo, [path], { anyName: true });
      if (problem) return writeResult(act, "stale", problem, before);
      state = await restoreFileState(repo, path, before);
    }
    catch (error) { return writeResult(act, "git-error", error?.message ?? "Could not review the file.", before); }
    if ("fingerprint" in opts && opts.fingerprint !== state.fingerprint) {
      return writeResult(act, "stale", `${path} changed since the dialog opened. Review it again.`, before);
    }
    if (state.dirty && !opts.force) {
      return writeResult(act, "dirty", `${path} has local changes. Review it and restore with them overwritten.`, before);
    }
    const problem = await worktreePathProblem(repo, [path], { anyName: true });
    if (problem) return writeResult(act, "stale", problem, before);
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
    }
    let result;
    try {
      result = await git(root, [...WRITE, LITERAL, "restore", "--worktree", `--source=${sha}`, "--", path], { timeout: HOOK_TIMEOUT_MS });
    } catch {
      return writeResult(act, "unknown", "The restore result is unknown. Git may still be running.", await refresh(repo));
    }
    const changes = await refresh(repo);
    if (result.code === 0) {
      return writeResult(act, "ok", `Restored ${path} from ${sha.slice(0, 8)}.`, changes);
    }
    return writeResult(act, "git-error", gitMessage(result), changes, result.stderr);
  });
}

// ---- ignore write -----------------------------------------------------------

// Appends one anchored, escaped rule per selected untracked path to the root
// .gitignore. Runs inside the queue (the caller is a queued writeChanges
// action), re-reads the ignore file there so a concurrent edit is respected,
// and verifies afterwards that each written rule takes effect.
async function writeIgnores(repo, act, before, keys, current) {
  const root = rootOf(repo);
  if (!keys.length) return writeResult(act, "nothing", "Nothing to ignore.", before);
  const targets = [];
  for (const key of keys) {
    const entry = before.entries.find((candidate) => candidate.key === key);
    if (entry && entry.group === "unstaged" && entry.untracked) targets.push(entry);
  }
  if (targets.length !== keys.length) {
    return writeResult(act, "invalid", "Ignore needs untracked files only.", before);
  }
  const paths = [...new Set(targets.map((entry) => entry.path))];
  if (!paths.every(validPath) || paths.includes(".gitignore")) {
    return writeResult(act, "invalid", "Choose untracked files other than the root .gitignore.", before);
  }
  if (!paths.length) return writeResult(act, "invalid", "No path to act on.", before);

  const unrepresentable = [];
  const rules = [];
  for (const path of paths) {
    const rule = ignoreRule(path);
    if (rule === null) unrepresentable.push(path);
    else rules.push({ path, rule });
  }
  if (unrepresentable.length || !rules.length) {
    return writeResult(act, "invalid",
      unrepresentable.length ? `No single ignore rule can describe ${unrepresentable[0]}.` : "No path to act on.", before);
  }

  // check-ignore's -v -z machine format is only offered with --stdin, and the
  // mod's exec cannot pipe one in; a constant shell alias funnels the path -
  // a positional argument, never interpolated into the alias text - through
  // printf as a NUL-terminated name and reads the four NUL-separated fields
  // back. The alias is fixed, so the path cannot widen it into other commands.
  const CHECK_IGNORE = 'alias.gitstave-check-ignore=!f() { '
    + 'printf \'%s\\0\' "$1" | git check-ignore --no-index -v -z --stdin; }; f';

  // A path some rule already ignores - the root file's own or a nested one's -
  // needs no new rule: this is the effective-duplicate check.
  const already = [];
  const needed = [];
  for (const item of rules) {
    const check = await git(root, [...READ, "check-ignore", "--no-index", "-q", "--", "./" + item.path]);
    if (check.code === 0) already.push(item.path);
    else if (check.code === 1) {
      const match = await git(root, [...READ, "-c", CHECK_IGNORE, "gitstave-check-ignore", "./" + item.path]);
      if (match.code > 1) return writeResult(act, "git-error", gitMessage(match), before);
      const [source, , pattern] = match.stdout.split("\0");
      needed.push({ ...item, nested: Boolean(source && source !== ".gitignore" && pattern?.startsWith("!")) });
    }
    else return writeResult(act, "git-error", gitMessage(check), before);
  }
  const added = [];
  if (needed.length && !current()) {
    return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
  }
  if (needed.length) {
    // Keep the original bytes and permissions. Build a sibling file and
    // rename it over .gitignore only if the original still matches. Never
    // follow a root ignore symlink or write through a hard link.
    // The lock, which is also the sibling being built, lives in the Git
    // directory so it never shows in Changes. A shell killed before its trap
    // ran leaves it behind; one older than a minute is taken as stale (find
    // -mmin works in Git for Windows' sh and on macOS alike).
    const command = 'alias.gitstave-ignore=!f() { '
      + 'file=.gitignore; lock=$(git rev-parse --git-path gitstave-ignore.lock) && test -n "$lock" || return 1; '
      + 'if test -L "$file" || { test -e "$file" && ! test -f "$file"; }; then echo "Expected a regular .gitignore" >&2; return 1; fi; '
      + 'if test -f "$lock" && test -n "$(find "$lock" -mmin +1 2>/dev/null)"; then rm -f "$lock"; fi; '
      + '(set -C; : > "$lock") || return 1; trap \'rm -f "$lock"\' EXIT; '
      + 'old=missing; cr=; if test -f "$file"; then '
      + 'old=$(git hash-object --no-filters -- "$file") && cp -p "$file" "$lock" || return 1; '
      + 'mark=$(printf \'\\r\'); while IFS= read -r line; do case "$line" in *"$mark") cr=$mark; break;; esac; done < "$lock"; fi; '
      + 'i=0; count=0; while test "$#" -ge 2; do rule=$1; nested=$2; shift 2; i=$((i+1)); '
      + 'if test "$nested" = yes && { grep -Fqx -e "$rule" "$lock" || grep -Fqx -e "$rule$cr" "$lock"; }; then continue; fi; '
      + 'if test "$count" = 0 && test -s "$lock" && test "$(tail -c 1 "$lock" | wc -l)" -eq 0; then printf "%s\\n" "$cr" >> "$lock" || return 1; fi; '
      + 'printf "%s%s\\n" "$rule" "$cr" >> "$lock" || return 1; echo "$i"; count=$((count+1)); done; '
      + 'if test "$count" = 0; then return 0; fi; '
      + 'now=missing; if test -f "$file"; then now=$(git hash-object --no-filters -- "$file") || return 1; fi; '
      + 'if test -L "$file" || test "$old" != "$now"; then echo ".gitignore changed during the write" >&2; return 1; fi; '
      + 'mv -f "$lock" "$file"; }; f';
    const nested = new Map(needed.map((item) => [item.rule, item]));
    let failed = null;
    let rejected = false;
    await inPathGroups([...nested.keys()], async (group) => {
      if (failed || rejected) return;
      let write;
      try {
        write = await git(root, ["-c", command, "gitstave-ignore", ...group.flatMap((rule) => [rule, nested.get(rule).nested ? "yes" : "no"])]);
      } catch {
        rejected = true;
        return;
      }
      if (write.code !== 0) failed = write;
      else added.push(...write.stdout.trim().split(/\s+/).filter(Boolean).map((n) => nested.get(group[Number(n) - 1]).path));
    });
    if (rejected) {
      return writeResult(act, "unknown",
        "The ignore result is unknown. Git may still be running - check .gitignore before trying again.", await refresh(repo));
    }
    if (failed) return writeResult(act, "git-error", gitMessage(failed), await refresh(repo));
  }

  // The verification: every rule just written must actually ignore its path.
  // A nested ignore file's negation can keep the path visible; the person is
  // told rather than left with a rule that does nothing.
  const ineffective = [];
  for (const path of added) {
    const check = await git(root, [...READ, "check-ignore", "--no-index", "-q", "--", "./" + path]);
    if (check.code !== 0) ineffective.push(path);
  }
  const changes = await refresh(repo);
  const said = [];
  if (added.length) said.push(`added ${added.length} rule${added.length === 1 ? "" : "s"} to .gitignore`);
  if (already.length) said.push(`${already.length} path${already.length === 1 ? " was" : "s were"} already ignored`);
  if (unrepresentable.length) said.push(`${unrepresentable.length} cannot be described by a single rule`);
  if (ineffective.length) said.push(`${ineffective.length} stayed visible (a nested ignore file overrides the root rule)`);
  if (!said.length) said.push("every rule was already present");
  return writeResult(act, "ok", `Ignore: ${said.join("; ")}.`, changes);
}

/**
 * Stages, unstages or discards the picked change rows of one file's preview:
 * the rows index the diff the caller displayed (in parseDiffRows order), and
 * the write refuses as stale when the file's diff no longer matches it, so a
 * pointer that moved on a changed file never writes to the wrong lines.
 * Serialized per worktree on the same queue as writeChanges and guarded by
 * the same review token. Untracked and conflicted files are refused - they
 * can only be acted on whole.
 * @param {{root: string, gitDir: string}} repo
 * @param {object|null} reviewed the review token from readChanges
 * @param {object} entry the row the displayed diff belongs to
 * @param {"stage"|"unstage"|"discard"} action
 * @param {string} patch the diff text the caller displayed
 * @param {number[]} picked the chosen change rows
 * @param {boolean|(() => boolean)} [isCurrent] false once the worktree is no longer shown
 * @returns {Promise<object>} WriteResult, as documented above.
 */
export async function writeDiffLines(repo, reviewed, entry, action, patch, picked, isCurrent, context) {
  const root = rootOf(repo);
  gitDirOf(repo);
  const act = String(action ?? "");
  const current = currentCheck(isCurrent);

  return enqueue(queueKey(repo), async () => {
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", null);
    }
    if (act !== "stage" && act !== "unstage" && act !== "discard") {
      return writeResult(act, "invalid", "Unknown line action.", null);
    }
    if (!entry || typeof entry.path !== "string" || !entry.path || typeof patch !== "string" || !patch) {
      return writeResult(act, "invalid", "A file and its displayed diff are required.", null);
    }
    if (entry.untracked || entry.code === "?") {
      return writeResult(act, "invalid", "An untracked file can only be staged whole.", null);
    }
    if (entry.unmerged) {
      return writeResult(act, "invalid", "A conflicted file can only be staged whole.", null);
    }

    let before;
    try {
      before = await readChanges(repo);
    } catch (error) {
      return writeResult(act, "git-error", error?.message ?? "Could not read the repository.", null);
    }

    const stale = staleReason(repo, reviewed, before, [entry.key]);
    if (stale) return writeResult(act, "stale", stale, before);

    // The picked rows are positions in the diff the caller displayed, and the
    // file may have changed since it was read. Re-read the diff and refuse
    // unless it is still exactly the one the person looked at.
    let fresh;
    try {
      fresh = await changeDiff(repo, entry, { context });
    } catch (error) {
      return writeResult(act, "git-error", error?.message ?? "Could not read the diff.", before);
    }
    if (fresh.kind !== "text" || fresh.text !== patch) {
      return writeResult(act, "stale", "The file changed since the diff was shown. Review it again.", before);
    }

    // The host hands Git's output over as decoded text: bytes that are not
    // UTF-8 arrive as U+FFFD, and a patch rebuilt from that text would write
    // the replacement character into the file instead of the original bytes.
    if (patch.includes("\uFFFD")) return writeResult(act, "unsupported", NOT_UTF8_LINES, before);

    const filtered = filterPatch(patch, picked, act === "stage" ? "old" : "new");
    if (!filtered) return writeResult(act, "nothing", "No changed lines are selected.", before);
    const pathProblem = patchPathProblem(filtered, entry.path);
    if (pathProblem) return writeResult(act, "stale", pathProblem, before);
    if (!current()) {
      return writeResult(act, "cancelled", "The worktree is no longer the selected one.", before);
    }

    // git apply reads the patch from a file: exec takes no stdin, so it is
    // written into the mod's granted .patches directory under a unique name
    // and unlinked right after, in a finally, so a failed apply leaves
    // nothing. --cached touches only the index; --reverse walks the patch
    // backwards through the side the target already matches (the index for an
    // unstage, the working tree for a discard).
    if (!PATCH_DIR) {
      return writeResult(act, "invalid", "The app home could not be resolved for the patch directory.", before);
    }
    const name = `gitstave-lines-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.patch`;
    const file = `${PATCH_DIR}/${name}`;
    const args = [...WRITE, "apply", "--whitespace=nowarn"];
    if (act === "stage") args.push("--cached", file);
    else if (act === "unstage") args.push("--cached", "--reverse", file);
    else args.push("--reverse", file);
    let result, started = false;
    try {
      await mkdir(PATCH_DIR, { recursive: true });
      await writeFile(file, filtered, "utf8");
      if (act === "discard") {
        const problem = await worktreePathProblem(repo, [entry.path]);
        if (problem) return writeResult(act, "stale", problem, before);
      }
      if (!current()) return writeResult(act, "cancelled", "The selected worktree changed.", before);
      started = true;
      result = await git(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch (error) {
      if (started) return writeResult(act, "unknown", `The ${act} result is unknown. Git may still be running.`, await refresh(repo));
      return writeResult(act, "git-error", error?.message ?? "Could not write the patch.", before);
    } finally {
      try { await unlink(file); } catch {}
    }
    const changes = await refresh(repo);
    if (result.code === 0) return writeResult(act, "ok", "", changes);
    return writeResult(act, "git-error", gitMessage(result), changes, result.stderr);
  });
}
