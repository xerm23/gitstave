// Owns the prompt and workspace for the current worktree. The shared record
// is claimed in one script turn, before painting the prompt in its owner.
import { openOverlay, panes, settings, shared, setShared } from "herdr";
import { readConflicts, conflictSideNames, readConflictDigest, readConflictText, writeConflict } from "../conflicts.js";
import { asPath } from "../git.js";
import { rowButtonAt } from "./conflict-view.js";
import { openWithDefault } from "./outside.js";
import { packPaths, unpackPaths } from "./shared-paths.js";
import { keyboardHere, tabShowing } from "./showing.js";

const promptKey = "gitstave.prompted";
/** Where a merge tool copy leaves its command for the workspace that opened
 *  it; the reply goes under the same key plus ".reply". */
export const mergeCommandKey = (token) => `gitstave.merge.${token}`;
/** Drops both keys of a merge tool: when it closes, and when the workspace
 *  opens another one in its place. */
export function clearMergeKeys(token) {
  setShared(mergeCommandKey(token), null);
  setShared(`${mergeCommandKey(token)}.reply`, null);
}
export const conflictLockReason = "Finish resolving conflicts in Changes.";
const READ_LIMIT_MS = 180_000;
const records = () => shared(promptKey) ?? {};
const pathKey = (value) => {
  const path = asPath(value).replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
  return /^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path;
};

// Only the shared copy holds packed path lists.
const recordOf = (key) => {
  const found = records()[key];
  return found && { ...found, paths: unpackPaths(found.paths), firstPaths: found.firstPaths && unpackPaths(found.firstPaths) };
};

function update(key, value) {
  const next = value && { ...value, paths: packPaths(value.paths), firstPaths: value.firstPaths && packPaths(value.firstPaths) };
  const all = records();
  if (JSON.stringify(all[key]) === JSON.stringify(next)) return;
  const changed = { ...all };
  if (next) changed[key] = next;
  else delete changed[key];
  setShared(promptKey, changed);
}

function identity(changes, previous) {
  const op = changes.operation;
  if (!op) {
    const paths = changes.conflicts.map(({ path }) => path);
    const current = new Set(paths);
    const overlaps = previous?.paths.some((path) => current.has(path));
    const firstPaths = previous?.firstPaths && (!paths.length || overlaps) ? previous.firstPaths : paths;
    return JSON.stringify([changes.head, firstPaths]);
  }
  const sequence = op.step != null && ["rebase", "am", "cherry-pick", "revert"].includes(op.name);
  return JSON.stringify([op.name, op.startHead ?? changes.head, sequence ? null : op.target]);
}

function stepKey(changes) {
  const op = changes.operation;
  return JSON.stringify([changes.head, op?.step, op?.target]);
}

function workingAgent(root, worktrees) {
  const base = pathKey(root);
  const nested = worktrees.map(({ path }) => pathKey(path)).filter((path) => path.startsWith(base + "/"));
  return panes().find((pane) => {
    if (!pane.cwd || pane.status !== "working") return false;
    const cwd = pathKey(pane.cwd);
    return cwd === base || (cwd.startsWith(base + "/") &&
      !nested.some((path) => cwd === path || cwd.startsWith(path + "/")));
  });
}

// What each button of a file's row can do for that file. Use HEAD and Use
// incoming take a side, which is a deletion when that side deleted the file.
// Marking a file resolved as it is lives in the merge tool.
export function fileActions(file) {
  const has = (stage) => file.stages.some((entry) => entry.stage === stage);
  const open = !file.resolved && !file.submodule;
  return {
    head: open, incoming: open,
    open: !file.submodule && file.fileMode !== "000000",
    merge: open && has(2) && has(3) && /^100/.test(file.fileMode ?? ""),
    undo: Boolean(file.resolved && file.undo && !file.submodule),
  };
}

// The write behind Use HEAD (`side` "head") or Use incoming.
export function sideAction(file, side) {
  const has2 = file.stages.some(({ stage }) => stage === 2), has3 = file.stages.some(({ stage }) => stage === 3);
  if (has2 && has3) return side === "head" ? "side2" : "side3";
  if (!has2 && !has3) return "delete";
  return (side === "head" ? has2 : has3) ? "keep" : "delete";
}

