// The merge tool: a copy of this mod in a Herdr dialog (`mode: "merge"`),
// opened by the conflict workspace for one file. It reads Git itself and
// builds the three panes from `merge-model.js`; every write goes back to
// the workspace that opened it (`receiveMerge`), which runs it on the
// Changes queue and answers. Nothing is written here.
import { VirtualListScrollHandle } from "gpui-base";
import { closeOverlay, props, run, settings, setShared, shared } from "herdr";
import { MERGE_LIMITS, readConflictPreview, readConflictText, readMergeSources } from "../conflicts.js";
import { buildMergeModel, layoutMerge, pickResolved, repick, resolvedCount, resultText } from "../merge-model.js";
import { HOOK_TIMEOUT_MS } from "../git.js";
import { clearMergeKeys, mergeCommandKey } from "./conflict-workspace.js";
import { headButtonAt, MERGE_HEAD_ROW, MERGE_ROW } from "./merge-view.js";
import { languageOf, tokenizeLine } from "./syntax.js";

const TICK_MS = 250;
const REREAD_MS = 1500;
// The workspace acknowledges a command as soon as it takes it (`received`
// under the reply key), so a silent owner is given up on quickly. Once it
// has the command, the write may wait on the Changes queue and run hooks for
// up to HOOK_TIMEOUT_MS, so the tool keeps waiting that long, and refuses
// any other command meanwhile (`send`). A workspace that clears the reply
// key after taking the command (it opened another tool) has dropped it.
const RECEIPT_LIMIT_MS = 15_000;
const REPLY_LIMIT_MS = HOOK_TIMEOUT_MS + RECEIPT_LIMIT_MS;
const nextTurn = (cx) => new Promise((resolve) => cx.timer.after(1, resolve));

export class MergeTool {
  constructor(app, spec) {
    this.app = app;
    const valid = spec && typeof spec.owner === "string" && typeof spec.repo?.root === "string"
      && typeof spec.file?.path === "string" && Array.isArray(spec.file.stages);
    this.spec = valid ? spec : null;
    this.scroll = VirtualListScrollHandle.new();
    this.model = null;
    this.sources = null;
    this.picks = [];
    this.layout = null;
    this.current = 0;
    this.loading = Boolean(this.spec);
    this.error = this.spec ? null : "The merge tool was opened without a file.";
    this.message = null;
    this.pending = null;
    this.press = null;
    this.sideAsk = null;
    this.readAt = 0;
    this.reading = false;
    this.seq = 0;
    this.closed = false;
  }

  start(cx) {
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (!this.spec) return;
    this.load(cx);
    cx.timer.every(TICK_MS, (cx) => this.tick(cx));
  }

  // The host closed the dialog: its keys go too, as on Escape (`close`).
  release() {
    if (!this.closed && this.spec) clearMergeKeys(this.spec.owner);
    this.closed = true;
    try { this.scroll.release(); } catch {}
  }

  sides() {
    const [left, right] = Array.isArray(this.spec?.sides) ? this.spec.sides : [];
    return [String(left ?? "Current branch"), String(right ?? "Incoming changes")];
  }

