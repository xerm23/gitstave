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

// The checkout dialog's choice for local changes. Keep and Stash are
// remembered per common Git directory; Discard never is.
export const LOCAL_CHOICES = ["keep", "stash", "discard"];
const localKey = (repo) => `gitstave.checkout.${repo.commonDir ?? repo.gitDir}`;

export function localPreference(repo, choice) {
  try {
    if (choice) {
      if (choice !== "discard") localStorage.setItem(localKey(repo), choice);
      return choice;
    }
    return localStorage.getItem(localKey(repo)) === "stash" ? "stash" : "keep";
  } catch { return choice ?? "keep"; }
}

// The counts of a Changes list in distinct files, and whether there is
// anything local at all: `changed` tracked files, `staged` of them with a
// staged change (a file staged and unstaged at once counts once, as staged),
// `untracked` and `conflicts`. The dialog takes them from the same Changes
// read as the review it sends.
export function localCounts(changes) {
  const groups = changes?.groups ?? {};
  const rows = [];
  for (const [key, group] of [["staged", "staged"], ["unstaged", "unstaged"], ["conflicts", "conflict"], ["conflict", "conflict"]]) {
    for (const entry of groups[key] ?? []) rows.push([entry, group]);
  }
  if (!rows.length) for (const entry of changes?.entries ?? []) rows.push([entry, entry.group]);
  if (!rows.length) {
    const staged = changes?.stagedCount ?? 0, unstaged = changes?.unstagedCount ?? 0;
    const untracked = changes?.untrackedCount ?? 0, conflicts = changes?.conflictCount ?? 0;
    return { changed: staged + unstaged, staged, untracked, conflicts, any: staged + unstaged + untracked + conflicts > 0 };
  }
  const staged = new Set(), changed = new Set(), untracked = new Set(), conflicts = new Set();
  for (const [entry, group] of rows) {
    const path = entry.path;
    if (group === "conflict" || group === "conflicts" || entry.conflict) conflicts.add(path);
    else if (group === "staged") { staged.add(path); changed.add(path); }
    else if (entry.untracked || entry.code === "?") untracked.add(path);
    else changed.add(path);
  }
  for (const path of conflicts) changed.delete(path);
  // A file removed from the index but still on disk shows twice: staged and
  // untracked. It is one file, a changed one.
  for (const path of [...changed, ...conflicts]) untracked.delete(path);
  const counts = { changed: changed.size, staged: [...staged].filter((path) => changed.has(path)).length,
    untracked: untracked.size, conflicts: conflicts.size };
  return { ...counts, any: counts.changed + counts.untracked + counts.conflicts > 0 };
}

// What the dialog's picked item checks out: a local branch (picked, or the
// one that already tracks the picked remote branch), a new tracking branch,
// or a commit in detached HEAD.
export function checkoutTarget(ask) {
  const item = ask.items[ask.pick] ?? ask.items[0];
  const { group, row } = item;
  if (group === "commit") return { item, commit: row };
  if (group === "local") return { item, local: row };
  const tracker = ask.list.locals.find((local) => local.upstream === row.ref)
    ?? (item.trackedBy ? ask.list.locals.find((local) => local.name === item.trackedBy) : null);
  if (tracker) return { item, local: tracker, remote: row };
  return { item, remote: row };
}

// Whether the dialog shows the local-name field.
export function checkoutField(ask) {
  const { local, remote } = checkoutTarget(ask);
  return Boolean(remote && !local);
}

// A typed local name that is already taken by a branch that does not track
// the picked remote branch, or null.
export function nameClash(ask, name) {
  const { remote, local } = checkoutTarget(ask);
  if (!remote || local) return null;
  const existing = ask.list.locals.find((item) => item.name === name);
  return existing && existing.upstream !== remote.ref ? existing : null;
}