// Whole-file writes that replace or recreate the file check the bytes they
// were asked about.
const replaces = (action, file) => ["side2", "side3", "delete"].includes(action)
  || (action === "keep" && file.fileMode === "000000");
const sameFile = (a, b) => JSON.stringify([a.path, a.resolved, a.undo, a.submodule, a.fileMode, a.stages])
  === JSON.stringify([b.path, b.resolved, b.undo, b.submodule, b.fileMode, b.stages]);
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

export class ConflictWorkspace {
  constructor(app) {
    this.app = app;
    this.press = null;
    this.reset();
  }

  reset() {
    this.prompt = this.manual = this.ask = null;
    this.fresh = this.unprompted = false;
  }

  key() {
    const dir = this.app.repo?.gitDir;
    return dir ? pathKey(dir) : null;
  }

  locked() {
    const key = this.key();
    if (!key || !this.app.validated) return false;
    const record = records()[key];
    if (this.manual?.key === key && record?.choice !== "later") return true;
    return record?.choice === "manual";
  }

  sync(cx, { fresh = false, dirty = false, suppressPrompt = false } = {}) {
    const app = this.app, key = this.key(), c = app.changes;
    if (fresh) this.fresh = true;
    if (!key || !this.fresh || !app.readable() || !c.review) return;
    if (fresh) app.agentJob.prune(cx);
    if (app.agentJob.locked()) {
      app.agentJob.progress(app.agentJob.job(), c.conflicts);
      if (this.prompt || this.manual || this.ask) {
        this.prompt = this.manual = this.ask = null;
        cx.notify();
      }
      return;
    }
    let record = recordOf(key);
    if (!fresh) {
      if (!this.showing()) return;
      if (this.unprompted) {
        // Another tab was in front when the conflict was read.
        this.unprompted = false;
        app.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
        return;
      }
      if (this.prompt && (record?.choice ?? null) !== this.prompt.previousChoice) {
        this.prompt = null;
        cx.notify();
      }
      if (record?.choice === "later" && this.manual) {
        this.manual = this.ask = null;
        cx.notify();
      } else if (record?.choice === "manual" && !this.manual && record.id === identity(c, record)) {
        this.enterManual(record, cx);
        this.load(cx);
      }
      return;
    }
    this.unprompted = false;
    const paths = c.conflicts.map((entry) => entry.path);
    const previous = record ?? this.manual;
    const id = identity(c, previous), step = stepKey(c);
    if (record && (record.id !== id || (!c.operation && !paths.length))) {
      update(key, undefined);
      record = null;
    }
    if (this.manual && (this.manual.key !== key || this.manual.id !== id || record?.choice === "later")) {
      this.manual = this.ask = null;
      cx.notify();
    }
    if (this.prompt && (this.prompt.key !== key || this.prompt.id !== id || !paths.length ||
        (record?.choice ?? null) !== this.prompt.previousChoice)) {
      this.prompt = null;
      cx.notify();
    }
    if (paths.length && !record && !this.manual && !suppressPrompt && !this.showing()) {
      this.unprompted = true;
    } else if (paths.length && !record) {
      const firstPaths = !c.operation && previous?.id === id ? previous.firstPaths : paths;
      record = { id, step, paths, firstPaths, choice: this.manual ? "manual" : suppressPrompt ? "later" : null };
      update(key, record);
      if (!record.choice) this.openPrompt(cx, keyboardHere(app));
    } else if (record && paths.length) {
      const next = record.step === step ? [...new Set([...record.paths, ...paths])] : paths;
      record = { ...record, step, paths: next };
      update(key, record);
    }
    if (record?.choice === "manual" && !this.manual) this.enterManual(record, cx);
    if (!this.manual) return;
    if (paths.length && this.manual.step !== step) {
      this.manual.step = step;
      this.manual.paths = record?.paths ?? paths;
      this.ask = null;
    } else if (record?.step === step) {
      this.manual.paths = record.paths;
    }
    if (dirty || this.manual.loadedStaged !== c.review.staged || this.manual.loadedStep !== step) this.load(cx);
  }

