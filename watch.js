// Folder watches for one worktree. The worktree, its Git directory, and the
// shared common directory are watched separately: in a linked checkout the
// refs live outside the working tree. Events are filtered and coalesced into
// three data sets (working tree, index, refs) so the controller can keep one
// read in flight and at most one queued behind it. Git status decides which
// working-tree paths are ignored.
import { watchFolder } from "herdr";

const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const lower = (p) => norm(p).toLowerCase();

const GIT_NOISE = /^(objects|lfs|logs|hooks|modules)(\/|$)/i;
const REF = /^(HEAD|packed-refs|refs\/|worktrees\/)/i;
const OPERATION = /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|sequencer\/|rebase-merge\/|rebase-apply\/)/i;
const META = /^(worktrees\/|config$|HEAD$|packed-refs$)/i;

export class WatchManager {
  constructor() {
    this.token = 0;
    this.handles = new Set();
    this.healthy = false;
    this.started = false;
    this.dirs = [];
  }

  /**
   * `handlers`: { changes(cx), refs(cx), meta(cx) }.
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
    let working = false, index = false, refs = false, meta = false;
    for (const raw of paths) {
      const path = norm(raw);
      const l = lower(path);
      // Herdr reports the watched root when its pending event buffer overflows.
      if (l === foldedBase) {
        working = index = refs = meta = true;
        break;
      }
      if (!l.startsWith(foldedBase + "/")) continue;
      let rel = path.slice(base.length + 1).toLowerCase();
      if (dir.scope === "worktree") {
        if (rel === ".git") {
          working = index = refs = meta = true;
          continue;
        }
        if (!rel.startsWith(".git/")) {
          working = true;
          continue;
        }
        rel = rel.slice(5); // .git/
      }
      if (GIT_NOISE.test(rel)) continue;
      if (rel === "index" || rel === "info/exclude" || OPERATION.test(rel)) { index = true; continue; }
      if (REF.test(rel)) { refs = true; meta = meta || META.test(rel); continue; }
      if (META.test(rel)) meta = true;
    }
    if (token !== this.token) return;
    if (working || index) this.handlers.changes?.(cx);
    if (refs) this.handlers.refs?.(cx);
    if (meta) this.handlers.meta?.(cx);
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
