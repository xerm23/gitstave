// What the History sections Branches and Remotes show: one `readBranches`
// list for both, its read state, and per section the filter text, the
// filtered rows and the selected key. The popup keeps its own list, because
// it clears that one on close.
//
// Reads run only once a section is entered. While one shows, a refs or
// config watch event queues a reload (one read in flight, one queued, paced
// like History); otherwise the list is only marked stale and the next entry
// reads it. Every read captures the generation and root and drops a result
// whose repository moved. Nothing goes blank: the old list stays drawn until
// the next one is swapped in, and a failed read adds its error above it.
// Nothing here is persisted.
//
// Writes go through `Branches.run` (`app.branches.act` / `openAsk`) with the
// row and the list it was drawn from, so locking, review capture and result
// handling stay in one place.
import { InputState, VirtualListScrollHandle } from "gpui-base";
import { readBranches } from "../branches.js";

export const REF_SECTIONS = ["branches", "remotes"];
const READ_PROCS = 5;

// Remote order: origin first, then by name.
const byRemote = (a, b) => (b === "origin") - (a === "origin") || (a < b ? -1 : a > b ? 1 : 0);

function freshPace() {
  return { lastEvent: 0, delay: 0, lastStart: 0, duration: 0 };
}

export class RefSections {
  constructor(app) {
    this.app = app;
    // The reader, swapped by tests that run without Git.
    this.reader = readBranches;
    this.fields = {
      branches: InputState.new({ placeholder: "Filter branches\u2026" }),
      remotes: InputState.new({ placeholder: "Filter remote branches\u2026" }),
    };
    this.scroll = {
      branches: VirtualListScrollHandle.new(),
      remotes: VirtualListScrollHandle.new(),
    };
    this.focused = null;
    for (const section of REF_SECTIONS) {
      const field = this.fields[section];
      field.on("change", (_e, cx) => {
        this.filter(section);
        cx.notify();
      });
      field.on("focus", () => { this.focused = section; app.fieldFocus(field, true); });
      field.on("blur", () => { if (this.focused === section) this.focused = null; app.fieldFocus(field, false); });
    }
    this.seq = 0;
    this.pace = freshPace();
    this.timer = false;
    this.reset();
  }

  // A repository switch: everything read for the old one goes, and a read in
  // flight is dropped by its sequence number.
  reset() {
    this.seq++;
    this.list = null;
    this.loading = false;
    this.error = null;
    this.stale = false;
    this.busy = false;
    this.again = false;
    this.started = 0;
    this.rows = { branches: [], remotes: [] };
    this.index = { branches: new Map(), remotes: new Map() };
    this.cache = { branches: null, remotes: null };
    this.selected = { branches: null, remotes: null };
    this.press = null;
    this.lastClick = null;
  }

  // The generation moved (`resetLoads`), possibly on the same repository: a
  // read in flight is dropped by its own check, so its busy flag comes back
  // here, or the next entry would only queue behind it. The list stays.
  dropRead() {
    this.seq++;
    this.busy = false;
    this.again = false;
    this.loading = false;
  }

  release() {
    for (const field of Object.values(this.fields)) {
      try { field.release(); } catch {}
    }
  }

  shown() {
    return REF_SECTIONS.includes(this.app.view);
  }

  // The segment counts: null until the list has loaded.
  count(section) {
    if (!this.list) return null;
    return section === "branches" ? this.list.locals.length : this.list.remoteBranches.length;
  }

  query(section) {
    return String(this.fields[section].value() ?? "").trim().toLowerCase();
  }

  // ---- reads -------------------------------------------------------------

