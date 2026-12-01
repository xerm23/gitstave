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
  }

  load(cx, ref = this.state.ref, offset = 0) {
    const { app } = this;
    if (!app.readable()) return;
    const { repo, gen } = app;
    const root = repo.root;
    const state = this.state = { ...this.state, ref, offset, entries: [], more: false,
      loading: true, error: null, choosing: false, selection: null };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [branches, page] = await Promise.all([reflogBranches(repo), readReflog(repo, ref, offset)]);
        if (this.state !== state || !app.current(gen, root)) return;
        Object.assign(state, page, { branches });
      } catch (error) {
        if (this.state !== state || !app.current(gen, root)) return;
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
        () => this.ask === ask && app.canWriteWorktree(ask.gen, ask.root));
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
      } else {
        ask.error = result.message;
      }
      cx.notify();
    });
  }
}
