// Folder watches for one worktree. The worktree, its Git directory, and the
// shared common directory are watched separately: in a linked checkout the
// refs live outside the working tree. Events are filtered and coalesced into
// three data sets (working tree, index, refs) so the controller can keep one
// read in flight and at most one queued behind it.
//
// Windows recursive watches also report ignored build output; those paths are
// dropped here unless the user's repository actually tracks them, which the
// status read decides. When a watch cannot start, `onError` lets the view fall
// back to its low-frequency timer.
import { watchFolder } from "herdr";

const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const lower = (p) => norm(p).toLowerCase();

const NOISY = /(^|\/)(node_modules|target|dist|build|out|\.next|\.nuxt|\.cache|\.parcel-cache|obj|bin|coverage|\.gradle|\.venv|venv|__pycache__|\.idea|\.vs)\//i;
const GIT_NOISE = /^(objects|lfs|logs|hooks|info\/exclude|modules)\//i;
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
   * `handlers`: { working(paths), index(), refs(), meta(), error(message) }.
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
      cx.spawn(async () => {
        try {
          for (;;) {
            if (token !== this.token) return;
            const handle = watchFolder(dir.path);
            this.handles.add(handle);
            let paths;
            try { paths = await handle; }
            finally { this.handles.delete(handle); }
            if (token !== this.token) return;
            if (!paths.length) return;
            this.dispatch(dir, paths, token);
          }
        } catch (e) {
          if (token !== this.token) return;
          this.healthy = false;
          try { handlers.error?.(String(e?.message ?? e)); } catch {}
          // The controller's fallback timer takes over until worktree switches.
        }
      });
    }
  }

  dispatch(dir, paths, token) {
    const base = lower(dir.path);
    const working = [], operation = [];
    let index = false, refs = false, meta = false;
    for (const raw of paths) {
      const path = norm(raw);
      const l = lower(path);
      if (!l.startsWith(base)) continue;
      let rel = path.slice(norm(dir.path).length).replace(/^\/+/, "");
      if (dir.scope === "worktree") {
        if (!rel.toLowerCase().startsWith(".git/")) {
          if (!NOISY.test(rel)) working.push(rel);
          continue;
        }
        rel = rel.slice(5); // .git/
      }
      if (GIT_NOISE.test(rel)) continue;
      if (rel === "index") { index = true; continue; }
      if (REF.test(rel)) { refs = true; meta = meta || META.test(rel); continue; }
      if (OPERATION.test(rel)) { operation.push(rel); continue; }
      if (META.test(rel)) meta = true;
    }
    if (token !== this.token) return;
    try {
      if (working.length) this.handlers.working?.(working);
      if (index || operation.length) this.handlers.index?.(operation);
      if (refs) this.handlers.refs?.();
      if (meta) this.handlers.meta?.();
    } catch {}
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
