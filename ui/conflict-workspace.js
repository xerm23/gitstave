// Owns the prompt and workspace for the current worktree. The shared record
// is claimed in one script turn, before painting the prompt in its owner.
import { VirtualListScrollHandle } from "gpui-base";
import { openOverlay, panes, run, shared, setShared } from "herdr";
import { changeDiff } from "../changes.js";
import { readConflicts, conflictSideNames, mergeToolChoice, readConflictDigest, readConflictPreview, startConflictPreview, writeConflict } from "../conflicts.js";
import { parseConflictSlice } from "../conflict-blocks.js";
import { asPath } from "../git.js";
import { parseDiffRows } from "./diff-rows.js";
import { openWithDefault } from "./outside.js";
import { packPaths, unpackPaths } from "./shared-paths.js";
import { keyboardHere, tabShowing } from "./showing.js";
import { languageOf, tokenizeLine } from "./syntax.js";

const promptKey = "gitstave.prompted";
/** Where a merge tool copy leaves its command for the workspace that opened
 *  it; the reply goes under the same key plus ".reply". */
export const mergeCommandKey = (token) => `gitstave.merge.${token}`;
export const conflictLockReason = "Finish resolving conflicts in Changes.";
const READ_LIMIT_MS = 180_000;
const nextTurn = (cx) => new Promise((resolve) => cx.timer.after(1, resolve));
const blockChoices = ["a", "b", "ab", "ba"];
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

// The preview's rows: per conflict a header, then its sides side by side,
// one line of each per row, with the base between them when it is shown and
// the file has one (a diff3 conflict style). `heads` holds each header's row.
export function layoutBlocks(preview, showBase) {
  const rows = [], heights = [], heads = [];
  for (const entry of preview.blocks) {
    heads.push(rows.length);
    rows.push({ head: entry.index });
    heights.push(24);
    const base = showBase ? entry.base : null;
    const count = Math.max(entry.a.length, entry.b.length, base?.length ?? 0, 1);
    for (let line = 0; line < count; line++) {
      rows.push({ pair: entry.index, line, a: entry.a[line], b: entry.b[line], base: base ? base[line] ?? null : undefined });
      heights.push(20);
    }
  }
  Object.assign(preview, { rows, heights, heads, showBase, hasBase: preview.blocks.some((entry) => entry.base) });
}

export class ConflictWorkspace {
  constructor(app) {
    this.app = app;
    this.previewScroll = VirtualListScrollHandle.new();
    this.showBase = false;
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
      choice: "manual" };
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
    this.manual = { ...record, key: this.key(), files: new Map(), selected: null, sides: null, loading: true };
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

