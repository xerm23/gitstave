// Folder watches for one worktree. The worktree, its Git directory, and the
// shared common directory are watched separately: in a linked checkout the
// refs live outside the working tree. Events are filtered and coalesced into
// three data sets (working tree, index, refs) so the controller can keep one
// read in flight and at most one queued behind it. Git status decides which
// working-tree paths are ignored. Another checkout's `worktrees/` folder below
// the common directory is sorted by path: only its identity files and HEAD
// wake the refs and worktree sets; an index or operation file there (a
// sibling's `git add`) wakes nothing, and neither do directory reports - a
// bare entry name or a bare ref folder - because a real change always
// reports the file itself.
import { watchFolder } from "herdr";

// Windows watchers may hand out verbatim names - \\?\C:\... or \\?\UNC\server\... -
// which slash normalization leaves as //?/C:/... or //?/UNC/server/... while the
// watched root stays in the plain spelling (or the other way around), so every
// event would miss its root. Both sides go through the same stripping: verbatim
// drive loses the //?/ and verbatim UNC folds to the //server/share form. POSIX
// and plain paths pass through untouched.
const plain = (p) =>
  /^\/\/\?\/unc\//i.test(p) ? p.replace(/^\/\/\?\/unc\//i, "//")
  : /^\/\/\?\//i.test(p) ? p.slice(4)
  : p;
const norm = (p) => plain(String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, ""));
const lower = (p) => norm(p).toLowerCase();

const GIT_NOISE = /^(objects|lfs|logs|hooks|modules)(\/|$)/i;
// A loose or packed ref, or the lock a replace writes first. A bare
// directory name below refs - `refs` itself, `refs/heads`, `refs/remotes`,
// `refs/tags` - is not a ref change: every ref write also reports the ref
// file, while Windows persists directory mtimes lazily, so a bare
// `refs/heads` report can surface in any later batch (recorded in a
// sibling's first `git add`, long after the branch was created). The folder
// names wake nothing; anything deeper below refs/ is taken to be the ref.
const REF = /^(HEAD|packed-refs|refs\/.+)/i;
const REF_FOLDER = /^refs\/(heads|remotes|tags)$/i;
const OPERATION = /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|sequencer\/|rebase-merge\/|rebase-apply\/)/i;
// Replacing HEAD or packed-refs writes the lock first and renames it over the
// file; the watcher may report only the lock name, so the lock wakes the same
// sets as the file (as a sibling's `head.lock` does below).
const META = /^(HEAD|packed-refs)(\.lock)?$/i;
// A reftable repository (`extensions.refStorage=reftable`) keeps every ref,
// HEAD included, in `reftable/`: `tables.list` and the `*.ref` tables it
// names. Any file there is a ref and meta change; the bare folder is a
// directory report and wakes nothing. `refs/stash` and its reflog live in
// the reftable as well, so a reftable write also wakes the stash class: the
// cost is a spare stash read on every ref change in a reftable repository.
const REFTABLE = /^reftable\/.+/i;
// Git takes `index.lock` before it writes the index and renames it over
// `index`. A report naming only the lock (see META) would otherwise drop an
// index change; an extra Changes read is cheap and paced, and Gitstave's own
// reads pass --no-optional-locks, so they never take the lock themselves.
const INDEX = /^index(\.lock)?$/i;
const CONFIG = /^config(?:\.worktree)?(?:\.lock)?$/i;
// Another checkout's administrative folder below the common directory. Its
// identity files (gitdir, locked) and its HEAD are this repository's refs and
// meta; the rest inside - an index write, its logs, an operation file - is
// that checkout's own state (a linked checkout's own folder is watched
// separately as `git`). The bare entry name is a directory report: every
// write inside moves the directory's mtime, and Windows flushes directory
// mtimes late, so one travels with a sibling's `git add` and wakes nothing.
// A report naming only the `worktrees` folder cannot be sorted, so it
// refreshes both.
const WT_ENTRY = /^worktrees\/([^/]+)(?:\/(.*))?$/i;
// A stash push or drop touches both of these: the ref the stack hangs from
// and the reflog that numbers it. `logs/` is Git noise for every other ref,
// so the class is checked before the noise filter drops `logs/refs/stash`.
// Invalidation is scoped to the stash view by the controller.
const STASH = /^(refs\/stash|logs\/refs\/stash)(\/|$)/i;

