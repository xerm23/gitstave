// The header popup and History share the same reviewed branch writes.
import { InputState } from "gpui-base";
import { readBranches, writeBranch, writeRemote, writeSwitch, writeTag } from "../branches.js";
import { samePath } from "../git.js";

const titles = {
  "new-branch": "New branch", rename: "Rename branch", upstream: "Set upstream",
  delete: "Delete branch", rebase: "Rebase onto branch", "new-tag": "New tag",
  "tag-delete": "Delete tag", "tag-push": "Push tag", "tag-remote-delete": "Delete remote tag",
  "remote-add": "Add remote", "remote-url": "Edit remote URL", "remote-rename": "Rename remote",
  "remote-remove": "Remove remote", "delete-remote-branch": "Delete remote branch",
};

export class Branches {
  constructor(app) {
    this.app = app;
    this.writes = new Set();
    this.field = InputState.new({ placeholder: "Search branches, tags and remotes…" });
    this.input = InputState.new({});
    this.message = InputState.new({});
    this.field.on("change", (_e, cx) => {
      this.filter();
      this.selected = null;
      cx.notify();
    });
    for (const field of [this.input, this.message]) {
      field.on("submit", (_e, cx) => this.confirm(cx));
    }
    this.reset();
  }

  locked(except) {
    const dir = this.app.repo?.gitDir;
    return Boolean(dir && [...this.writes].some((job) => job !== except && samePath(job.gitDir, dir)));
  }

  reset() {
    this.open = false;
    this.loading = false;
    this.list = null;
    this.stale = false;
    this.error = null;
    this.selected = null;
    this.rows = [];
    this.ask = null;
    this.read = null;
    this.job = null;
  }

  release() {
    this.reset();
    for (const field of [this.field, this.input, this.message]) {
      try { field.release(); } catch {}
    }
  }

  toggle(cx) {
    if (this.open) return this.close(cx);
    const app = this.app;
    if (!app.readable() || this.ask) return;
    app.worktreesOpen = false;
    app.remoteOpen = false;
    app.commitMenu = null;
    app.rowMenu = null;
    this.open = true;
    this.field.set_value("");
    this.load(cx);
    this.field.focus();
  }

  close(cx) {
    this.open = false;
    this.read = null;
    this.loading = false;
    this.list = null;
    this.error = null;
    this.rows = [];
    this.selected = null;
    this.app.handle.focus();
    cx.notify();
  }