  load(cx) {
    const { app } = this;
    const repo = app.repo;
    if (!app.readable()) return;
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    this.again = false;
    this.stale = false;
    this.loading = true;
    this.started = Date.now();
    const seq = ++this.seq, gen = app.gen, root = repo.root;
    cx.notify();
    cx.spawn(async (cx) => {
      let list = null, error = null;
      try { list = await this.reader(repo); }
      catch (e) { error = String(e?.message ?? e); }
      if (this.seq !== seq || !app.current(gen, root)) return;
      this.pace.lastStart = this.started;
      this.pace.duration = Date.now() - this.started;
      this.busy = false;
      this.loading = false;
      if (list) this.swap(list);
      this.error = list ? null : error;
      if (this.again) {
        this.again = false;
        if (this.shown() && !app.hidden()) this.load(cx);
        else this.stale = true;
      }
      cx.notify();
    });
  }

  // A refs or config change: reload while a section shows, otherwise only
  // remember that the list is old.
  changed(cx) {
    const { app } = this;
    if (app.closed) return;
    if (!this.shown() || app.hidden()) {
      if (this.list || this.busy) this.stale = true;
      return;
    }
    const delay = app.paceDelay(this.pace, Date.now(), READ_PROCS);
    if (this.timer) return;
    this.timer = true;
    const gen = app.gen;
    cx.timer.after(delay, (cx) => {
      this.timer = false;
      if (app.closed || app.gen !== gen) return;
      if (this.shown() && !app.hidden()) this.load(cx);
      else this.stale = true;
    });
  }

  // A write finished somewhere: read again if shown, otherwise mark stale.
  refresh(cx) {
    if (this.shown() && !this.app.hidden()) this.load(cx);
    else if (this.list || this.busy) this.stale = true;
  }

  // The next list replaces the old one in one step. An unchanged list keeps
  // the old object, so its rows, selection and action bar stay as they are.
  swap(list) {
    const signature = JSON.stringify([list.head, list.branch, list.locals, list.remoteBranches, list.remotes]);
    if (this.list && this.signature === signature) return;
    this.list = list;
    this.signature = signature;
    for (const section of REF_SECTIONS) {
      this.filter(section);
      const key = this.selected[section];
      if (key && !this.index[section].has(key)) this.selected[section] = null;
    }
  }

  // ---- rows --------------------------------------------------------------

  // Rebuilt when the list or the query changes, never in render.
  filter(section) {
    const list = this.list, query = this.query(section);
    const cached = this.cache[section];
    if (cached && cached.list === list && cached.query === query) return;
    const rows = !list ? [] : section === "branches" ? branchRows(list, query) : remoteRows(list, query);
    this.cache[section] = { list, query };
    this.rows[section] = rows;
    this.index[section] = new Map(rows.map((item) => [item.key, item]));
  }

  item(section, key = this.selected[section]) {
    return key ? this.index[section].get(key) ?? null : null;
  }

  select(section, key, cx) {
    this.selected[section] = key;
    cx.notify();
  }