export class WatchManager {
  constructor() {
    this.token = 0;
    this.handles = new Set();
    this.healthy = false;
    this.started = false;
    this.dirs = [];
  }

  /**
   * `handlers`: { changes(cx), refs(cx), meta(cx), stash(cx), config(cx) }.
   * `dirs`: [{ path, scope: "worktree" | "git" | "shared" }].
   */
  start(cx, dirs, handlers) {
    this.cancel();
    const token = ++this.token;
    this.started = true;
    this.healthy = true;
    this.dirs = dirs.filter((d) => d.path);
    this.handlers = handlers;
    for (const dir of this.dirs) {
      cx.spawn(async (cx) => {
        try {
          for (;;) {
            if (token !== this.token) return;
            const handle = watchFolder(dir.path);
            this.handles.add(handle);
            let paths;
            try { paths = await handle; }
            finally { this.handles.delete(handle); }
            if (token !== this.token) return;
            if (!paths.length) {
              this.healthy = false;
              return;
            }
            this.dispatch(cx, dir, paths, token);
          }
        } catch {
          if (token !== this.token) return;
          this.healthy = false;
        }
      });
    }
  }

  dispatch(cx, dir, paths, token) {
    const base = norm(dir.path), foldedBase = lower(base);
    let working = false, index = false, refs = false, meta = false, stash = false, config = false;
    for (const raw of paths) {
      const path = norm(raw);
      const l = lower(path);
      // Herdr reports the watched root when its pending event buffer overflows.
      if (l === foldedBase) {
        working = index = refs = meta = stash = config = true;
        break;
      }
      if (!l.startsWith(foldedBase + "/")) continue;
      let rel = path.slice(base.length + 1).toLowerCase();
      if (dir.scope === "worktree") {
        if (rel === ".git") {
          working = index = refs = meta = stash = config = true;
          continue;
        }
        if (!rel.startsWith(".git/")) {
          working = true;
          continue;
        }
        rel = rel.slice(5); // .git/
      }
      if (STASH.test(rel)) { stash = true; continue; }
      if (rel === "worktrees") { refs = meta = true; continue; }
      const wt = WT_ENTRY.exec(rel);
      if (wt) {
        // Replacing HEAD writes HEAD.lock first and renames it over HEAD;
        // recordings show the watcher may report only the lock name, so both
        // wake the same sets. An entry appearing or going reports its
        // identity files and HEAD, and the `worktrees` folder above them, so
        // the bare entry name itself wakes nothing: a sibling's index or
        // operation write moves the same directory mtime.
        const below = wt[2] ?? "";
        // In a reftable repository the sibling's HEAD lives in its own `reftable/`.
        if (below === "head" || below === "head.lock" || below === "gitdir" || below === "locked"
          || REFTABLE.test(below)) refs = meta = true;
        continue;
      }
      if (GIT_NOISE.test(rel)) continue;
      // Upstream and push configuration can change with no ref movement.
      // The refs refresh reads the header's tracking data and the worktree list.
      if (CONFIG.test(rel)) { refs = meta = config = true; continue; }
      if (REFTABLE.test(rel)) { refs = meta = stash = true; continue; }
      if (INDEX.test(rel) || rel === "info/exclude" || OPERATION.test(rel)) { index = true; continue; }
      if (REF_FOLDER.test(rel)) continue;
      if (REF.test(rel)) { refs = true; meta = meta || META.test(rel); continue; }
      if (META.test(rel)) meta = true;
    }
    if (token !== this.token) return;
    if (working || index) this.handlers.changes?.(cx);
    if (refs) this.handlers.refs?.(cx);
    if (meta) this.handlers.meta?.(cx, refs);
    if (stash) this.handlers.stash?.(cx);
    if (config) this.handlers.config?.(cx);
  }

  cancel() {
    this.token++;
    for (const handle of this.handles) {
      try { handle.cancel(); } catch {}
    }
    this.handles.clear();
    this.started = false;
    this.healthy = false;
  }
}