  load(cx) {
    const { repo, file } = this.spec;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        const sources = await readMergeSources(repo, file);
        if (this.closed) return;
        this.sources = sources;
        this.show(sources?.text ?? null, cx);
        this.readAt = Date.now();
      } catch (error) {
        if (this.closed) return;
        this.error = String(error?.message ?? error);
      } finally {
        this.reading = false;
        this.loading = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  // A working file read again: the same model with the picks it shows now,
  // or a model built again when it no longer fits.
  show(text, cx) {
    if (text === null) {
      this.model = null;
      this.error = "The file cannot be shown here. Resolve it in Changes.";
      return;
    }
    this.error = null;
    const picks = this.model ? repick(this.model, text) : null;
    if (picks) {
      this.picks = picks;
    } else {
      const built = buildMergeModel({ ...this.sources, working: text }, MERGE_LIMITS);
      this.model = built?.model ?? null;
      this.picks = built?.picks ?? [];
      if (this.model) this.color(this.model, cx);
    }
    this.text = text;
    if (this.model) this.model.working = text;
    this.current = Math.max(0, Math.min(this.current, (this.model?.count ?? 1) - 1));
    this.relayout();
  }

  relayout() {
    this.layout = this.model ? layoutMerge(this.model, this.picks) : null;
    if (this.layout) this.layout.heights = this.layout.rows.map((row) => row.kind === "head" ? MERGE_HEAD_ROW : MERGE_ROW);
  }

  // Syntax colors for the model's lines, across timer turns; a line is drawn
  // plain until its runs land.
  color(model, cx) {
    const language = languageOf(this.spec.file.path);
    const lists = [model.left, model.right, model.segments.flatMap((segment) => segment.lines ?? [])];
    for (const segment of model.segments) if (segment.aLines) lists.push(segment.aLines, segment.bLines);
    cx.spawn(async (cx) => {
      for (const lines of lists) {
        let state = null, deadline = Date.now() + 4;
        for (const line of lines) {
          if (Date.now() > deadline) {
            await nextTurn(cx);
            if (this.closed || this.model !== model) return;
            deadline = Date.now() + 4;
          }
          const out = tokenizeLine(line.text, language, state);
          state = out.state;
          line.runs = out.runs;
        }
      }
      if (!this.closed && this.model === model) cx.notify();
    });
  }

  tick(cx) {
    if (this.closed || !this.spec) return;
    const pending = this.pending;
    if (pending) {
      const key = `${mergeCommandKey(this.spec.owner)}.reply`, reply = shared(key);
      if (reply?.id === pending.id && reply.received) {
        if (!pending.received) pending.received = Date.now();
        if (Date.now() - pending.received > REPLY_LIMIT_MS) {
          this.pending = null;
          this.message = "Gitstave has not answered yet; Git may still be running. Look at the file again before the next write.";
          this.reread(cx, { full: true });
          cx.notify();
        }
        return;
      } else if (reply?.id === pending.id) {
        setShared(key, null);
        this.pending = null;
        this.message = reply.ok ? null : reply.message || "The write was refused.";
        if (reply.ok && (pending.action === "mark" || pending.action === "side")) {
          this.closed = true;
          closeOverlay(props()?.overlay);
          return;
        }
        this.reread(cx, { full: true });
      } else if (pending.received) {
        // The workspace took the command and then cleared its reply key.
        this.pending = null;
        this.message = "The conflict workspace moved on. Open the merge tool again.";
        this.reread(cx, { full: true });
      } else if (Date.now() - pending.at > RECEIPT_LIMIT_MS) {
        this.pending = null;
        this.message = "Gitstave did not answer. Is its conflict workspace still open?";
        this.reread(cx, { full: true });
      }
      cx.notify();
    } else if (!this.reading && Date.now() - this.readAt > REREAD_MS) {
      this.reread(cx);
    }
  }

  // Between writes only the file itself is read; Git's checks run when it
  // changed, and after every answer.
  reread(cx, { full = false } = {}) {
    if (this.reading || !this.sources) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        if (!full && !this.pendingPicks && await readConflictText(this.spec.repo, this.spec.file) === this.text) return;
        if (this.closed) return;
        const snapshot = await readConflictPreview(this.spec.repo, this.spec.file);
        if (this.closed) return;
        const text = typeof snapshot?.text === "string" ? snapshot.text : null;
        if (text !== this.text || this.pendingPicks) {
          this.sources = { ...this.sources, ...snapshot };
          this.show(text, cx);
          cx.notify();
        }
      } catch (error) {
        if (!this.closed) { this.message = String(error?.message ?? error); cx.notify(); }
      } finally {
        this.pendingPicks = false;
        this.reading = false;
        this.readAt = Date.now();
      }
    });
  }

  resolved() {
    return resolvedCount(this.picks);
  }

  // Next and previous wrap around, like the Changes toolbar's.
  step(delta, cx) {
    const count = this.model?.count ?? 0;
    if (count) this.select((this.current + delta + count) % count, cx);
  }

  // A click in the panes picks a conflict where it is; the arrows bring it
  // to the top.
  select(index, cx, { scroll = true } = {}) {
    const count = this.model?.count ?? 0;
    if (!count) return;
    this.current = Math.max(0, Math.min(index, count - 1));
    const row = this.layout?.heads[this.current];
    if (scroll && row !== undefined) try { this.scroll.scroll_to_item(row, "top"); } catch {}
    cx.notify();
  }

  // A click in the rows: a head row's button resolves its conflict, anywhere
  // else picks the conflict. The list's container recorded the press; a click
  // on rows an older frame drew is dropped.
  rowClick(rows, index, cx) {
    const press = this.press;
    this.press = null;
    const row = this.layout?.rows === rows ? rows[index] : null;
    if (row?.conflict === undefined) return;
    const zoom = Number(settings()?.zoom) || 1;
    const button = row.kind === "head"
      ? headButtonAt(Number(press?.local_position?.x) / zoom, Number(press?.bounds?.width) / zoom) : null;
    this.select(row.conflict, cx, { scroll: false });
    if (button) this.pick(button === "reset" ? null : button, cx, row.conflict);
  }

  // Resolves conflict `index` (`choice` null puts Git's block back) and moves
  // on to the next unresolved one. The panes show the pick at once; the read
  // after the answer shows what the file really holds.
  pick(choice, cx, index = this.current) {
    const { model } = this;
    if (!model || this.pending || index < 0 || index >= model.count) return;
    this.current = index;
    const picks = [...this.picks];
    picks[index] = choice;
    const result = resultText(model, picks);
    if (result === this.text) return;
    if (!this.send({ action: "merge", text: this.text, result })) return;
    this.picks = picks;
    this.pendingPicks = true;
    this.relayout();
    const next = picks.findIndex((pick, i) => i > this.current && !pickResolved(pick));
    const wrapped = next >= 0 ? next : picks.findIndex((pick) => !pickResolved(pick));
    if (choice !== null && wrapped >= 0) this.select(wrapped, cx);
    cx.notify();
  }

  // Use HEAD or Use incoming for the whole file, through the workspace's
  // row action; it asks first when picks made here would be lost.
  useSide(side, cx) {
    if (!this.spec || this.pending || this.loading || typeof this.text !== "string") return;
    if (!this.model || this.picks.some((pick) => pick !== null)) {
      this.sideAsk = side;
      cx.notify();
      return;
    }
    this.send({ action: "side", side, text: this.text });
    cx.notify();
  }

  answerSide(yes, cx) {
    const side = this.sideAsk;
    this.sideAsk = null;
    if (yes && side && !this.pending && typeof this.text === "string") this.send({ action: "side", side, text: this.text });
    cx.notify();
  }

  canMark() {
    return !this.pending && !this.loading && (!this.model || this.resolved() === this.model.count);
  }

  mark(cx) {
    if (!this.canMark()) return;
    this.send({ action: "mark" });
    cx.notify();
  }

  send(command) {
    if (!this.spec || this.pending) return false;
    const id = `${Date.now().toString(36)}-${++this.seq}`;
    this.pending = { id, action: command.action, at: Date.now() };
    this.message = null;
    setShared(mergeCommandKey(this.spec.owner), { ...command, id, path: this.spec.file.path });
    run("gitstave.merge");
    return true;
  }

  close() {
    this.closed = true;
    if (this.spec) clearMergeKeys(this.spec.owner);
    closeOverlay(props()?.overlay);
  }

  keyDown(e, cx) {
    const key = String(e.key ?? "").toLowerCase(), mods = e.modifiers ?? {};
    if (this.sideAsk && (key === "escape" || key === "enter")) this.answerSide(key === "enter", cx);
    else if (this.sideAsk) return;
    else if (key === "escape") this.close();
    // Ctrl (Cmd on macOS): Herdr binds Alt+Up and Alt+Down to its agents.
    else if ((mods.control || mods.platform) && (key === "down" || key === "arrowdown")) this.step(1, cx);
    else if ((mods.control || mods.platform) && (key === "up" || key === "arrowup")) this.step(-1, cx);
    else return;
    cx.stop_propagation();
  }
}