  showing() {
    return !this.app.hidden() && tabShowing();
  }

  openPrompt(cx, focus = true) {
    const app = this.app, key = this.key(), c = app.changes;
    if (!key || !app.readable() || !c.conflictCount || !c.review || app.hidden() || app.agentJob.locked()) return;
    const agent = workingAgent(app.repo.root, app.worktrees);
    const record = recordOf(key);
    this.prompt = { key, id: identity(c, record), count: c.conflictCount, operation: c.operation,
      previousChoice: record?.choice ?? null,
      working: agent ? agent.program?.name ?? agent.app ?? agent.title ?? "An agent" : null,
      choice: "agent" };
    if (focus) app.handle.focus();
    app.agentJob.loadAgents(this.prompt, cx);
    cx.notify();
  }

  choose(choice, cx) {
    const { app, prompt } = this;
    if (!prompt || this.key() !== prompt.key || identity(app.changes, recordOf(prompt.key)) !== prompt.id) return;
    if (app.agentJob.locked()) return;
    const existing = recordOf(prompt.key);
    if ((existing?.choice ?? null) !== prompt.previousChoice) {
      this.prompt = null;
      cx.notify();
      return;
    }
    const c = app.changes;
    const record = existing?.id === prompt.id ? existing
      : { id: prompt.id, step: stepKey(c), paths: c.conflicts.map(({ path }) => path),
        firstPaths: c.conflicts.map(({ path }) => path) };
    if (choice === "agent" && !app.agentJob.start(app.agentJob.catalog?.selected, c, cx)) return;
    this.prompt = null;
    if (choice === "abort") {
      this.openChoice(record, this.manual ? "manual" : "later");
      app.requestOperation("abort", cx, Boolean(this.manual));
    } else if (choice === "agent") {
      this.openChoice(record, "agent");
      this.manual = this.ask = null;
    } else if (choice === "manual") {
      this.enterManual(this.openChoice(record, "manual"), cx);
      app.setView("changes", cx);
      this.load(cx);
    } else {
      this.openChoice(record, this.manual ? "manual" : "later");
    }
    app.handle.focus();
    cx.notify();
  }

  openChoice(record, choice) {
    const next = { ...record, choice };
    update(this.key(), next);
    return next;
  }

  enterManual(record, cx) {
    // `pending` maps a path to its write, `{ state, button }`: running
    // ("writing") or landed while the list still shows the file before it
    // ("landed"), and the row's button that started it, if any. The row draws
    // a spinner for it and outlines that button.
    this.manual = { ...record, key: this.key(), files: new Map(), sides: null, loading: true, pending: new Map() };
    const app = this.app;
    app.fileHistory = app.commitMenu = app.recentCommitAsk = null;
    app.discardAsk = app.discardRowsAsk = app.restoreAsk = app.stashAsk = app.dropAsk = app.operationAsk = null;
    if (app.rowAsk && !app.rowAsk.busy) app.dismissCommitDialog();
    cx.notify();
  }

  takeOver(cx, previousPaths = []) {
    const key = this.key(), c = this.app.changes;
    if (!key || !this.app.readable() || !c.review || this.app.agentJob.locked()) return;
    const previous = recordOf(key);
    const paths = [...new Set([...previousPaths, ...c.conflicts.map(({ path }) => path)])];
    const record = { id: identity(c, previous), step: stepKey(c), paths, firstPaths: previous?.firstPaths ?? paths };
    this.enterManual(this.openChoice(record, "manual"), cx);
    this.app.setView("changes", cx);
    this.load(cx);
  }

  leave(cx) {
    const key = this.key(), record = recordOf(key);
    if (record?.choice === "manual") this.openChoice(record, "later");
    this.manual = this.ask = this.prompt = null;
    cx.notify();
  }

