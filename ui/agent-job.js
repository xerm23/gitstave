// A claim is published before any await. The lock is read from shared state
// even in queued write callbacks, so closing a view never drops the lock.
import { hc, knownAgents, run, shared, setShared, terminals } from "herdr";
import { operationKey, readChanges, readConflictMarkers } from "../changes.js";
import { git, READ, samePath } from "../git.js";
import { readModSettings } from "./mod-settings.js";

const JOBS = "gitstave.jobs", PICK = "gitstave.agent", LABEL = "gitstave.job";
const WAIT_MS = 60_000;
const token = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
const records = () => shared(JOBS) ?? {};
const paths = (changes) => [...new Set(changes.entries.flatMap(({ path, origPath }) => origPath ? [path, origPath] : [path]))];
const conflicts = (changes) => changes.groups.conflicts.map(({ path }) => path);
const message = (error) => String(error?.message ?? error);
const live = (terminal) => terminal?.state === "live";
const stopped = (terminal, turn) => terminal.status === "error" ||
  (["done", "idle"].includes(terminal.status) && terminal.turn > turn);
export const agentTurnEnded = stopped;
const active = (job) => ["starting", "working", "blocked"].includes(job?.state);
const locked = (job) => job && (active(job) ||
  (job.state === "failed" && ["remaining", "read-error", "send-error"].includes(job.outcome)));

function save(key, next, expected) {
  const all = records();
  const before = JSON.stringify(all[key]);
  if (before !== JSON.stringify(expected) || before === JSON.stringify(next)) return false;
  setShared(JOBS, { ...all, [key]: next });
  return true;
}

function matching(job, list) {
  return list.find((terminal) => terminal.labels?.[LABEL] === job.label &&
    (!job.address || job.address === terminal.address));
}

function busyChildren(address, list) {
  if (!address) return false;
  const children = new Set([address]);
  for (let size = 0; size !== children.size;) {
    size = children.size;
    for (const t of list) if (children.has(t.parent)) children.add(t.address);
  }
  return list.some((t) => t.address !== address && children.has(t.address) && live(t) &&
    ["working", "blocked"].includes(t.status));
}

function sameOperation(start, now) {
  return Boolean(start && now && start.name === now.name && start.startHead === now.startHead &&
    (start.step != null && now.step != null || start.target === now.target));
}

export function agentOutcome(job, changes, markers = []) {
  const old = job.operation, op = changes.operation;
  if ((op && !sameOperation(old, op)) || (old?.name !== "rebase" && job.branch !== changes.branch)) return "different";
  if (op && (job.head !== changes.head || old.step !== op.step || old.target !== op.target)) return "continued";
  if (changes.conflictCount) return "remaining";
  if (markers.length) return "markers";
  if (op) return "ready";
  if (job.head !== changes.head && (!old || old.startHead !== changes.head)) return "committed";
  if (!old) return "resolved";
  if (old.startHead === changes.head) return "aborted";
  return "ended";
}

function taskFor(operation, custom) {
  if (typeof custom === "string" && custom.trim()) return custom.replace(/[\r\n]+/g, " ").trim();
  const names = { merge: "merge", rebase: "rebase", "cherry-pick": "cherry-pick", revert: "revert", am: "am" };
  const name = names[operation?.name];
  const context = name ? `A git ${name} is in progress in this folder.`
    : operation ? "A Git operation is in progress in this folder." : "This folder has unresolved Git conflicts.";
  return `Resolve conflicts on this repo. ${context} Resolve every conflicted file, keeping the intent of both sides, and stage each one with git add or git rm. Do not commit, do not continue, skip or abort the operation, and do not push, reset, stash or switch branches. Ask me if a choice is unclear. When done, say what you chose for each file.`;
}

