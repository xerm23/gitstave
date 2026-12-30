// Reflog and Undo state scoped to the selected worktree.
import { readReflog, reflogBranches, writeUndo } from "../undo.js";
import { undoRecord } from "../undo-record.js";

export class Reflog {
  constructor(app) {
    this.app = app;
    this.reset();
  }

  reset() {
    this.state = { ref: "HEAD", branches: [], entries: [], offset: 0, more: false };
    this.ask = null;
    this.read = null;
  }

  // Reading the same page again keeps its rows, and the picked entry, until the
  // new ones are there. Another ref or page is a list of its own.
  load(cx, ref = this.state.ref, offset = ref === this.state.ref ? this.state.offset : 0) {
    const { app } = this;
    if (!app.readable()) return;
    const { repo, gen } = app;
    const root = repo.root;
    const { state: old } = this;
    const again = old.loaded && old.ref === ref && old.offset === offset;
    const state = again ? old : this.state = { ...old, ref, offset, entries: [], more: false,
      error: null, choosing: false, selection: null, loaded: false };
    const read = this.read = {};
    state.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [branches, page] = await Promise.all([reflogBranches(repo), readReflog(repo, ref, offset)]);
        if (this.read !== read || !app.current(gen, root)) return;
        // A click on an older frame compares the array it drew.
        if (JSON.stringify(page.entries) === JSON.stringify(state.entries)) page.entries = state.entries;
        else {
          const { selection } = state;
          const same = (entry) => ["hash", "time", "message"].every((key) => entry[key] === selection[key]);
          state.selection = selection && (page.entries.find(same) ?? null);
        }
        Object.assign(state, page, { branches, loaded: true, error: null });
      } catch (error) {
        if (this.read !== read || !app.current(gen, root)) return;
        state.error = String(error?.message ?? error);
      }
      state.loading = false;
      cx.notify();
    });
  }

  action(kind, cx) {
    const { app, state } = this;
    const entry = state.selection;
    if (!entry || !app.readable() || app.view !== "reflog" || app.repo.bare || app.worktreeLocked() || app.writing) return;
    app.openRefAction(kind, { hash: entry.hash, short: entry.hash.slice(0, 8), subject: entry.message, gen: app.gen,
      root: app.repo.root, head: app.repo.head, branch: app.repo.branch }, cx);
  }

  openUndo(cx) {
    const { app } = this;
    if (!app.readable() || app.worktreeLocked() || app.writing || this.ask) return;
    const record = undoRecord(app.repo);
    if (!record) return;
    this.ask = { record, gen: app.gen, root: app.repo.root, busy: false, error: null };
    app.handle.focus();
    cx.notify();
  }

  cancel(cx) {
    if (this.ask?.busy) return;
    this.ask = null;
    cx.notify();
  }

  confirm(cx) {
    const { app, ask } = this;
    if (!ask || ask.busy || !app.canWriteWorktree(ask.gen, ask.root) || app.writing) return;
    const repo = app.repo;
    ask.busy = true;
    ask.error = null;
    app.pendingWrites++;
    app.writing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const result = await writeUndo(repo, ask.record,
        () => this.ask === ask && app.canWriteWorktree(ask.gen, ask.root), { skipRemote: Boolean(ask.unverified) });
      app.pendingWrites = Math.max(0, app.pendingWrites - 1);
      app.writing = app.pendingWrites > 0;
      if (this.ask !== ask || !app.current(ask.gen, ask.root)) return;
      ask.busy = false;
      if (result.ok) {
        this.ask = null;
        app.lastMessage = result.message;
        app.changeDiffEpoch++;
        if (ask.record.kind === "stash" && !app.stashes.loaded && app.view !== "stashes") app.refreshStashes(cx, { quiet: true });
        app.refreshAll(cx);
        if (app.view === "reflog") this.load(cx, this.state.ref);
      } else if (result.code === "unverified" && !ask.unverified) {
        // A remote could not be reached: the same dialog asks to undo anyway.
        ask.unverified = result.message;
      } else {
        ask.error = result.message;
      }
      cx.notify();
    });
  }
}