  // Files and sides are read aside and swapped in together, so the screen
  // keeps what it showed, and a write the state it was drawn from, until then.
  // An unchanged list keeps its object. One read runs at a time: in a storm
  // of events the next one waits.
  load(cx) {
    const { app, manual } = this;
    const { repo, gen, changes } = app, root = repo.root;
    if (manual.read?.gen === gen && manual.read.busy && Date.now() - manual.read.started < READ_LIMIT_MS) {
      manual.again = true;
      return;
    }
    const read = { gen, started: Date.now(), busy: true };
    const { review } = changes, step = stepKey(changes), paths = manual.paths;
    manual.loading = true;
    manual.again = false;
    manual.read = read;
    manual.loadedStaged = review.staged;
    manual.loadedStep = step;
    const landed = [...manual.pending].filter(([, write]) => write.state === "landed");
    const settle = () => { for (const [path, write] of landed) if (manual.pending.get(path) === write) manual.pending.delete(path); };
    cx.spawn(async (cx) => {
      const current = () => this.manual === manual && manual.read === read && app.current(gen, root);
      try {
        const [files, sides] = await Promise.all([
          readConflicts(repo, changes, paths),
          changes.conflictCount && (manual.namesStep !== step || !manual.sides)
            ? conflictSideNames(repo, changes) : manual.sides,
        ]);
        if (!current()) return;
        const list = [...files].sort(byPath);
        const old = manual.list;
        const same = old && old.length === list.length && old.every((file, i) => sameFile(file, list[i]));
        Object.assign(manual, {
          changes, review, files: new Map((same ? old : list).map((file) => [file.path, file])),
          sides: app.stashConflict ? [sides?.[0], "Stashed changes"] : sides, namesStep: step,
          list: same ? old : list, landedStep: step, error: null,
        });
        settle();
      } catch (error) {
        if (current()) {
          manual.error = String(error?.message ?? error);
          manual.loadedStep = null;
          settle();
        }
      } finally {
        read.busy = false;
        if (this.manual === manual && manual.read === read) {
          manual.loading = false;
          // The repository was opened again meanwhile: the next sync reloads.
          if (!app.current(gen, root)) manual.loadedStep = null;
          else if (manual.again) this.load(cx);
          cx.notify();
        }
      }
    });
  }

  // Whether Changes has moved on from the drawn state. A write from it would
  // be refused, and Continue would act on something that is not on screen.
  outdated() {
    const { manual } = this, { changes } = this.app;
    return Boolean(manual?.changes && (manual.review?.staged !== changes.review?.staged || manual.landedStep !== stepKey(changes)));
  }

  // Whether HEAD or the operation's step moved past the drawn list. Rows
  // stay usable while only the index moved: their writes check their own
  // file's stages, not the whole index.
  stepMoved() {
    const { manual } = this, { changes } = this.app;
    return Boolean(manual?.changes && manual.landedStep !== stepKey(changes));
  }

  // Whether the rows may act. A newer index that one of their own writes
  // made keeps them usable while the list catches up, since each row's write
  // checks its own file's stages; any other newer state does not.
  rowsOutdated() {
    return this.stepMoved() || (this.outdated() && !this.busy());
  }

  // The row button whose write `path` is waiting for, or null.
  pressed(path) {
    return this.manual?.pending?.get(path)?.button ?? null;
  }

  // Whether a row's write is still running or has not reached the list yet.
  busy(path) {
    const pending = this.manual?.pending;
    return Boolean(pending && (path === undefined ? pending.size : pending.has(path)));
  }

  actions(file) {
    return fileActions(file);
  }

  sideNames() {
    const sides = this.manual?.sides;
    return [sides?.[0] || "HEAD", sides?.[1] || "Incoming"];
  }

  // Rows hold no handlers: the list's container records the press, the row's
  // click names the file, and where the press landed picks its button. A
  // click on a list an older frame drew is dropped.
  rowClick(path, list, cx) {
    const press = this.press;
    this.press = null;
    if (!this.manual || this.manual.list !== list) return;
    const zoom = Number(settings()?.zoom) || 1;
    const file = this.manual.files.get(path);
    const button = rowButtonAt(Number(press?.local_position?.x) / zoom, Number(press?.bounds?.width) / zoom, Boolean(file?.resolved));
    if (button) this.act(path, button, cx);
  }