function requireSuccess(result) {
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Herdr exited with code ${result.code}.`);
  return result;
}

function preferred({ key, name }) {
  if (key === "claude" || name === "Claude Code") return 0;
  if (key === "codex" || name === "Codex") return 1;
  return 2;
}

export async function installedAgents() {
  return (await knownAgents()).filter((agent) => agent.installed && agent.run.length)
    .sort((a, b) => preferred(a) - preferred(b));
}

export function launchAgent(agent, root, task, labels) {
  return hc(["run", "--bg", "--json", "--no-parent", "--no-notify", "--cwd", root,
    ...labels.flatMap(([key, value]) => ["--label", `${key}=${value}`]), "--", ...agent.run, task]);
}

export class AgentJob {
  constructor(app) {
    this.app = app;
    this.reset();
  }

  reset() {
    this.ask = this.catalog = this.lastFrame = this.evaluating = null;
  }

  key() { return this.app.conflict.key(); }
  job() { return records()[this.key()]; }
  locked() { return Boolean(locked(this.job())); }

  ready(changes) {
    const job = this.job();
    return job?.outcome === "ready" && job.head === changes.head && !changes.conflictCount &&
      operationKey(job.operation) === operationKey(changes.operation);
  }

  waiting(job) {
    if (job.state !== "starting" || Date.now() - job.started < WAIT_MS) return false;
    const status = matching(job, terminals())?.status;
    return !status || status === "idle";
  }

  loadAgents(prompt, cx) {
    const catalog = this.catalog = { loading: true, options: [] };
    cx.spawn(async (cx) => {
      try {
        catalog.options = await installedAgents();
        const pick = shared(PICK);
        catalog.selected = catalog.options.find((agent) => agent.key === pick) ?? catalog.options[0];
      } catch (error) {
        catalog.error = message(error);
      }
      catalog.loading = false;
      if (this.catalog !== catalog || this.app.conflict.prompt !== prompt) return;
      if (catalog.selected && !prompt.choiceTouched) prompt.choice = "agent";
      cx.notify();
    });
  }

  pick(agent, prompt, cx) {
    if (this.app.conflict.prompt !== prompt) return;
    this.catalog.selected = agent;
    prompt.choice = "agent";
    prompt.choiceTouched = true;
    prompt.agentMenu = false;
    if (shared(PICK) !== agent.key) setShared(PICK, agent.key);
    cx.notify();
  }

  start(agent, changes, cx, reuse = null, replace = null) {
    const app = this.app, key = this.key();
    if (!key || !agent || !app.readable() || app.writing || app.branches.locked() || !changes.conflictCount || app.syncSpace(cx)) return false;
    if (app.branches.job && !["fetch", "prune"].includes(app.branches.job.kind)) return false;
    const previous = records()[key];
    if (locked(previous) && previous.token !== replace) return false;
    const id = token(), list = terminals(), terminal = reuse && matching(reuse, list);
    const reusable = live(terminal);
    const job = {
      token: id, label: reusable ? reuse.label : id, address: reusable ? terminal.address : null,
      agent: { key: agent.key, name: agent.name, run: agent.run }, state: "starting",
      operation: changes.operation, head: changes.head, branch: changes.branch,
      conflictPaths: conflicts(changes), changedPaths: paths(changes),
      started: Date.now(), turn: reusable ? terminal.turn : 0,
      tab: reusable ? reuse.tab : `gitstave-${id}`, space: app.space.id,
    };
    if (!save(key, job, previous)) return false;
    if (shared(PICK) !== agent.key) setShared(PICK, agent.key);
    const { repo, gen } = app;
    app.setView("changes", cx);
    cx.spawn(async (cx) => {
      const current = () => {
        const pending = records()[key];
        return pending?.token === id && active(pending) && !pending.stop;
      };
      let sending = false;
      try {
        const [before, config] = await Promise.all([readChanges(repo), readModSettings()]);
        if (!current()) return;
        if (!app.current(gen, repo.root) || job.head !== before.head || job.branch !== before.branch ||
            operationKey(job.operation) !== operationKey(before.operation) ||
            changes.review?.staged !== before.review.staged ||
            JSON.stringify(job.conflictPaths) !== JSON.stringify(conflicts(before))) {
          throw new Error("Git changed before the agent started. Review the conflict and try again.");
        }
        const changedPaths = paths(before), pending = records()[key];
        if (JSON.stringify(changedPaths) !== JSON.stringify(pending.changedPaths)) {
          save(key, { ...pending, changedPaths }, pending);
        }
        const task = taskFor(job.operation, config?.agent?.task);
        if (reusable) {
          sending = true;
          if (busyChildren(job.address, terminals())) throw new Error("The agent has a turn still in progress.");
          const response = await hc(["send", "--if", "idle", "--json", job.address, task]);
          // A status mismatch is a refusal to send, including when the user
          // started another turn after Continue. Do not send it elsewhere too.
          requireSuccess(response);
        } else {
          await this.launch(key, job, repo.root, task, current, cx);
        }
      } catch (error) {
        const pending = records()[key];
        if (current() && pending.state === "starting") {
          save(key, { ...pending, state: "failed", outcome: sending ? "send-error" : "launch-error",
            error: message(error) }, pending);
        }
      }
      this.sync(cx);
      cx.notify();
    });
    return true;
  }

  async launch(key, job, root, task, current, cx) {
    const labels = [[LABEL, job.label], ["herdr.tab", job.tab]];
    if (job.space) labels.push(["herdr.space", job.space]);
    let response;
    try {
      response = await launchAgent(job.agent, root, task, labels);
    } catch (error) {
      // The host lost the reply. A labeled terminal can still appear.
      const pending = records()[key];
      if (current()) save(key, { ...pending, error: message(error) }, pending);
      return;
    }
    if (!current()) return;
    let address;
    if (response.code === 0) {
      try { address = JSON.parse(response.stdout).address; } catch { /* wait for the terminal label */ }
      if (!address) return;
    } else {
      address = matching(job, terminals())?.address;
      // A failed registry save or a pending spawn may already have launched.
      if (!address && /registry|pending|timed out/i.test(response.stderr)) return;
      if (!address) {
        const previous = new Set(terminals().map((t) => t.address));
        run("tab.new", { argv: job.agent.run, task, folder: root, space: job.space, focus: false });
        const deadline = Date.now() + 3000;
        let candidates;
        do {
          candidates = terminals().filter((t) => !previous.has(t.address) &&
            (!t.labels?.["herdr.space"] || t.labels["herdr.space"] === job.space) &&
            (!t.cwd || samePath(t.cwd, root)));
          if (candidates.length) break;
          await new Promise((resolve) => cx.timer.after(100, resolve));
        } while (current() && Date.now() < deadline);
        if (!current()) return;
        const pending = records()[key];
        if (candidates.length !== 1) {
          save(key, { ...pending, state: "failed", outcome: "unmatched",
            candidates: candidates.map((t) => t.address), error: "Could not identify the new agent terminal. Changes is unlocked." }, pending);
          return;
        }
        address = candidates[0].address;
        try {
          requireSuccess(await hc(["label", address, `${LABEL}=${job.label}`]));
        } catch (error) {
          const pending = records()[key];
          if (current()) save(key, { ...pending, state: "failed", outcome: "unmatched",
            candidates: [address], error: message(error) }, pending);
          return;
        }
      }
    }
    const pending = records()[key];
    if (current() && !pending.address) save(key, { ...pending, address, attached: Date.now() }, pending);
  }

  resumeAfterContinue(previous, changes, cx) {
    if (previous?.outcome === "ready" && this.job()?.token === previous.token &&
        sameOperation(previous.operation, changes.operation) && agentOutcome(previous, changes) === "continued") {
      return this.start(previous.agent, changes, cx, previous);
    }
    return false;
  }

  sync(cx) {
    const key = this.key(), job = records()[key], app = this.app;
    if (!job || !app.readable()) return;
    if (!locked(job)) {
      if (this.lastFrame?.[0] !== job.token || this.lastFrame[1] !== job.state) {
        this.lastFrame = [job.token, job.state];
        cx.notify();
      }
      return;
    }
    const list = terminals(), terminal = matching(job, list);
    if (terminal && !job.address) {
      if (save(key, { ...job, address: terminal.address }, job)) cx.notify();
      return;
    }
    const waiting = job.state === "starting" && (!terminal?.status || terminal.status === "idle") &&
      Date.now() - job.started >= WAIT_MS;
    const busy = busyChildren(job.address, list);
    if (job.stop === "interrupting" && Date.now() - job.interruptedAt >= 20_000) {
      if (save(key, { ...job, stop: "requested", error: "The agent has not confirmed that it stopped." }, job)) cx.notify();
      return;
    }
    if (!job.stop && !busy && active(job)) {
      const missing = !terminal && job.address && Date.now() - (job.attached ?? 0) >= 3000;
      if (missing || (terminal && (!live(terminal) || stopped(terminal, job.turn)))) {
        this.evaluate(key, job, cx);
        return;
      }
    }
    const state = terminal?.status === "blocked" ? "blocked"
      : (terminal?.status === "working" || busy) ? "working" : job.state;
    if (state !== job.state && job.state !== "failed") save(key, { ...job, state }, job);
    const elapsed = app.view === "changes" ? Math.floor((Date.now() - job.started) / 1000) : null;
    const frame = [job.token, state, waiting, elapsed, terminal?.status, job.address, job.stop, job.error];
    if (!app.hidden() && JSON.stringify(this.lastFrame) !== JSON.stringify(frame)) {
      this.lastFrame = frame;
      cx.notify();
    }
  }

  evaluate(key, job, cx) {
    if (this.evaluating?.token === job.token && Date.now() - this.evaluating.started < 65_000) return;
    const { app } = this, { repo, gen } = app;
    this.evaluating = { token: job.token, started: Date.now() };
    const read = this.evaluating;
    cx.spawn(async (cx) => {
      try {
        const changes = await readChanges(repo);
        const first = agentOutcome(job, changes);
        const markers = ["different", "continued", "remaining"].includes(first) ? [] : await readConflictMarkers(repo.root);
        const outcome = agentOutcome(job, changes, markers);
        let commits = [], committedPaths = [];
        if (["committed", "continued"].includes(outcome) && changes.head !== job.head && changes.head) {
          const range = job.head ? [changes.head, `^${job.head}`] : [changes.head];
          const diff = job.head ? ["diff", "--name-only", "-z", "--no-renames", job.head, changes.head]
            : ["diff-tree", "--root", "-r", "--no-commit-id", "--name-only", "-z", changes.head];
          const [log, changed] = await Promise.all([
            git(repo.root, [...READ, "log", "--first-parent", "-10", "--format=%H", ...range, "--"]),
            git(repo.root, [...READ, ...diff, "--"]),
          ]);
          commits = log.code === 0 ? log.stdout.trim().split(/\s+/).filter(Boolean) : [];
          if (!commits.length) commits = [changes.head];
          if (changed.code === 0) committedPaths = changed.stdout.split("\0").filter(Boolean);
        }
        // A turn can start again while Git is reading. Recheck before unlocking.
        const list = terminals(), terminal = matching(job, list);
        if (terminal?.status === "working" || terminal?.status === "blocked" || busyChildren(job.address, list)) return;
        const allowed = new Set([...job.changedPaths, ...job.conflictPaths]);
        const alsoChanged = [...new Set([...paths(changes), ...committedPaths])].filter((path) => !allowed.has(path)).sort();
        const next = { ...job, state: outcome === "remaining" ? "failed" : "review", outcome,
          remaining: changes.conflictCount, alsoChanged,
          markers, commits, resultOperation: changes.operation?.label ?? null, resultBranch: changes.branch, error: null };
        if (save(key, next, job) && app.current(gen, repo.root)) {
          app.applyConflictResult(changes, cx, { suppressPrompt: outcome === "different" });
          cx.notify();
        }
      } catch (error) {
        if (save(key, { ...job, state: "failed", outcome: "read-error", error: message(error) }, job)) cx.notify();
      } finally {
        if (this.evaluating === read) this.evaluating = null;
      }
    });
  }

  // Only interrupt the exact terminal. A visible report or hc's explicit
  // stop result can confirm it, but a live terminal with no report cannot.
  interrupt(takeOver, cx) {
    const key = this.key(), job = records()[key];
    if (!locked(job) || job.stop === "interrupting") return;
    const list = terminals(), terminal = matching(job, list);
    if (!terminal && (!job.address || Date.now() - (job.attached ?? 0) < 3000)) return;
    const pending = { ...job, stop: "interrupting", interruptedAt: Date.now(), error: null };
    if (!save(key, pending, job)) return;
    cx.notify();
    cx.spawn(async (cx) => {
      let outcome, error;
      if (live(terminal)) {
        try {
          const response = requireSuccess(await hc(["interrupt", "--json", terminal.address]));
          outcome = JSON.parse(response.stdout).outcome;
        } catch (e) { error = message(e); }
      }
      const list = terminals(), latest = matching(job, list);
      const confirmed = !busyChildren(job.address, list) && (!live(latest) ||
        (latest.status !== "working" && latest.status !== "blocked" &&
          (job.stop === "stopped" || ["stopped", "exited"].includes(outcome) || stopped(latest, job.turn))));
      if (takeOver && confirmed) {
        this.release(key, pending, cx, true);
      } else if (save(key, { ...pending, stop: confirmed ? "stopped" : "requested",
        error: confirmed ? null : error || "The agent has not confirmed that it stopped." }, pending)) cx.notify();
    });
  }

  release(key, job, cx, manual) {
    if (!save(key, { ...job, state: "cancelled", outcome: null, stop: null, error: null }, job)) return;
    const app = this.app;
    if (this.key() === key && app.readable()) {
      if (manual) app.conflict.takeOver(cx, job.conflictPaths);
      app.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      cx.notify();
    }
  }

  retry(cx) {
    const job = this.job(), app = this.app;
    if (!job || !app.changes.conflictCount ||
        (locked(job) && !["remaining", "send-error"].includes(job.outcome) && job.stop !== "stopped" && !this.canReplace(job))) return;
    this.start(job.agent, app.changes, cx, job, job.token);
  }

  confirm(cx) {
    const ask = this.ask;
    this.ask = null;
    const key = this.key(), job = records()[key];
    if (ask?.key === key && job?.token === ask.token && locked(job)) {
      if (ask.action === "replace" && this.canReplace(job)) this.retry(cx);
      if (ask.action === "unlock") this.release(key, job, cx, false);
    }
    cx.notify();
  }

  canReplace(job) {
    return job.state === "starting" && !job.address && Date.now() - job.started >= WAIT_MS && !matching(job, terminals());
  }

  request(action, cx) {
    const job = this.job();
    if (!locked(job)) return;
    this.ask = { action, key: this.key(), token: job.token };
    this.app.handle.focus();
    cx.notify();
  }

  open(address) {
    const job = this.job();
    if (address && job?.candidates?.includes(address)) run("pane.focus", { terminal: address });
    else if (job?.address && matching(job, terminals())) run("pane.focus", { terminal: job.address });
    else if (job) run("tab.select", { id: job.tab });
  }

  reviewManual(cx) {
    this.app.conflict.takeOver(cx, this.job()?.conflictPaths);
  }

  checkAgain(cx) {
    const key = this.key(), job = this.job();
    if (job?.outcome === "read-error") this.evaluate(key, job, cx);
  }
}