  // The list stays, and its rows usable, until the next one is there. A write
  // carries the OIDs of the list it was picked from, so a moved ref is refused.
  load(cx) {
    const { repo, gen } = this.app;
    const request = this.read = {};
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let list, error;
      try { list = await readBranches(repo); }
      catch (e) { error = String(e?.message ?? e); }
      if (this.read !== request || !this.app.current(gen, repo.root)) return;
      Object.assign(this, { loading: false, error });
      if (list) {
        const key = this.selected?.key;
        this.list = list;
        this.stale = false;
        this.filter();
        this.selected = this.rows.find((item) => item.row && item.key === key) ?? null;
      }
      cx.notify();
      if (list && request.source) {
        const { name, sha, state } = request.source;
        const row = list.remoteBranches.find((item) => item.name === name && item.sha === sha);
        if (row && list.head === state.head && list.branch === state.branch) {
          this.checkout({ group: "remote", row }, state, cx);
        } else {
          this.error = "The worktree or remote branch changed. Review it again.";
          cx.notify();
        }
      }
    });
  }

  filter() {
    const query = this.field.value().trim().toLowerCase();
    this.rows = [];
    if (!this.list) return;
    const groups = [
      ["local", "Local", this.list.locals, (row) => `${row.upstream ?? ""} ${row.worktree ?? ""}`, "New branch…", "new-branch"],
      ["remote", "Remote branches", this.list.remoteBranches, () => ""],
      ["tag", "Tags", this.list.tags, () => "", "New tag…", "new-tag"],
      ["remotehost", "Remotes", this.list.remotes, (row) => row.url, "Add remote…", "remote-add"],
    ];
    for (const [group, label, rows, extra, button, kind] of groups) {
      this.rows.push({ key: group, label, button, kind });
      for (const row of rows) {
        if (!query || `${row.name} ${extra(row)}`.toLowerCase().includes(query)) {
          this.rows.push({ key: `${group}:${row.name}`, group, row });
        }
      }
    }
  }

  select(item, cx) {
    this.selected = item;
    cx.notify();
  }

  snapshot() {
    const { app, list } = this;
    if (!list) return null;
    const { head, branch } = list;
    return { head, branch, review: this.review(head, branch) };
  }

  review(head, branch) {
    const { changes } = this.app;
    return changes.head === head && changes.branch === branch ? changes.review : null;
  }

  openAsk(kind, row, cx) {
    const state = this.snapshot();
    if (!state || this.job || this.app.writing || this.app.worktreeLocked()) return;
    const ask = { kind, row, title: titles[kind], state, remotes: this.list.remotes };
    if (kind === "new-branch") {
      ask.startLabel = row?.name ?? "HEAD";
      ask.switchTo = !this.app.repo.bare;
      ask.start = row?.ref ?? null;
      ask.targetSha = row?.sha ?? state.head;
    }
    if (kind === "new-tag") ask.tagMode = "annotated";
    if (kind === "tag-push" || kind === "tag-remote-delete") ask.remote = ask.remotes[0]?.name;
    this.ask = ask;
    const initial = kind === "rename" || kind === "remote-rename" ? row.name
      : kind === "remote-url" ? row.url
      : kind === "upstream" ? row.upstream : "";
    this.input.set_value(initial ?? "");
    this.message.set_value("");
    if (["new-branch", "new-tag", "rename", "upstream", "remote-add", "remote-url", "remote-rename"].includes(kind)) {
      this.input.focus();
    } else this.app.handle.focus();
    cx.notify();
  }

  cancel(cx) {
    if (this.job) return;
    this.ask = null;
    this.app.handle.focus();
    if (this.open && (!this.list || this.stale)) this.load(cx);
    cx.notify();
  }

  checkout(item, state, cx) {
    const { group, row } = item;
    if (row.worktree) return this.app.selectWorktree(row.worktree, cx);
    if (row.head) return;
    if (group === "remote" && !row.branch) {
      this.error = "Git could not identify an upstream for this tracking ref.";
      cx.notify();
      return;
    }
    const existing = group === "remote" && this.list?.locals.find((local) => local.name === row.branch);
    if (existing) {
      if (existing.upstream === row.ref) return this.checkout({ group: "local", row: existing }, state, cx);
      this.error = `A local branch named ${row.branch} already exists. Choose New branch to use another name.`;
      cx.notify();
      return;
    }
    const plan = group === "local"
      ? { mode: "switch", name: row.name, targetSha: row.sha }
      : { mode: "track", name: row.branch, start: row.ref, targetSha: row.sha };
    return this.run(cx, writeSwitch, null, { ...state, ...plan });
  }

  historyCheckout(menu, source, cx) {
    const { app } = this;
    if (!app.current(menu.gen, menu.root) || app.worktreeLocked()) return;
    const state = { head: menu.head, branch: menu.branch, review: this.review(menu.head, menu.branch) };
    if (source.kind === "branch") {
      const wt = app.worktrees.find((wt) => wt.branch === source.name && !wt.current && wt.prunable === null);
      return this.checkout({ group: "local", row: { name: source.name, sha: menu.hash, worktree: wt?.path } }, state, cx);
    }
    // The History label carries the ref, while the popup resolves the remote
    // name (which can itself contain slashes) and any existing local branch.
    if (this.open) this.close(cx);
    this.toggle(cx);
    const request = this.read;
    if (request) request.source = { name: source.name, sha: menu.hash, state };
  }

  historyCreate(ask, name, cx) {
    const state = { head: ask.head, branch: ask.branch, review: this.review(ask.head, ask.branch) };
    this.app.dismissCommitDialog();
    this.ask = { kind: "new-branch", title: "New branch", state, switchTo: true,
      start: ask.hash, targetSha: ask.hash, startLabel: ask.short };
    this.input.set_value(name);
    this.confirm(cx);
  }

  act(action, cx) {
    const { row } = this.selected ?? {};
    const state = this.snapshot();
    if (!row || !state) return;
    if (action === "checkout") return this.checkout(this.selected, state, cx);
    if (action === "fetch" || action === "prune") {
      return this.run(cx, writeRemote, action, { name: row.name, destination: row });
    }
    const plan = { ...state, name: row.name, sha: row.sha, reviewedUpstream: row.upstream };
    if (action === "fast-forward") {
      plan.source = row.upstream;
      plan.sourceSha = [...this.list.locals, ...this.list.remoteBranches].find((item) => item.ref === row.upstream)?.sha;
      if (!plan.sourceSha) return;
    }
    return this.run(cx, writeBranch, action, plan);
  }

  confirm(cx) {
    const ask = this.ask;
    if (!ask || this.job || ask.finished) return;
    const { kind, row, state } = ask;
    const name = this.input.value().trim(), message = this.message.value().trim();
    const destination = ask.remotes?.find((remote) => remote.name === (ask.remote ?? row?.remote));
    const branch = { ...state, name: row?.name, sha: row?.sha, reviewedUpstream: row?.upstream };
    const remote = { name: row?.name, destination: row };
    switch (kind) {
      case "stash-switch": return this.run(cx, writeSwitch, null, { ...ask.plan, stash: true });
      case "checked-out": return this.app.selectWorktree(ask.worktree, cx);
      case "new-branch": return this.run(cx, writeSwitch, null, {
        ...state, name, mode: "create", stay: !ask.switchTo, start: ask.start, targetSha: ask.targetSha,
        track: Boolean(row?.remote && row.branch === name),
      });
      case "rename": return this.run(cx, writeBranch, "rename", { ...branch, to: name });
      case "upstream": {
        const [target, another] = [...this.list.locals, ...this.list.remoteBranches].filter((item) =>
          name === item.name || name === item.ref);
        if (!target || another) {
          ask.error = another ? "Enter the full ref name to identify the upstream." : "Enter a local or remote branch from the list.";
          cx.notify();
          return;
        }
        return this.run(cx, writeBranch, "upstream", { ...branch, upstream: target.ref, upstreamSha: target.sha });
      }
      case "delete": return this.run(cx, writeBranch, ask.force ? "force-delete" : "delete", {
        ...branch, confirmed: ask.force === true,
      });
      case "rebase": return this.run(cx, writeBranch, "rebase", {
        ...branch, ontoRef: row.ref, ontoSha: row.sha,
      });
      case "new-tag": return this.run(cx, writeTag, "create", {
        ...state, name, message, sha: state.head, annotated: ask.tagMode === "annotated", signed: ask.tagMode === "signed",
      });
      case "tag-delete": return this.run(cx, writeTag, "delete", { ...state, name: row.name, oid: row.oid });
      case "tag-push": case "tag-remote-delete": return this.run(cx, writeTag, kind === "tag-push" ? "push" : "remote-delete", {
        name: row.name, oid: row.oid, remote: ask.remote, destination, confirmed: kind === "tag-remote-delete",
      });
      case "remote-add": return this.run(cx, writeRemote, "add", { name, url: message });
      case "remote-url": return this.run(cx, writeRemote, "set-url", { ...remote, url: name });
      case "remote-rename": return this.run(cx, writeRemote, "rename", { ...remote, to: name });
      case "remote-remove": return this.run(cx, writeRemote, "remove", { ...remote, confirmed: true });
      case "delete-remote-branch": return this.run(cx, writeRemote, "delete-branch", {
        name: row.remote, branch: row.branch, oid: row.sha, trackingRef: row.ref,
        destination, confirmed: true,
      });
    }
  }

  run(cx, write, action, plan) {
    const { app } = this;
    const { repo, gen } = app;
    if (!app.readable() || this.job || app.writing) return;
    const ask = this.ask;
    const fetch = write === writeRemote && (action === "fetch" || action === "prune");
    if (!(fetch ? app.current(gen, repo.root) : app.canWriteWorktree(gen, repo.root))) {
      if (ask) ask.error = app.lockReason();
      else app.lastMessage = app.lockReason();
      cx.notify();
      return;
    }
    const job = this.job = { kind: action ?? "checkout", gitDir: repo.gitDir };
    if (!fetch) this.writes.add(job);
    if (ask) Object.assign(ask, { busy: true, error: null });
    else this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const current = () => this.job === job
        && (fetch ? app.current(gen, repo.root) : app.canWriteWorktree(gen, repo.root, job));
      let result;
      try { result = action ? await write(repo, action, plan, current) : await write(repo, plan, current); }
      catch (e) { result = { code: "git-error", message: String(e?.message ?? e) }; }
      this.writes.delete(job);
      if (this.job !== job || !app.current(gen, repo.root)) {
        if (app.readable() && repo.commonDir === app.repo.commonDir) app.refreshAll(cx);
        return;
      }
      this.job = null;
      if (ask) ask.busy = false;
      app.lastMessage = result.message || (result.ok ? "Git action complete." : null);
      if (result.code === "blocked") {
        this.ask = { kind: "stash-switch", title: `Switch to ${plan.name}`, plan: { ...plan, review: result.changes?.review } };
        // Enter in the field this replaces must not answer it.
        app.handle.focus();
      } else if (result.code === "checked-out") {
        this.ask = { kind: "checked-out", title: "Branch checked out", name: plan.name, worktree: result.worktree };
        app.handle.focus();
      } else if (result.code === "unmerged" && ask?.kind === "delete") {
        ask.force = true;
        ask.state = { ...ask.state, review: result.changes?.review };
      } else if (result.code === "conflict") {
        this.ask = null;
        if (this.open) this.close(cx);
        app.setView("changes", cx);
      } else if (result.ok) {
        this.ask = null;
        if (this.open) this.load(cx);
        else app.handle.focus();
      } else if (ask) {
        ask.error = result.message;
        ask.finished = ["unknown", "stale", "cancelled"].includes(result.code);
        if (ask.finished && this.open) this.stale = true;
      } else if (this.open) {
        this.error = result.message;
      }
      if (!repo.bare && result.changes) app.applyConflictResult(result.changes, cx);
      if (["ok", "unknown", "conflict", "stale"].includes(result.code)) app.refreshAll(cx);
      cx.notify();
    });
  }
}