  // One of a row's buttons: "head", "incoming", "merge", "open", or "undo"
  // on a resolved file.
  act(path, button, cx) {
    const { app, manual } = this, file = manual?.files.get(path);
    if (!file || app.writing || this.rowsOutdated() || this.busy(path)) return;
    if (!fileActions(file)[button]) return;
    if (button === "merge") return this.openMerge(file, cx);
    this.run(button === "head" || button === "incoming" ? sideAction(file, button) : button, file, cx, undefined, { button });
  }

  // `done`, when given, hears how the write ended, a refusal before it
  // started included, and takes the place of the marker confirmation.
  run(action, file, cx, options, { review: given, done, button = null } = {}) {
    const { app, manual } = this;
    const refuse = () => done?.({ ok: false, code: "busy", message: "Gitstave is busy or locked. Try again." });
    if (!manual || !file || file.submodule || app.writing || this.busy(file.path) || app.branches.locked()
      || app.agentJob.locked() || app.syncSpace(cx)) return refuse();
    const { repo, gen } = app, root = repo.root;
    const review = given ?? manual.review;
    if (!review) return refuse();
    if (action === "open") {
      cx.spawn(async (cx) => {
        const error = await openWithDefault(`${root}/${file.path}`);
        if (this.manual === manual && error) { manual.error = error; cx.notify(); }
      });
      return;
    }
    if (action === "undo" && !options) {
      // Undo always asks, about the bytes it will overwrite.
      const ticket = manual.undoTicket = {};
      cx.spawn(async (cx) => {
        const current = () => this.manual === manual && manual.undoTicket === ticket && app.current(gen, root)
          && !this.ask && !app.writing && !this.busy(file.path);
        try {
          const confirmed = await readConflictDigest(repo, file);
          if (!current()) return;
          this.ask = { action, review, file, confirmed, button: "undo" };
          if (keyboardHere(app)) app.handle.focus();
        } catch (error) {
          if (!current()) return;
          manual.error = String(error?.message ?? error);
        }
        cx.notify();
      });
      return;
    }
    // Only this row waits: the other rows, and the merge tool over another
    // file, write on the same queue after it.
    manual.pending.set(file.path, { state: "writing", button });
    manual.message = null;
    const current = () => app.current(gen, root) && this.manual === manual && this.locked()
      && !app.agentJob.locked() && !app.branches.locked();
    cx.notify();
    cx.spawn(async (cx) => {
      let result;
      try {
        // A row's side takes the bytes on disk when it was pressed, edited or not.
        if (!options && replaces(action, file)) options = { confirmed: await readConflictDigest(repo, file) };
        if (action !== "undo") options = { ...options, stages: file.stages };
        result = await writeConflict(repo, review, file.path, action, options, current);
      } catch (error) { result = { message: String(error?.message ?? error) }; }
      // A write that changed Git keeps the row waiting until the list shows it.
      if (result.ok && result.changes && current()) manual.pending.set(file.path, { state: "landed", button });
      else manual.pending.delete(file.path);
      done?.(current() ? result : { ok: false, code: "stale", message: "The conflict workspace changed before the write." });
      if (!current()) { cx.notify(); return; }
      if (done && result.code === "markers") {
        if (result.changes) app.applyConflictResult(result.changes, cx);
      } else if (done && result.code === "overwrite") {
        if (result.changes) app.applyConflictResult(result.changes, cx);
      } else if (result.code === "markers" || result.code === "overwrite") {
        this.ask = { action, review: result.changes.review, file, confirmed: result.digest };
        if (keyboardHere(app)) app.handle.focus();
      } else {
        manual.message = result.message || null;
        if (result.changes) app.applyConflictResult(result.changes, cx);
        else await app.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      }
      cx.notify();
    });
  }