  // Files, sides and preview are read aside and swapped in together, so the
  // screen keeps what it showed, and a write the state it was drawn from, until
  // then. One read runs at a time: in a storm of events the next one waits.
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
    cx.spawn(async (cx) => {
      const current = () => this.manual === manual && manual.read === read && app.current(gen, root);
      try {
        // The merge tool is looked up once per workspace: it names the button.
        const [files, sides, mergeTool] = await Promise.all([
          readConflicts(repo, changes, paths),
          changes.conflictCount && (manual.namesStep !== step || !manual.sides)
            ? conflictSideNames(repo, changes) : manual.sides,
          manual.mergeTool !== undefined ? manual.mergeTool : mergeToolChoice(repo).catch(() => null),
        ]);
        if (!current()) return;
        const staged = changes.groups.staged;
        const stagedPaths = new Set(staged.map(({ path }) => path));
        const next = {
          changes, review, files: new Map(files.map((file) => [file.path, file])),
          sides: app.stashConflict ? [sides?.[0], "Stashed changes"] : sides, namesStep: step, mergeTool,
          list: changes.conflictCount ? files : [...staged.map((entry) => ({ ...entry, resolved: true })),
            ...files.filter((file) => !stagedPaths.has(file.path))],
        };
        next.fileHeights = next.list.map(() => 24);
        let selected, preview, error;
        do {
          // A new step starts at its own first file. A file picked while this
          // was reading is the one to show.
          selected = manual.selected;
          const keep = manual.landedStep === step ? selected : null;
          next.selected = !changes.conflictCount && staged.length
            ? (staged.find((entry) => entry.path === keep) ?? staged[0]).path
            : (files.find((entry) => entry.path === keep) ?? files.find((entry) => !entry.resolved) ?? files[0])?.path;
          error = null;
          try {
            preview = await this.readPreview(next, next.selected, current, cx);
          } catch (e) {
            error = String(e?.message ?? e);
            preview = manual.preview?.path === next.selected ? manual.preview : null;
          }
          if (!current()) return;
        } while (manual.selected !== selected);
        manual.previewTicket = null;
        Object.assign(manual, next, { landedStep: step, error });
        this.showPreview(preview);
      } catch (error) {
        if (current()) {
          manual.error = String(error?.message ?? error);
          manual.loadedStep = null;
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

  select(path, cx) {
    const { app, manual } = this;
    if (!manual?.list) return;
    const { repo, gen } = app;
    manual.selected = path;
    if (manual.preview?.path !== path) manual.preview = null;
    const ticket = {};
    manual.previewTicket = ticket;
    cx.notify();
    cx.spawn(async (cx) => {
      const current = () => this.manual === manual && manual.previewTicket === ticket && app.current(gen, repo.root);
      if (!current()) return;
      try {
        const preview = await this.readPreview(manual, path, current, cx);
        if (!current()) return;
        this.showPreview(preview);
      } catch (error) {
        if (!current()) return;
        manual.error = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  // A new file starts at its first conflict. The same file read again keeps
  // the picked position, so resolving one conflict lands on the next.
  showPreview(preview) {
    const { manual } = this, old = manual.preview;
    manual.preview = preview ?? null;
    const count = preview?.blocks?.length ?? 0;
    const samePath = manual.previewPath === preview?.path;
    manual.block = samePath ? Math.max(0, Math.min(manual.block ?? 0, count - 1)) : 0;
    if (preview?.blocks && preview.showBase !== this.showBase) layoutBlocks(preview, this.showBase);
    if (samePath) {
      if (preview && preview !== old && count && count !== (old?.blocks?.length ?? 0)) this.scrollToBlock();
      return;
    }
    manual.previewPath = preview?.path;
    try { this.previewScroll.scroll_to_item(0, "top"); } catch {}
  }

  scrollToBlock() {
    const row = this.manual?.preview?.heads?.[this.manual.block];
    if (row !== undefined) try { this.previewScroll.scroll_to_item(row, "top"); } catch {}
  }

  // Picks the conflict the toolbar acts on: by row (a click in the preview)
  // or by step (Previous and Next).
  pickBlock(index, cx) {
    const manual = this.manual, count = manual?.preview?.blocks?.length ?? 0;
    if (!count) return;
    manual.block = Math.max(0, Math.min(index, count - 1));
    this.scrollToBlock();
    cx.notify();
  }

  stepBlock(delta, cx) {
    const manual = this.manual, count = manual?.preview?.blocks?.length ?? 0;
    if (count) this.pickBlock(((manual.block ?? 0) + delta + count) % count, cx);
  }

  // Resolves one conflict of the preview it was drawn from: a button of an
  // older frame, or of a preview Changes has moved on from, writes nothing.
  useBlock(preview, index, choice, cx) {
    const manual = this.manual, entry = preview?.blocks?.[index];
    if (!entry || manual?.preview !== preview || this.outdated() || !blockChoices.includes(choice)) return;
    this.run("block", cx, { path: preview.path, text: preview.text, block: entry.block, choice });
  }

  toggleBase(cx) {
    this.showBase = !this.showBase;
    const preview = this.manual?.preview;
    if (preview?.blocks) layoutBlocks(preview, this.showBase);
    cx.notify();
  }

  // The preview of one file of a loaded state. Content that did not change
  // gives back the object on screen.
  async readPreview({ changes, files }, path, current, cx) {
    const { repo } = this.app;
    const held = () => this.manual.preview?.path === path ? this.manual.preview : null;
    if (!changes.conflictCount) {
      const file = changes.groups.staged.find((entry) => entry.path === path);
      if (!file) return null;
      const { text, note } = await changeDiff(repo, file);
      if (!current()) return null;
      const old = held();
      if (old?.review && old.text === text && old.note === note) return old;
      const rows = text ? parseDiffRows(text) : [];
      return { path, review: true, text, rows, heights: rows.map(() => 20), note };
    }
    const file = files.get(path), snapshot = file && await readConflictPreview(repo, file);
    if (!snapshot || !current()) return null;
    const { digest, text } = snapshot, operation = Boolean(changes.operation);
    const old = held();
    if (old?.rows && !old.review && old.digest === digest && old.text === text && old.operation === operation) return old;
    const parse = startConflictPreview(text), language = languageOf(path);
    for (;;) {
      parseConflictSlice(parse, Date.now() + 4);
      if (parse.done) break;
      await nextTurn(cx);
      if (!current()) return null;
    }
    if (parse.unsupported) return old?.unsupported && old.digest === digest ? old : { path, digest, unsupported: true };
    const incoming = operation ? null : parse.blocks[0]?.incoming?.slice(0, 64);
    const blocks = await this.color(parse, language, current, cx);
    if (!blocks) return null;
    const preview = { path, digest, text: parse.text, blocks, incoming, operation };
    layoutBlocks(preview, this.showBase);
    return preview;
  }

  // Each conflict's sides as colored lines, A, base and B, across timer
  // turns. The rows that draw them are laid out by `layoutBlocks`.
  async color(parse, language, current, cx) {
    const sides = ["a", "base", "b"];
    const blocks = parse.blocks.map((block, index) => ({ index, block, a: [], base: block.base ? [] : null, b: [] }));
    let index = 0, side = 0, line = 0, state = null;
    for (;;) {
      const deadline = Date.now() + 4;
      for (let i = 0; index < blocks.length && i < 128 && Date.now() < deadline; i++) {
        const entry = blocks[index], name = sides[side], lines = entry.block[name];
        if (line < (lines?.length ?? 0)) {
          const text = lines[line++].replace(/\r?\n$/, "");
          const out = tokenizeLine(text, language, state);
          state = out.state;
          entry[name].push({ text, runs: out.runs });
        } else {
          line = 0;
          state = null;
          if (++side === sides.length) { side = 0; index++; }
        }
      }
      if (index >= blocks.length) return blocks;
      if (!current()) return null;
      await nextTurn(cx);
    }
  }

  selectedFile() {
    return this.manual?.files.get(this.manual.selected);
  }

  sideNames() {
    const { sides, preview } = this.manual;
    return [sides?.[0] ?? "Current branch", preview?.incoming ?? sides?.[1] ?? "Incoming changes"];
  }

  // `checked.done`, when given, hears how the write ended, a refusal before
  // it started included, and takes the place of the marker confirmation.
  run(action, cx, options, checked) {
    const { app, manual } = this;
    const file = checked?.file ?? this.selectedFile();
    const refuse = () => checked?.done?.({ ok: false, code: "busy", message: "Gitstave is busy or locked. Try again." });
    if (!manual || !file || file.submodule || app.writing || app.branches.locked() || app.agentJob.locked() || app.syncSpace(cx)) return refuse();
    if (action === "block" && (options?.path !== file.path || options.text !== manual.preview?.text)) return;
    const { repo, gen } = app, root = repo.root;
    const review = checked?.review ?? manual.review;
    if (!review) return refuse();
    if (!checked && (action === "side2" || action === "side3" || action === "delete" ||
      (action === "keep" && file.fileMode === "000000"))) {
      if (manual.preview?.path !== file.path || !("digest" in manual.preview)) return;
      options = { digest: manual.preview.digest };
    }
    if (action === "tool") {
      if (!app.canLaunchTerminal()) return;
      options = { openTool: (argv) => run("terminal.open", { place: "tab", folder: root, argv }) };
    }
    if (action === "open") {
      cx.spawn(async (cx) => {
        const error = await openWithDefault(`${root}/${file.path}`);
        if (this.manual === manual && error) { manual.error = error; cx.notify(); }
      });
      return;
    }
    if (action === "undo" && !checked) {
      const ticket = manual.undoTicket = {};
      cx.spawn(async (cx) => {
        const current = () => this.manual === manual && manual.undoTicket === ticket && app.current(gen, root)
          && !this.ask && !app.writing;
        try {
          const confirmed = await readConflictDigest(repo, file);
          if (!current() || manual.selected !== file.path) return;
          this.ask = { action, review, file, confirmed };
          if (keyboardHere(app)) app.handle.focus();
        } catch (error) {
          if (!current()) return;
          manual.error = String(error?.message ?? error);
        }
        cx.notify();
      });
      return;
    }
    app.pendingWrites++;
    app.writing = true;
    manual.message = null;
    const current = () => app.current(gen, root) && this.manual === manual && this.locked()
      && !app.agentJob.locked() && !app.branches.locked();
    cx.notify();
    cx.spawn(async (cx) => {
      let result;
      try { result = await writeConflict(repo, review, file.path, action, options, current); }
      catch (error) { result = { message: String(error?.message ?? error) }; }
      app.pendingWrites = Math.max(0, app.pendingWrites - 1);
      app.writing = app.pendingWrites > 0;
      checked?.done?.(current() ? result : { ok: false, code: "stale", message: "The conflict workspace changed before the write." });
      if (!current()) { cx.notify(); return; }
      if (checked?.done && result.code === "markers") {
        if (result.changes) app.applyConflictResult(result.changes, cx);
      } else if (result.code === "markers" || result.code === "overwrite") {
        this.ask = { action, review: result.changes.review, file, confirmed: result.digest };
        if (keyboardHere(app)) app.handle.focus();
      } else if (action !== "tool" || !result.ok) {
        manual.message = result.message || null;
        if (result.changes) app.applyConflictResult(result.changes, cx);
        else await app.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      }
      cx.notify();
    });
  }

  // The merge tool is a copy of this mod in a Herdr dialog, the size of the
  // Ctrl+Shift+G overlay. It reads Git itself and sends each write here,
  // where it runs on the Changes queue like the toolbar's, for the file and
  // workspace it was opened over.
  openMerge(cx) {
    const { app, manual } = this, file = this.selectedFile();
    if (!manual || !file || file.resolved || file.submodule || !app.validated || this.outdated()) return;
    const token = `gcmerge-${app.gen}-${Math.random().toString(36).slice(2, 8)}`;
    if (this.mergeOwner) setShared(mergeCommandKey(this.mergeOwner.token), null);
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
    const reply = (result) => setShared(`${key}.reply`, {
      id: command.id, ok: Boolean(result.ok), code: result.code ?? null, message: result.message ?? "",
    });
    const { app, manual } = this, file = manual?.files?.get(command.path);
    if (!manual || !app.current(owner.gen, owner.root) || this.key() !== owner.key || command.path !== owner.path
      || !file || file.resolved || file.submodule) {
      return reply({ code: "stale", message: "The conflict workspace moved on. Open the merge tool again." });
    }
    const checked = { file, review: manual.review, done: reply };
    if (command.action === "merge" && typeof command.text === "string" && typeof command.result === "string") {
      this.run("merge", cx, { text: command.text, result: command.result }, checked);
    } else if (command.action === "mark") {
      this.run("mark", cx, undefined, checked);
    } else {
      reply({ code: "invalid", message: "Unknown merge tool command." });
    }
  }

  confirm(yes, cx) {
    const ask = this.ask;
    this.ask = null;
    if (yes && ask) this.run(ask.action, cx, { confirmed: ask.confirmed }, ask);
    cx.notify();
  }
}