export class Branches {
  constructor(app) {
    this.app = app;
    this.writes = new Set();
    this.field = InputState.new({ placeholder: "Search branches, tags and remotes\u2026" });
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
    // Enter in the search field checks the selected row out.
    this.field.on("submit", (_e, cx) => { if (this.enter(cx)) cx.notify(); });
    // The checkout dialog's Enter is the field's own submit while it has
    // the keyboard.
    this.inputFocused = false;
    this.input.on("focus", () => { this.inputFocused = true; });
    this.input.on("blur", () => { this.inputFocused = false; });
    // The name-clash note follows the typed name.
    this.input.on("change", (_e, cx) => { if (this.ask?.kind === "checkout") cx.notify(); });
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
    this.pending = null;
    this.press = null;
    this.lastClick = null;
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
    });
  }

  filter() {
    const query = this.field.value().trim().toLowerCase();
    this.rows = [];
    if (!this.list) return;
    const groups = [
      ["local", "Local", this.list.locals, (row) => `${row.upstream ?? ""} ${row.worktree ?? ""}`, "New branch\u2026", "new-branch"],
      ["remote", "Remote branches", this.list.remoteBranches, () => ""],
      ["tag", "Tags", this.list.tags, () => "", "New tag\u2026", "new-tag"],
      ["remotehost", "Remotes", this.list.remotes, (row) => row.url, "Add remote\u2026", "remote-add"],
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

  // A row click in the popup's list `list`. A second press on the same row
  // of the same list in the same generation is a double-click: Checkout.
  clickRow(item, list, cx) {
    const press = this.press;
    this.press = null;
    const previous = this.lastClick;
    this.lastClick = null;
    const { gen } = this.app;
    if (press?.click_count === 2 && previous?.key === item.key && previous.gen === gen && previous.list === list) {
      this.selected = item;
      this.act("checkout", item, list, cx);
      cx.notify();
      return;
    }
    if (press?.click_count > 2) return;
    this.lastClick = { key: item.key, gen, list };
    this.select(item, cx);
  }

  // Enter in the popup: Checkout for the selected row.
  enter(cx) {
    if (!this.open || this.ask || !this.selected?.row || !this.list) return false;
    this.act("checkout", this.selected, this.list, cx);
    return true;
  }

  // What a write from `list` carries: the HEAD and branch it was read at, and
  // the Changes review when it still describes them.
  snapshot(list) {
    if (!list) return null;
    const { head, branch } = list;
    return { head, branch, review: this.review(head, branch) };
  }

  review(head, branch) {
    const { changes } = this.app;
    return changes.head === head && changes.branch === branch ? changes.review : null;
  }

  // `row` and `list` are what the user picked from: the popup's list or a
  // History section's. The ask keeps both, so its confirmation reads nothing
  // that moved since.
  openAsk(kind, row, list, cx) {
    const state = this.snapshot(list);
    if (!state || this.job || this.app.writing || this.app.worktreeLocked()) return;
    const ask = { kind, row, list, title: titles[kind], state, remotes: list.remotes };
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
    // A dialog over the popup hands the keyboard back to the popup's field.
    if (this.open) this.field.focus();
    else this.app.handle.focus();
    if (this.open && (!this.list || this.stale)) this.load(cx);
    cx.notify();
  }

  // The popup's Checkout (button, Enter, double-click) for `item` of `list`:
  // the checkout dialog, as everywhere else. The current branch, and a remote
  // branch it already tracks, have nothing to check out.
  checkout(item, list, cx) {
    const { group, row } = item ?? {};
    if (!row || !list || (group !== "local" && group !== "remote")) return;
    if (row.worktree) return this.app.selectWorktree(row.worktree, cx);
    if (row.head || this.app.repo?.bare) return;
    if (group === "remote" && !row.branch) {
      this.error = "Git could not identify an upstream for this tracking ref.";
      if (!this.open) this.app.lastMessage = this.error;
      cx.notify();
      return;
    }
    const tracker = group === "remote" ? list.locals.find((local) => local.upstream === row.ref) : null;
    if (tracker?.head) return;
    this.openCheckout([{ ...item, trackedBy: tracker?.name ?? null }], list, cx);
  }

  historyCheckout(menu, source, cx) {
    const { app } = this;
    if (!app.current(menu.gen, menu.root) || app.worktreeLocked()) return;
    // The History label carries the name only (a remote one can itself
    // contain slashes): the dialog resolves it through a fresh list.
    const local = source.kind === "branch";
    // "Open that worktree": a branch held by another worktree is opened there.
    const wt = local && app.worktrees.find((wt) => wt.branch === source.name && !wt.current && wt.prunable === null);
    if (wt) return app.selectWorktree(wt.path, cx);
    return this.resolveCheckout({ names: local ? [] : [source.name], locals: local ? [source.name] : [],
      hash: menu.hash, gen: menu.gen, root: menu.root, head: menu.head, branch: menu.branch }, cx);
  }

  // The row menu's "Checkout commit...": the checkout dialog on the commit
  // alone, with the state the menu captured. Unlike a double-click it offers
  // the commit HEAD points at while HEAD is on a branch, since detaching is
  // the point; HEAD already detached there has nothing to do.
  commitCheckout(menu, cx) {
    const { app } = this;
    if (!app.current(menu.gen, menu.root) || app.worktreeLocked() || app.repo?.bare) return;
    return this.resolveCheckout({ names: [], locals: [], hash: menu.hash, gen: menu.gen, root: menu.root,
      head: menu.head, branch: menu.branch, commit: { short: menu.short, subject: menu.subject, detach: true } }, cx);
  }

  // The checkout dialog for the labels of one History row: local ones
  // (`locals`), then remote ones (`names`), then, when `commit` is given
  // ({ short, subject, detach? }), the commit itself in detached HEAD. A
  // fresh list names each branch; one that moved off the row's commit is left
  // out, and so is a remote branch the branch checked out here already
  // tracks, and the commit when HEAD already points at it (with `detach`,
  // only when HEAD is detached there). With nothing left, nothing opens.
  resolveCheckout(source, cx) {
    const { app } = this;
    const repo = app.repo;
    if (!app.current(source.gen, source.root) || repo.bare || this.ask || this.job || app.worktreeLocked()) return;
    const request = this.pending = source;
    cx.spawn(async (cx) => {
      let list = null, error = null;
      // The sections' reader, which tests running without Git swap.
      try { list = await (app.refSections?.reader ?? readBranches)(repo); }
      catch (e) { error = String(e?.message ?? e); }
      if (this.pending !== request || !app.current(source.gen, source.root)) return;
      this.pending = null;
      const fallback = (message) => {
        if (message) app.lastMessage = message;
        cx.notify();
      };
      if (!list) return fallback(error);
      if (list.head !== source.head || list.branch !== source.branch) {
        return fallback("The worktree changed. Review it again.");
      }
      const items = [];
      let moved = false;
      for (const name of source.locals ?? []) {
        const row = list.locals.find((item) => item.name === name);
        if (!row || row.sha !== source.hash) { moved = true; continue; }
        if (row.head) continue;
        items.push({ key: `local:${row.name}`, group: "local", row });
      }
      for (const name of source.names) {
        const row = list.remoteBranches.find((item) => item.name === name);
        if (!row || row.sha !== source.hash) { moved = true; continue; }
        const tracker = list.locals.find((local) => local.upstream === row.ref);
        if (tracker?.head) continue;
        items.push({ key: `remote:${row.name}`, group: "remote", row, trackedBy: tracker?.name ?? null });
      }
      const atHead = list.head === source.hash;
      if (source.commit && (!atHead || (source.commit.detach && list.branch))) {
        items.push({ key: `commit:${source.hash}`, group: "commit",
          row: { sha: source.hash, short: source.commit.short, subject: source.commit.subject ?? "" } });
      }
      if (!items.length) {
        return fallback(moved ? "The branch moved. Review it again."
          : source.commit?.detach && atHead ? `HEAD is already detached at ${source.commit.short}.` : null);
      }
      // A dialog or write that started meanwhile keeps the screen.
      if (this.ask || this.job || app.writing || app.worktreeLocked()) return fallback(null);
      this.openCheckout(items, list, cx);
    });
  }

  // The checkout dialog for `items` (one row, or a graph row's remote
  // labels) of `list`. It captures HEAD, the branch and the Changes review
  // that matches them; the write carries these and each row's SHA. The
  // counts it shows come from that same Changes read, never a later one, and
  // without a matching review it has none: the write keeps local changes.
  openCheckout(items, list, cx) {
    const { app } = this;
    const state = this.snapshot(list);
    if (!state || !items.length || this.ask || this.job || app.writing || app.worktreeLocked()) return;
    const counts = state.review ? localCounts(app.changes) : null;
    const ask = { kind: "checkout", items, pick: 0, list, state, counts, local: localPreference(app.repo) };
    if (items.length === 1) {
      const { local } = checkoutTarget(ask);
      if (local?.head) return;
      if (local?.worktree) {
        this.ask = { kind: "checked-out", title: "Branch checked out", name: local.name, worktree: local.worktree };
        app.handle.focus();
        cx.notify();
        return;
      }
    }
    // A bare repository has nothing to check out, only worktrees to open.
    if (app.repo.bare) return;
    this.ask = ask;
    this.pickCheckout(0, cx);
  }

  pickCheckout(index, cx) {
    const ask = this.ask;
    if (ask?.kind !== "checkout" || ask.busy || !ask.items[index]) return;
    ask.pick = index;
    ask.error = null;
    const { local, remote } = checkoutTarget(ask);
    if (remote && !local) {
      this.input.set_value(remote.branch ?? "");
      this.input.focus();
    } else this.app.handle.focus();
    cx.notify();
  }

  setLocal(choice, cx) {
    const ask = this.ask;
    if (ask?.kind !== "checkout" || ask.busy || !LOCAL_CHOICES.includes(choice)) return;
    if (!ask.counts?.any) return;
    ask.local = choice;
    if (!ask.finished) ask.error = null;
    cx.notify();
  }

  // Up and Down walk the local-changes choices. They stop at the ends, so
  // Up from Don't change never lands on Discard.
  moveLocal(delta, cx) {
    const ask = this.ask;
    if (ask?.kind !== "checkout") return;
    const at = LOCAL_CHOICES.indexOf(ask.local);
    const next = LOCAL_CHOICES[Math.max(0, Math.min(LOCAL_CHOICES.length - 1, at + delta))];
    if (next !== ask.local) this.setLocal(next, cx);
  }

  confirmCheckout(ask, cx) {
    const { app } = this;
    const { local, remote, commit } = checkoutTarget(ask);
    if (local?.worktree) return app.selectWorktree(local.worktree, cx);
    if (local?.head) return;
    const choice = ask.counts?.any ? ask.local : "keep";
    let plan;
    if (commit) plan = { mode: "detach", targetSha: commit.sha };
    else if (local) plan = { mode: "switch", name: local.name, targetSha: local.sha };
    else if (!remote.branch) {
      ask.error = "Git could not identify an upstream for this tracking ref.";
      return cx.notify();
    } else {
      const name = this.input.value().trim();
      const existing = ask.list.locals.find((item) => item.name === name);
      if (!name) { ask.error = "Enter a name for the local branch."; return cx.notify(); }
      if (existing && existing.upstream !== remote.ref) {
        ask.error = `A local branch named ${name} already exists. Enter another name.`;
        return cx.notify();
      }
      if (existing?.worktree) return app.selectWorktree(existing.worktree, cx);
      plan = existing ? { mode: "switch", name, targetSha: existing.sha }
        : { mode: "track", name, start: remote.ref, targetSha: remote.sha };
    }
    localPreference(app.repo, choice);
    return this.run(cx, writeSwitch, null, { ...ask.state, ...plan, local: choice });
  }

  historyCreate(ask, name, cx) {
    const state = { head: ask.head, branch: ask.branch, review: this.review(ask.head, ask.branch) };
    this.app.dismissCommitDialog();
    this.ask = { kind: "new-branch", title: "New branch", state, switchTo: true,
      start: ask.hash, targetSha: ask.hash, startLabel: ask.short };
    this.input.set_value(name);
    this.confirm(cx);
  }

  // An action bar's button: `item` is the row it was drawn for and `list` the
  // list that row came from.
  act(action, item, list, cx) {
    const row = item?.row;
    const state = this.snapshot(list);
    if (!row || !state) return;
    if (action === "checkout") return this.checkout(item, list, cx);
    if (action === "fetch" || action === "prune") {
      return this.run(cx, writeRemote, action, { name: row.name, destination: row });
    }
    const plan = { ...state, name: row.name, sha: row.sha, reviewedUpstream: row.upstream };
    if (action === "fast-forward") {
      plan.source = row.upstream;
      plan.sourceSha = [...list.locals, ...list.remoteBranches].find((item) => item.ref === row.upstream)?.sha;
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
      case "checkout": return this.confirmCheckout(ask, cx);
      case "checked-out": return this.app.selectWorktree(ask.worktree, cx);
      case "new-branch": return this.run(cx, writeSwitch, null, {
        ...state, name, mode: "create", stay: !ask.switchTo, start: ask.start, targetSha: ask.targetSha,
        track: Boolean(row?.remote && row.branch === name),
      });
      case "rename": return this.run(cx, writeBranch, "rename", { ...branch, to: name });
      case "upstream": {
        const source = ask.list ?? this.list;
        const [target, another] = [...source.locals, ...source.remoteBranches].filter((item) =>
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
      const detached = plan?.mode === "detach" && ask?.kind === "checkout" ? checkoutTarget(ask).commit : null;
      const done = detached ? `Checked out ${detached.short} (detached HEAD).` : "Git action complete.";
      app.lastMessage = result.message || (result.ok ? done : null);
      // A switch that kept its stash names it, whatever the outcome.
      if (result.stash?.name && !app.lastMessage?.includes(result.stash.name)) {
        app.lastMessage = `${app.lastMessage ?? ""} Kept as ${result.stash.name}.`.trim();
      }
      if (result.code === "blocked" && ask?.kind === "checkout") {
        // The dialog stays: under Don't change the other choices are the way on.
        ask.error = !plan.local || plan.local === "keep"
          ? "Local changes would be overwritten. Choose Stash and reapply or Discard."
          : result.message;
        // The fresh review and its counts replace the old ones together, so
        // the dialog shows what a Discard from here would send.
        const review = result.changes?.review;
        if (review && result.changes.head === ask.state.head && result.changes.branch === ask.state.branch) {
          ask.state = { ...ask.state, review };
          ask.counts = localCounts(result.changes);
        }
      } else if (result.code === "checked-out") {
        this.ask = { kind: "checked-out", title: "Branch checked out", name: plan.name, worktree: result.worktree };
        app.handle.focus();
      } else if (result.code === "unmerged" && ask?.kind === "delete") {
        ask.force = true;
        ask.state = { ...ask.state, review: result.changes?.review };
      } else if (result.code === "conflict") {
        // The reapply conflicted: the kept stash is named like a stash
        // apply's, and Changes opens on the conflicts.
        const changes = result.changes;
        if (result.stash && changes && !changes.operation && changes.conflictCount) {
          app.stashConflict = {
            name: result.stash.name, head: changes.head,
            stages: new Map((changes.groups?.conflicts ?? []).map((file) => [file.path, JSON.stringify(file.stages)])),
          };
        }
        this.ask = null;
        if (this.open) this.close(cx);
        app.setView("changes", cx);
      } else if (result.ok) {
        this.ask = null;
        // A checkout is done with the popup; other writes keep it open.
        if (this.open && ask?.kind === "checkout") this.close(cx);
        else if (this.open) this.load(cx);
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