  // The merge tool is a copy of this mod in a Herdr dialog, the size of the
  // Ctrl+Shift+G overlay. It reads Git itself and sends each write here,
  // where it runs on the Changes queue like a row's buttons, for the file and
  // workspace it was opened over.
  openMerge(file, cx) {
    const { app, manual } = this;
    if (!manual || !file || !fileActions(file).merge || !app.validated || app.writing || this.rowsOutdated() || this.busy(file.path)) return;
    const token = `gcmerge-${app.gen}-${Math.random().toString(36).slice(2, 8)}`;
    if (this.mergeOwner) clearMergeKeys(this.mergeOwner.token);
    this.mergeOwner = { token, gen: app.gen, root: app.repo.root, key: this.key(), path: file.path };
    const op = manual.changes?.operation;
    openOverlay({
      mod: "gitstave", kind: "dialog", width: 0.92, height: 0.9,
      props: {
        mode: "merge",
        merge: {
          owner: token, repo: { ...app.repo }, sides: this.sideNames(), operation: op?.name ?? null,
          file: { path: file.path, stages: file.stages, fileMode: file.fileMode, resolved: false, submodule: false },
        },
      },
    });
    cx.notify();
  }

  // A command from the merge tool: checked against the workspace it was
  // opened over, run, and answered. Every command gets a reply.
  receiveMerge(cx) {
    const owner = this.mergeOwner;
    if (!owner) return;
    const key = mergeCommandKey(owner.token), command = shared(key);
    if (!command || typeof command !== "object") return;
    setShared(key, null);
    // The receipt tells the tool to wait for the write, however long it takes.
    setShared(`${key}.reply`, { id: command.id, received: true });
    const reply = (result) => {
      // A tool opened since then owns the channel; this answer has no reader.
      if (this.mergeOwner !== owner) return;
      // A tool that closed (Escape or the host) cleared its keys, the receipt
      // included; an answer written now would stay behind with no reader.
      const receipt = shared(`${key}.reply`);
      if (receipt?.id !== command.id || !receipt.received) return;
      setShared(`${key}.reply`, {
        id: command.id, ok: Boolean(result.ok), code: result.code ?? null, message: result.message ?? "",
      });
    };
    const { app, manual } = this, file = manual?.files?.get(command.path);
    if (!manual || !app.current(owner.gen, owner.root) || this.key() !== owner.key || command.path !== owner.path
      || !file || file.resolved || file.submodule) {
      return reply({ code: "stale", message: "The conflict workspace moved on. Open the merge tool again." });
    }
    const checked = { review: manual.review, done: reply };
    if (command.action === "merge" && typeof command.text === "string" && typeof command.result === "string") {
      this.run("merge", file, cx, { text: command.text, result: command.result }, checked);
    } else if (command.action === "mark") {
      this.run("mark", file, cx, undefined, checked);
    } else if ((command.side === "head" || command.side === "incoming") && command.action === "side"
      && typeof command.text === "string") {
      this.useSide(file, command, checked, cx);
    } else {
      reply({ code: "invalid", message: "Unknown merge tool command." });
    }
  }

  // The merge tool's Use HEAD or Use incoming, for the whole file. The tool
  // asked before replacing an edited file, so the write takes the bytes on
  // disk now, once they are still the text the tool showed.
  useSide(file, command, checked, cx) {
    const { app, manual } = this, { repo, gen } = app, root = repo.root;
    cx.spawn(async (cx) => {
      let confirmed;
      try {
        if (await readConflictText(repo, file) !== command.text) throw new Error("stale");
        confirmed = await readConflictDigest(repo, file);
      } catch {
        return checked.done({ ok: false, code: "stale", message: "The file changed. Look at it again before taking a side." });
      }
      if (this.manual !== manual || !app.current(gen, root) || manual.files.get(file.path) !== file) {
        return checked.done({ ok: false, code: "stale", message: "The conflict workspace moved on. Open the merge tool again." });
      }
      this.run(sideAction(file, command.side), file, cx, { confirmed }, checked);
    });
  }

  confirm(yes, cx) {
    const ask = this.ask;
    this.ask = null;
    if (yes && ask) this.run(ask.action, ask.file, cx, { confirmed: ask.confirmed }, { review: ask.review, button: ask.button ?? null });
    cx.notify();
  }
}
