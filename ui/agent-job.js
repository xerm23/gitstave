// A claim is published before any await. The lock is read from shared state
// even in queued write callbacks, so closing a view never drops the lock.
import { hc, knownAgents, machines, run, shared, setShared, terminals } from "herdr";
import { operationKey, readChanges, readConflictMarkers } from "../changes.js";
import { git, READ, samePath } from "../git.js";
import { readModSettings } from "./mod-settings.js";
import { countPaths, packPaths, unpackPaths } from "./shared-paths.js";

const JOBS = "gitstave.jobs", PICK = "gitstave.agent", LABEL = "gitstave.job";
const WAIT_MS = 60_000, HOUR_MS = 60 * 60_000, STALE_MS = 7 * 24 * HOUR_MS;
// Ticks in a row a terminal has to be missing before Herdr is asked about it.
export const MISSES = 3;
const LOCKED_OUTCOMES = ["remaining", "read-error", "send-error", "not-started"];
const token = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
const records = () => shared(JOBS) ?? {};
const paths = (changes) => [...new Set(changes.entries.flatMap(({ path, origPath }) => origPath ? [path, origPath] : [path]))];
const conflicts = (changes) => changes.groups.conflicts.map(({ path }) => path);
const message = (error) => String(error?.message ?? error);
const live = (terminal) => terminal?.state === "live";
const stopped = (terminal, turn) => terminal.status === "error" ||
  (["done", "idle"].includes(terminal.status) && terminal.turn > turn);
export const agentTurnEnded = stopped;
const running = (terminal) => live(terminal) && ["working", "blocked"].includes(terminal.status);
// A reused terminal can still show the error of the turn before this one,
// until this job has seen it work.
const ended = (job, terminal) => stopped(terminal, job.turn) &&
  (terminal.status !== "error" || !job.reused || job.worked || terminal.turn > job.turn);
const active = (job) => ["starting", "working", "blocked"].includes(job?.state);
const locked = (job) => job && (active(job) ||
  (job.state === "failed" && LOCKED_OUTCOMES.includes(job.outcome)));

function save(key, next, expected) {
  const all = records();
  const before = JSON.stringify(all[key]);
  if (before !== JSON.stringify(expected) || before === JSON.stringify(next)) return false;
  const changed = { ...all };
  if (next) changed[key] = next;
  else delete changed[key];
  setShared(JOBS, changed);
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
  if (result.code !== 0) {
    let error = result.stderr.trim();
    try { error = JSON.parse(error).error.message || error; } catch { /* plain text */ }
    throw new Error(error || `Herdr exited with code ${result.code}.`);
  }
  return result;
}

// terminals() is empty or partial while the local machine loads.
export const localReady = () => machines().some(({ name, layout }) => name === null && layout === "ready");

// Asks Herdr about one terminal, for when the list does not have it. Null means
// it ended or lost its label; a failed call proves nothing and throws.
export async function inspectTerminal(address, label, value) {
  const result = await hc(["get", "--json", address]);
  if (result.code === 3 || result.code === 11) return null;
  const found = JSON.parse(requireSuccess(result).stdout);
  const status = typeof found.status === "string" ? found.status : found.status?.state ?? null;
  return live(found) && found.labels?.[label] === value ? { ...found, status, turn: found.turn ?? 0 } : null;
}

const inspect = (job) => inspectTerminal(job.address, LABEL, job.label);