  move(section, delta, cx) {
    const rows = this.rows[section];
    if (!rows.length) return;
    const at = rows.findIndex((item) => item.key === this.selected[section]);
    const next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + delta));
    this.selected[section] = rows[next].key;
    try { this.scroll[section].scroll_to_item(next, "center"); } catch {}
    cx.notify();
  }

  // ---- input -------------------------------------------------------------

  // The container's left press, as Changes records `changePress`: the
  // list's item click that follows reads its click count.
  pressed(e) {
    this.press = e;
    this.app.handle.focus();
  }

  // A row click from the list drawn for `list`. A click from an older list,
  // or from a section no longer shown, is dropped. A second press on the same
  // row in the same generation is a double-click: it checks the row out.
  click(section, key, list, cx) {
    const press = this.press;
    this.press = null;
    const previous = this.lastClick;
    this.lastClick = null;
    const { app } = this;
    if (app.view !== section || this.list !== list) return;
    const item = this.item(section, key);
    if (!item) return;
    if (press?.click_count === 2 && previous?.key === key && previous.gen === app.gen && previous.list === list) {
      this.selected[section] = key;
      this.checkout(section, cx);
      cx.notify();
      return;
    }
    if (press?.click_count > 2) return;
    this.lastClick = { key, gen: app.gen, list };
    this.select(section, key, cx);
  }

  // Double-click, Enter and the action bar's Checkout: the checkout dialog
  // for the selected row. The current branch, and a remote branch it already
  // tracks, have nothing to check out.
  checkout(section, cx) {
    const item = this.item(section);
    const { app } = this;
    if (!item || !this.list || (item.group !== "local" && item.group !== "remote")) return;
    if (item.row.head || (app.repo?.bare && !item.row.worktree)) return;
    if (item.group === "remote" && item.trackedBy && item.trackedBy === this.list.branch) return;
    app.branches.openCheckout([item], this.list, cx);
  }

  // The section's keys, after the dialogs have had theirs. Returns true when
  // the key was used.
  key(section, key, cx) {
    if (key === "down" || key === "up") { this.move(section, key === "down" ? 1 : -1, cx); return true; }
    if (key === "enter") { this.checkout(section, cx); return true; }
    if (key === "/") { this.fields[section].focus(); return true; }
    // An open header menu closes before the selection does.
    const menu = this.app.remoteOpen || this.app.worktreesOpen;
    if (key === "escape" && !menu && this.selected[section]) { this.select(section, null, cx); return true; }
    return false;
  }

  // The filter field's own keys: Escape clears the text first and only then
  // hands the keyboard back, the arrows walk the filtered rows.
  fieldKey(key, cx) {
    const section = this.focused;
    if (!section) return false;
    const field = this.fields[section];
    if (key === "escape") {
      if (this.query(section)) {
        field.set_value("");
        this.filter(section);
        cx.notify();
      } else {
        field.blur();
        this.app.handle.focus();
      }
      return true;
    }
    if (key === "down" || key === "up") { this.move(section, key === "down" ? 1 : -1, cx); return true; }
    if (key === "enter") { this.checkout(section, cx); return true; }
    return false;
  }
}

function branchRows(list, query) {
  const rows = [];
  for (const row of list.locals) {
    if (query && !`${row.name} ${row.upstream ?? ""} ${row.worktree ?? ""} ${row.subject ?? ""}`.toLowerCase().includes(query)) continue;
    rows.push({ key: `local:${row.name}`, group: "local", row });
  }
  return rows;
}

// One header per remote, origin first, each followed by its branches. A
// remote branch whose remote Git could not name groups under its first
// path segment.
function remoteRows(list, query) {
  const trackedBy = new Map();
  for (const local of list.locals) {
    if (local.upstream && !trackedBy.has(local.upstream)) trackedBy.set(local.upstream, local.name);
  }
  const groups = new Map();
  for (const remote of list.remotes) groups.set(remote.name, { remote, branches: [] });
  for (const row of list.remoteBranches) {
    const name = row.remote ?? row.name.split("/")[0];
    if (!groups.has(name)) groups.set(name, { remote: { name, url: "", missing: true }, branches: [] });
    groups.get(name).branches.push(row);
  }
  const rows = [];
  for (const name of [...groups.keys()].sort(byRemote)) {
    const { remote, branches } = groups.get(name);
    const headerMatch = !query || `${remote.name} ${remote.url ?? ""}`.toLowerCase().includes(query);
    const items = [];
    for (const row of branches) {
      const tracked = trackedBy.get(row.ref) ?? null;
      if (!headerMatch && !`${row.name} ${row.subject ?? ""} ${tracked ?? ""}`.toLowerCase().includes(query)) continue;
      items.push({ key: `remote:${row.name}`, group: "remote", row, trackedBy: tracked });
    }
    if (!headerMatch && !items.length) continue;
    rows.push({ key: `remotehost:${remote.name}`, group: "remotehost", row: remote, count: branches.length });
    rows.push(...items);
  }
  return rows;
}