// `--if` accepts only idle and working, so a finished or failed turn is sent
// to after asking for its state again. Throws when nothing was sent.
async function sendTask(job, task, current) {
  const send = (...flags) => {
    if (!current()) throw new Error("The agent job was cancelled.");
    return hc(["send", ...flags, "--json", job.address, task]);
  };
  const check = (terminal) => {
    if (running(terminal)) throw new Error(`The agent is ${terminal.status}.`);
    if (terminal && terminal.turn !== job.turn) throw new Error("The agent started another turn.");
    if (busyChildren(job.address, terminals())) throw new Error("The agent has a turn still in progress.");
  };
  const listed = matching(job, terminals());
  check(listed);
  if (listed?.status === "idle") {
    const result = await send("--if", "idle");
    if (result.code !== 10) return result;
  }
  const now = await inspect(job);
  if (!now) throw new Error("The agent's terminal has ended.");
  check(now);
  check(matching(job, terminals()));
  if (now.status === "idle") return send("--if", "idle");
  if (!["done", "error"].includes(now.status)) throw new Error("The agent has not reported that it is ready.");
  return send();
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
    this.ask = this.catalog = this.lastFrame = this.evaluating = this.missed = this.seen = this.counted = null;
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
    return !running(matching(job, terminals()));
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
      // The prompt opens on the agent; only a check that finds none moves
      // it, and a retry that finds one moves it back, unless a row was picked.
      if (!prompt.choiceTouched) prompt.choice = catalog.selected ? "agent" : "manual";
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
    // A terminal missing from the list may only be late; ask before replacing it.
    const unlisted = Boolean(reuse?.address && !terminal);
    const reusable = live(terminal) || unlisted;
    const job = {
      token: id, label: reusable ? reuse.label : id, address: reusable ? reuse.address ?? terminal.address : null,
      agent: { key: agent.key, name: agent.name, run: agent.run }, state: "starting",
      operation: changes.operation, head: changes.head, branch: changes.branch,
      root: app.repo.root, commonDir: app.repo.commonDir ?? null,
      conflictPaths: packPaths(conflicts(changes)), changedPaths: packPaths(paths(changes)),
      started: Date.now(), attached: Date.now(), reused: reusable,
      turn: unlisted ? reuse.evaluatedTurn ?? reuse.turn : reusable ? terminal.turn : 0,
      tab: reusable ? reuse.tab : `gitstave-${id}`, space: app.space.id,
    };
    if (!save(key, job, previous)) return false;
    this.progress(job, changes.conflicts);
    if (shared(PICK) !== agent.key) setShared(PICK, agent.key);
    const { repo, gen } = app;
    app.setView("changes", cx);
    cx.spawn(async (cx) => {
      const current = () => {
        const pending = records()[key];
        return pending?.token === id && active(pending) && !pending.stop;
      };
      let sending = false, uncertain = false;
      try {
        const [before, config] = await Promise.all([readChanges(repo), readModSettings()]);
        if (!current()) return;
        if (!app.current(gen, repo.root) || job.head !== before.head || job.branch !== before.branch ||
            operationKey(job.operation) !== operationKey(before.operation) ||
            changes.review?.staged !== before.review.staged ||
            JSON.stringify(job.conflictPaths) !== JSON.stringify(packPaths(conflicts(before)))) {
          throw new Error("Git changed before the agent started. Review the conflict and try again.");
        }
        const changedPaths = packPaths(paths(before)), pending = records()[key];
        if (JSON.stringify(changedPaths) !== JSON.stringify(pending.changedPaths)) {
          save(key, { ...pending, changedPaths }, pending);
        }
        const task = taskFor(job.operation, config?.agent?.task);
        if (reusable) {
          sending = true;
          const found = unlisted ? await inspect(job) : null;
          if (!current()) return;
          if (unlisted && !found) {
            sending = false;
            const pending = records()[key], label = token();
            const fresh = { ...pending, label, address: null, reused: false, turn: 0, tab: `gitstave-${label}` };
            if (save(key, fresh, pending)) await this.launch(key, fresh, repo.root, task, current, cx);
          } else {
            // A status mismatch is a refusal to send, including when the user
            // started another turn after Continue. Do not send it elsewhere too.
            const response = await sendTask(job, task, current);
            // Herdr can fail after pasting. Only its refusals prove nothing arrived.
            uncertain = ![3, 9, 10, 11].includes(response.code);
            requireSuccess(response);
            let sent = null;
            try { sent = JSON.parse(response.stdout); } catch { /* the status will tell */ }
            const latest = matching(job, terminals()), pending = records()[key];
            if (sent?.started === false && current() && pending.state === "starting" &&
                !running(latest) && !(latest?.turn > job.turn)) {
              save(key, { ...pending, state: "failed", outcome: "not-started", error: null }, pending);
            }
          }
        } else {
          await this.launch(key, job, repo.root, task, current, cx);
        }
      } catch (error) {
        const pending = records()[key];
        if (current() && pending.state === "starting") {
          save(key, { ...pending, state: "failed", outcome: !sending ? "launch-error"
            : uncertain ? "not-started" : "send-error", recorded: Date.now(), error: message(error) }, pending);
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
          save(key, { ...pending, state: "failed", outcome: "unmatched", recorded: Date.now(),
            candidates: candidates.map((t) => t.address), error: "Could not identify the new agent terminal. Changes is unlocked." }, pending);
          return;
        }
        address = candidates[0].address;
        try {
          requireSuccess(await hc(["label", address, `${LABEL}=${job.label}`]));
        } catch (error) {
          const pending = records()[key];
          if (current()) save(key, { ...pending, state: "failed", outcome: "unmatched", recorded: Date.now(),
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
    const list = terminals(), terminal = matching(job, list);
    if (terminal) {
      this.missed = null;
      if (live(terminal)) this.seen = { token: job.token, turn: terminal.turn };
    }
    if (!locked(job)) {
      // The terminal was believed gone and works on in the same turn.
      if (job.missing && job.state === "review" && running(terminal) && terminal.turn === job.missing.turn) {
        this.resume(key, job, terminal, job.turn, cx);
        return;
      }
      if (this.lastFrame?.[0] !== job.token || this.lastFrame[1] !== job.state) {
        this.lastFrame = [job.token, job.state];
        cx.notify();
      }
      return;
    }
    if (terminal && !job.address) {
      if (save(key, { ...job, address: terminal.address }, job)) cx.notify();
      return;
    }
    const waiting = this.waiting(job);
    const busy = busyChildren(job.address, list);
    if (job.stop === "interrupting" && Date.now() - job.interruptedAt >= 20_000) {
      if (save(key, { ...job, stop: "requested", error: "The agent has not confirmed that it stopped." }, job)) cx.notify();
      return;
    }
    if (job.state === "failed" || job.stop) {
      // The person may answer or prompt the agent in its own terminal.
      const turn = job.evaluatedTurn ?? job.turn, advanced = live(terminal) && terminal.turn > turn;
      if (job.stop === "requested") {
        if (advanced && !running(terminal) && !busy) {
          if (save(key, { ...job, stop: "stopped", evaluatedTurn: terminal.turn, error: null }, job)) cx.notify();
          return;
        }
        if (advanced && terminal.status === "working") {
          this.resume(key, job, terminal, turn, cx);
          return;
        }
      } else if (job.stop !== "interrupting" && (running(terminal) || advanced)) {
        this.resume(key, job, terminal, turn, cx);
        return;
      }
    }
    if (!job.stop && !busy && active(job)) {
      if (!terminal && job.address) this.miss(key, job, cx);
      else if (terminal && (!live(terminal) || ended(job, terminal))) {
        this.evaluate(key, job, cx);
        return;
      }
    }
    const state = terminal?.status === "blocked" ? "blocked"
      : (terminal?.status === "working" || busy) ? "working" : job.state;
    const worked = Boolean(job.worked || terminal?.status === "working");
    if ((state !== job.state || worked !== Boolean(job.worked)) && job.state !== "failed") {
      save(key, { ...job, state, worked }, job);
    }
    const elapsed = app.view === "changes" ? Math.floor((Date.now() - job.started) / 1000) : null;
    const frame = [job.token, state, waiting, elapsed, terminal?.status, job.address, job.stop, job.error];
    if (!app.hidden() && JSON.stringify(this.lastFrame) !== JSON.stringify(frame)) {
      this.lastFrame = frame;
      cx.notify();
    }
  }

  // A dialog can block an idle agent without a new turn, and closing it adds
  // none either, so that baseline is one lower.
  resume(key, job, terminal, turn, cx) {
    const blocked = terminal.status === "blocked";
    if (save(key, { ...job, state: blocked ? "blocked" : "working", outcome: null, stop: null, error: null,
      reused: true, turn: blocked && terminal.turn === turn ? turn - 1 : turn,
      worked: terminal.status === "working", evaluatedTurn: null, missing: null, dismissed: false }, job)) cx.notify();
  }

  // One partial list must not unlock a worktree an agent is working in.
  miss(key, job, cx) {
    if (!localReady() || Date.now() - (job.attached ?? 0) < 3000) { this.missed = null; return; }
    if (this.missed?.token !== job.token) this.missed = { token: job.token, count: 0 };
    const missed = this.missed;
    if (missed.asking || ++missed.count < MISSES) return;
    missed.asking = true;
    cx.spawn(async (cx) => {
      let gone = false;
      try { gone = !await inspect(job); } catch { /* ask again after the next misses */ }
      if (this.missed !== missed) return;
      this.missed = null;
      if (gone && localReady() && !matching(job, terminals())) this.evaluate(key, job, cx, true);
    });
  }

  evaluate(key, job, cx, gone = false) {
    if (this.evaluating?.token === job.token && Date.now() - this.evaluating.started < 65_000) return;
    const { app } = this, { repo, gen } = app;
    this.evaluating = { token: job.token, started: Date.now() };
    const read = this.evaluating, seen = this.seen?.token === job.token ? this.seen.turn : null;
    const turn = matching(job, terminals())?.turn ?? seen ?? job.evaluatedTurn ?? job.turn;
    const record = { evaluatedTurn: turn, missing: gone ? { turn } : null };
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
        if ((!terminal && !gone) || running(terminal) || busyChildren(job.address, list)) return;
        const allowed = new Set([...unpackPaths(job.changedPaths), ...unpackPaths(job.conflictPaths)]);
        const alsoChanged = [...new Set([...paths(changes), ...committedPaths])].filter((path) => !allowed.has(path)).sort();
        const next = { ...job, ...record, state: outcome === "remaining" ? "failed" : "review", outcome,
          recorded: Date.now(), resultHead: changes.head, resultKey: operationKey(changes.operation),
          remaining: changes.conflictCount, alsoChanged: packPaths(alsoChanged),
          markers: packPaths(markers), commits, resultOperation: changes.operation?.label ?? null, resultBranch: changes.branch, error: null };
        if (save(key, next, job) && app.current(gen, repo.root)) {
          app.applyConflictResult(changes, cx, { suppressPrompt: outcome === "different" });
          cx.notify();
        }
      } catch (error) {
        if (save(key, { ...job, ...record, state: "failed", outcome: "read-error", error: message(error) }, job)) cx.notify();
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
    const pending = { ...job, stop: "interrupting", interruptedAt: Date.now(), error: null,
      evaluatedTurn: terminal?.turn ?? job.evaluatedTurn ?? job.turn };
    if (!save(key, pending, job)) return;
    cx.notify();
    cx.spawn(async (cx) => {
      let outcome, error, latest, known = false;
      try {
        if (live(terminal ?? await inspect(job))) {
          const response = requireSuccess(await hc(["interrupt", "--json", job.address ?? terminal.address]));
          outcome = JSON.parse(response.stdout).outcome;
        }
      } catch (e) { error = message(e); }
      try {
        latest = matching(job, terminals()) ?? await inspect(job);
        known = true;
      } catch (e) { error ??= message(e); }
      const confirmed = known && !busyChildren(job.address, terminals()) && (!live(latest) ||
        (!running(latest) && (job.stop === "stopped" || ["stopped", "exited"].includes(outcome) || ended(job, latest))));
      if (takeOver && confirmed) {
        this.release(key, pending, cx, true);
      } else if (save(key, { ...pending, stop: confirmed ? "stopped" : "requested",
        evaluatedTurn: confirmed && latest ? latest.turn : pending.evaluatedTurn,
        error: confirmed ? null : error || "The agent has not confirmed that it stopped." }, pending)) cx.notify();
    });
  }

  release(key, job, cx, manual) {
    const app = this.app;
    if (!save(key, { ...job, state: "cancelled", outcome: null, stop: null, error: null, missing: null,
      recorded: Date.now(), resultHead: app.changes.head, resultKey: operationKey(app.changes.operation) }, job)) return;
    if (this.key() === key && app.readable()) {
      if (manual) app.conflict.takeOver(cx, unpackPaths(job.conflictPaths));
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
    return job.state === "starting" && !job.address && localReady() && Date.now() - job.started >= WAIT_MS && !matching(job, terminals());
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
    this.app.conflict.takeOver(cx, unpackPaths(this.job()?.conflictPaths));
  }

  checkAgain(cx) {
    const key = this.key(), job = this.job();
    if (job?.outcome !== "read-error") return;
    if (!job.address || matching(job, terminals())) {
      this.evaluate(key, job, cx, Boolean(job.missing));
      return;
    }
    cx.spawn(async (cx) => {
      try {
        if (!await inspect(job)) this.evaluate(key, job, cx, true);
      } catch (error) {
        if (save(key, { ...job, error: message(error) }, job)) cx.notify();
      }
    });
  }

  // How many of the job's files are resolved. Kept per read of Changes, which
  // counts it before the card is drawn.
  progress(job, entries) {
    if (!this.counted || this.counted.token !== job.token || this.counted.entries !== entries) {
      const open = new Set(entries.map(({ path }) => path));
      const left = unpackPaths(job.conflictPaths).filter((path) => open.has(path)).length;
      this.counted = { token: job.token, entries, total: countPaths(job.conflictPaths), left };
    }
    return this.counted;
  }

  // Ready still hands the next step to this agent, and a terminal believed gone
  // can come back, so those records only lose their banner.
  dismiss(cx) {
    const key = this.key(), job = records()[key];
    if (!job || locked(job)) return;
    if (save(key, job.outcome === "ready" || job.missing ? { ...job, dismissed: true } : undefined, job)) cx.notify();
  }

  // Runs after a read of Changes. A read from before the result was recorded
  // says nothing about it, and Continue needs its job until it has finished.
  prune(cx) {
    const { app } = this, key = this.key(), all = records(), job = all[key], c = app.changes;
    if (job && !locked(job) && !app.writing && app.changesStart > (job.recorded ?? 0)) {
      const head = "resultHead" in job ? job.resultHead : job.head;
      const result = "resultKey" in job ? job.resultKey : operationKey(job.operation);
      const moved = job.outcome === "ready" ? !sameOperation(job.operation, c.operation)
        : head !== c.head || result !== operationKey(c.operation);
      if (moved && save(key, undefined, job)) cx.notify();
    }
    // Records of removed worktrees, and results nobody came back to.
    const common = app.repo.commonDir, list = terminals();
    for (const [other, record] of Object.entries(all)) {
      const age = Date.now() - record.started;
      if (other === key || age < HOUR_MS || live(matching(record, list))) continue;
      const removed = record.commonDir && common && samePath(record.commonDir, common) && localReady() &&
        app.worktrees.length && !app.worktrees.some(({ path }) => samePath(path, record.root));
      if (removed || (!locked(record) && age > STALE_MS)) save(other, undefined, record);
    }
  }
}
