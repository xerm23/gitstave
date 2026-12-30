import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { cleanup, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";
import { exec } from "./stubs/host.mjs";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/ui/app.js") && ["../changes.js", "../history.js"].includes(specifier)) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../mods/gitstave/ui/app.js");
after(cleanup);

const JOBS = "gitstave.jobs";
const codex = { key: "codex", name: "Codex", run: ["codex", "--no-daemon"], installed: true };
const claude = { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: true, run: ["claude"], installed: true };
const refused = (code, message) => ({ code, stdout: "", stderr: JSON.stringify({ error: { kind: "refused", message } }) });
const success = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node?._children ?? []) {
    const result = find(child, predicate);
    if (result) return result;
  }
  return null;
}

function content(node) {
  return typeof node === "string" ? node : (node?._children ?? []).map(content).join(" ");
}

function resolve(dir, path = "one.txt") {
  runGit(dir, ["checkout", "--theirs", "--", path]);
  runGit(dir, ["add", "--", path]);
}

function harness(t, dir, extra = {}) {
  clearStorage();
  delete globalThis.__herdrGitstaveCacheV2;
  const calls = [], clients = [];
  const host = new Host(makeBench(dir, {
    exec, props: { view: "changes" }, terminals: [], knownAgents: () => [codex], ...extra,
  }));
  const b = host.bench, cx = host.cx;
  b.hc = async (args) => {
    calls.push(args);
    if (extra.hc) return extra.hc(args, b);
    if (args[0] === "run") {
      const labels = Object.fromEntries(args.flatMap((arg, index) =>
        arg === "--label" ? [args[index + 1].split("=")] : []));
      const address = "t" + (b.terminals.length + 1);
      b.terminals.push({ address, labels, state: "live", status: "idle", turn: 0 });
      return success({ address });
    }
    if (args[0] === "send") {
      // As hc: --if takes one exact status, and a blocked program is refused.
      const when = args[1] === "--if" ? args[2] : null, address = args[args.indexOf("--json") + 1];
      const terminal = b.core?.(address) ?? b.terminals.find((item) => item.address === address);
      if (when && terminal.status !== when) return refused(10, `${address} is ${terminal.status}, not ${when}`);
      if (terminal.status === "blocked") return refused(9, `${address} is blocked`);
      if (extra.pasted) return success({ started: false, turn: terminal.turn });
      terminal.status = "working";
      return success({ started: true, turn: terminal.turn });
    }
    if (args[0] === "get") {
      const terminal = b.core?.(args[2]) ?? b.terminals.find(({ address }) => address === args[2]);
      return terminal ? success({ ...terminal, status: terminal.status && { state: terminal.status } }) : refused(3, "not found");
    }
    throw new Error("Unexpected hc command " + args[0]);
  };
  const settled = async () => {
    assert.equal(await host.settle({ timeout: 90_000 }), true);
    assert.deepEqual(b.errors, []);
  };
  const open = async () => {
    const client = new Gitstave();
    clients.push(client);
    client.init({ folder: dir }, cx);
    await settled();
    return client;
  };
  t.after(async () => {
    try { await settled(); }
    finally {
      for (const client of clients) if (!client.closed) await client.close(cx);
      host.shutdown();
    }
  });
  const frame = (client) => {
    b.layout = true;
    try { return client.render(cx); }
    finally { b.layout = false; }
  };
  const at = (client, id) => find(frame(client), (node) => node?.attrs?.id === id);
  const click = (client, id) => {
    const button = at(client, id);
    if (button?.tag === "radio") return button.attrs.on_change(true, cx);
    if (button?.tag === "popover") return button.attrs.on_open_change(!button.attrs.open, cx);
    assert.equal(typeof button?.attrs.on_click, "function", id);
    button.attrs.on_click({}, cx);
  };
  const job = () => Object.values(b.shared[JOBS] ?? {})[0];
  const replaceJob = (fields) => {
    const key = Object.keys(b.shared[JOBS])[0];
    b.shared[JOBS] = { ...b.shared[JOBS], [key]: { ...job(), ...fields } };
  };
  const tick = async (client) => {
    client.agentJob.sync(cx);
    await settled();
  };
  const finish = async (client, status = "done") => {
    Object.assign(b.terminals.at(-1), { status, turn: b.terminals.at(-1).turn + 1 });
    await tick(client);
  };
  const start = async (client) => {
    click(client, "gc-conflict-start");
    await settled();
    assert.equal(client.agentJob.locked(), true);
    assert.ok(at(client, "gc-agent-card"));
  };
  return { b, cx, calls, settled, open, frame, at, click, job, replaceJob, tick, finish, start };
}

function merge(options) {
  const fixture = divergent(options);
  startOperation(fixture, "merge");
  return fixture;
}

test("picker retries discovery, puts Claude Code and Codex first, and remembers the picked installed agent", async (t) => {
  const { dir } = merge();
  const other = { key: "other", name: "Another agent", run: ["other"], installed: true };
  const absent = { key: "absent", name: "Unavailable", run: ["absent"], installed: false };
  let tries = 0;
  const ui = harness(t, dir, { knownAgents() {
    if (++tries === 1) throw new Error("Discovery offline");
    return [other, codex, absent, claude];
  } });
  const app = await ui.open();
  assert.match(content(ui.at(app, "gc-conflict-prompt")), /Discovery offline/);
  ui.click(app, "gc-conflict-agents-retry");
  await ui.settled();
  assert.equal(ui.at(app, "gc-conflict-agent-0"), null);
  ui.click(app, "gc-conflict-agent-popover");
  assert.match(content(ui.at(app, "gc-conflict-agent-0")), /Claude Code/);
  assert.ok(find(ui.at(app, "gc-conflict-agent-0"), (node) => node?.attrs?.path === claude.icon));
  assert.match(content(ui.at(app, "gc-conflict-agent-1")), /Codex/);
  assert.match(content(ui.at(app, "gc-conflict-agent-2")), /Another agent/);
  assert.equal(ui.at(app, "gc-conflict-agent-3"), null);
  // Escape closes the floating list before it means Decide later.
  app.keyDown({ key: "escape", modifiers: {} }, ui.cx);
  assert.equal(ui.at(app, "gc-conflict-agent-0"), null);
  assert.ok(ui.at(app, "gc-conflict-prompt"));
  ui.click(app, "gc-conflict-agent-popover");
  ui.click(app, "gc-conflict-agent-1");
  // A pick closes the list and checks the agent row, whose border lights up.
  assert.equal(ui.at(app, "gc-conflict-agent-0"), null);
  assert.equal(ui.at(app, "gc-conflict-agent").attrs.checked, true);
  assert.equal(ui.at(app, "gc-conflict-manual").attrs.checked, false);
  assert.notEqual(ui.at(app, "gc-conflict-agent-row").attrs.borderColor, ui.at(app, "gc-conflict-manual-row").attrs.borderColor);
  ui.click(app, "gc-conflict-manual");
  assert.equal(ui.at(app, "gc-conflict-manual").attrs.checked, true);
  assert.equal(ui.at(app, "gc-conflict-agent").attrs.checked, false);
  ui.click(app, "gc-conflict-agent");
  ui.click(app, "gc-conflict-later");
  ui.click(app, "gcc-operation-resolve");
  await ui.settled();
  assert.match(content(ui.at(app, "gc-conflict-agents")), /Codex/);
  await ui.start(app);
  const argv = ui.calls[0], task = argv.at(-1), launch = argv.indexOf("--");
  assert.deepEqual(argv.slice(0, 6), ["run", "--bg", "--json", "--no-parent", "--no-notify", "--cwd"]);
  assert.equal(argv[6], app.repo.root);
  assert.ok(argv.includes("gitstave.job=" + ui.job().token));
  assert.ok(argv.includes("herdr.space=space"));
  assert.ok(argv.includes("herdr.tab=" + ui.job().tab));
  assert.deepEqual(argv.slice(launch + 1, -1), codex.run);
  assert.match(task, /^Resolve conflicts on this repo\. A git merge is in progress/);
  assert.match(task, /stage each one with git add or git rm\. Do not commit, do not continue/);
  assert.doesNotMatch(task, /["\r\n]|one\.txt|topic/);
});

test("manual Hand to agent uses the configured task and tracks the background-tab fallback", async (t) => {
  const { dir } = merge();
  const custom = "Resolve only the conflicts with $ and % & ;";
  const ui = harness(t, dir, {
    modManifest: JSON.stringify({ settings: { agent: { task: custom } } }),
    run(command, args) {
      if (command !== "tab.new") return;
      assert.deepEqual(args.argv, codex.run);
      assert.equal(args.task, custom);
      assert.equal(args.focus, false);
      assert.equal(args.folder, app.repo.root);
      ui.b.terminals.push({ address: "fallback", state: "live", turn: 0, status: "working" });
    },
    hc(args, b) {
      if (args[0] === "run") {
        assert.equal(args.at(-1), custom);
        return { code: 2, stdout: "", stderr: "Program not found" };
      }
      assert.deepEqual(args, ["label", "fallback", "gitstave.job=" + ui.job().token]);
      b.terminals[0].labels = { "gitstave.job": ui.job().token };
      return success({});
    },
  });
  const app = await ui.open();
  ui.click(app, "gc-conflict-manual");
  ui.click(app, "gc-conflict-start");
  await ui.settled();
  ui.click(app, "gc-conflict-hand");
  await ui.settled();
  await ui.start(app);
  assert.equal(ui.job().address, "fallback");
  ui.click(app, "gc-agent-open");
  assert.deepEqual(ui.b.runs.at(-1), ["pane.focus", { terminal: "fallback" }]);
});

test("a fallback with ambiguous terminal identity unlocks and offers the candidate terminals", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir, {
    hc: () => ({ code: 2, stdout: "", stderr: "Program not found" }),
    run(command) {
      if (command === "tab.new") ui.b.terminals.push({ address: "t1" }, { address: "t2" });
    },
  });
  const app = await ui.open();
  ui.click(app, "gc-conflict-start");
  await ui.settled();
  assert.equal(app.agentJob.locked(), false);
  assert.match(content(ui.at(app, "gc-agent-result")), /Could not identify the new agent terminal/);
  ui.click(app, "gc-agent-candidate-1");
  assert.deepEqual(ui.b.runs.at(-1), ["pane.focus", { terminal: "t2" }]);
  assert.equal(ui.calls.length, 1);
});

test("two copies racing to start share one claim, and progress changes no job data", async (t) => {
  const { dir } = merge({ steps: 2 });
  write(dir, "already.txt", "already here");
  let writes = 0;
  const shared = new Proxy({}, {
    set(target, key, value) {
      if (key === JOBS) writes++;
      return Reflect.set(target, key, value);
    },
  });
  const ui = harness(t, dir, { shared });
  const first = await ui.open(), second = await ui.open();
  ui.click(second, "gcc-operation-resolve");
  await ui.settled();
  const secondStart = ui.at(second, "gc-conflict-start").attrs.on_click;
  ui.click(first, "gc-conflict-start");
  secondStart({}, ui.cx);
  await ui.settled();
  assert.equal(ui.calls.filter(([command]) => command === "run").length, 1);
  assert.ok(ui.at(first, "gc-agent-card"));
  assert.ok(ui.at(second, "gc-agent-card"));
  assert.equal(find(ui.at(second, "gc-tab-changes"), (node) => node?.attrs?.spin === 900).attrs.path,
    "mods/gitstave/icons/loader.svg");
  const before = writes;
  resolve(dir, "one.txt");
  // Deliver a real folder-watch invalidation through the stub host.
  const watches = ui.b.watches.filter((watch) => watch.dir === first.repo.root);
  assert.ok(watches.length);
  for (const watch of watches) watch.emit([first.repo.root + "/one.txt"]);
  await ui.settled();
  assert.match(content(ui.at(first, "gc-agent-card")), /1 of 2 files resolved/);
  await ui.tick(second);
  assert.equal(writes, before);
  assert.equal(ui.job().state, "starting");
});

test("turn-zero idle and null status keep the lock; blocked status makes Open agent primary", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.tick(app);
  assert.equal(ui.job().state, "starting");
  ui.b.terminals[0].status = null;
  ui.replaceJob({ started: Date.now() - 61_000 });
  await ui.tick(app);
  assert.match(content(ui.at(app, "gc-agent-card")), /Waiting for the agent/);
  assert.equal(ui.at(app, "gc-agent-open").attrs.background, app.colors.solid);
  ui.b.terminals[0].status = "blocked";
  await ui.tick(app);
  assert.match(content(ui.at(app, "gc-agent-card")), /Needs you/);
  ui.click(app, "gc-tab-history");
  await ui.settled();
  assert.match(content(ui.at(app, "gc-tab-changes")), /Needs you/);
  assert.equal(ui.at(app, "gc-agent-card"), null);
});

test("a turn with a working descendant stays locked until the descendant stops", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  resolve(dir);
  Object.assign(ui.b.terminals[0], { status: "done", turn: 1 });
  const child = { address: "child", parent: "t1", state: "live", status: "working", turn: 0 };
  ui.b.terminals.push(child);
  await ui.tick(app);
  assert.equal(app.agentJob.locked(), true);
  child.status = "idle";
  await ui.tick(app);
  assert.equal(ui.job().outcome, "ready");
});

test("a live labeled terminal is reattached after restart; a wrong label is evaluated as an exit", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  ui.b.terminals[0].status = "working";
  await ui.tick(app);
  await app.close(ui.cx);
  const reopened = await ui.open();
  assert.equal(ui.job().state, "working");
  assert.ok(ui.at(reopened, "gc-agent-card"));
  await reopened.close(ui.cx);
  ui.b.terminals[0].labels = { "gitstave.job": "another job" };
  ui.replaceJob({ attached: 0 });
  resolve(dir);
  const without = await ui.open();
  for (let i = 0; i < 3; i++) await ui.tick(without);
  assert.equal(ui.job().outcome, "ready");
  assert.equal(without.agentJob.locked(), false);
  assert.deepEqual([...new Set(ui.calls.slice(1).map(([command]) => command))], ["get"]);
});

test("exit without a status report evaluates the real repository", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  Object.assign(ui.b.terminals[0], { state: "finished", status: null, turn: 0 });
  resolve(dir);
  await ui.tick(app);
  assert.equal(ui.job().outcome, "ready");
  assert.match(content(ui.at(app, "gc-agent-result")), /Ready to review/);
  assert.equal(ui.at(app, "gcc-operation-continue").attrs.background, app.colors.solid);
});

test("different branch or operation wins over remaining conflicts", async (t) => {
  const fixture = divergent();
  runGit(fixture.dir, ["branch", "other", "HEAD"]);
  runGit(fixture.dir, ["merge", "--squash", "topic"], 1);
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  assert.match(ui.calls[0].at(-1), /folder has unresolved Git conflicts/);
  runGit(fixture.dir, ["symbolic-ref", "HEAD", "refs/heads/other"]);
  await ui.finish(app);
  assert.equal(ui.job().outcome, "different");
  assert.equal(app.agentJob.locked(), false);
  assert.match(content(ui.at(app, "gc-agent-result")), /other/);
  runGit(fixture.dir, ["reset", "--hard", "HEAD"]);
  runGit(fixture.dir, ["merge", "--squash", "topic"], 1);
  await app.refreshChanges(ui.cx, { refresh: true });
  if (!ui.at(app, "gc-conflict-prompt")) ui.click(app, "gcc-operation-resolve");
  await ui.settled();
  await ui.start(app);
  runGit(fixture.dir, ["reset", "--hard", "HEAD"]);
  startOperation(fixture, "merge");
  await ui.finish(app);
  assert.equal(ui.job().outcome, "different");
  assert.match(content(ui.at(app, "gc-agent-result")), /merge/i);
});

test("an agent that continues to a later rebase conflict unlocks and links the new commit", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  resolve(fixture.dir);
  runGit(fixture.dir, ["rebase", "--continue"], 1, { GIT_EDITOR: "true" });
  await ui.finish(app);
  const job = ui.job(), head = runGit(fixture.dir, ["rev-parse", "HEAD"]).trim();
  assert.equal(job.outcome, "continued");
  assert.deepEqual(job.commits, [head]);
  assert.equal(app.changes.conflictCount, 1);
  assert.equal(app.agentJob.locked(), false);
  assert.ok(ui.at(app, "gc-agent-" + head));
});

test("error and advanced idle count as stopped; remaining conflicts can be sent back to the same terminal", async (t) => {
  const { dir } = merge({ steps: 2 });
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app, "error");
  assert.match(content(ui.at(app, "gc-agent-card")), /Stopped with 2 files left/);
  ui.b.terminals[0].status = "idle";
  ui.click(app, "gc-agent-retry");
  await ui.settled();
  assert.deepEqual(ui.calls[1].slice(0, 5), ["send", "--if", "idle", "--json", "t1"]);
  resolve(dir);
  await ui.finish(app, "idle");
  assert.match(content(ui.at(app, "gc-agent-card")), /Stopped with 1 file left/);
  assert.equal(app.agentJob.locked(), true);
});

test("reaching a later rebase conflict with the same HEAD still reports an advanced operation", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  runGit(fixture.dir, ["rebase", "--skip"], 1, { GIT_EDITOR: "true" });
  assert.equal(runGit(fixture.dir, ["rev-parse", "HEAD"]).trim(), ui.job().head);
  await ui.finish(app);
  assert.equal(ui.job().outcome, "continued");
  assert.deepEqual(ui.job().commits, []);
  assert.equal(app.agentJob.locked(), false);
});

test("staged markers win over review and offer the manual workspace", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  runGit(dir, ["add", "--", "one.txt"]);
  await ui.finish(app);
  assert.equal(ui.job().outcome, "markers");
  assert.deepEqual(ui.job().markers, ["one.txt"]);
  assert.equal(app.agentJob.locked(), false);
  ui.click(app, "gc-agent-manual");
  await ui.settled();
  assert.ok(ui.at(app, "gc-conflict-workspace"));
});

test("review shows staged changes and also changed paths, including when the user continues into the next step", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  write(fixture.dir, "already.txt", "already changed");
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  resolve(fixture.dir);
  write(fixture.dir, "also.txt", "changed during the turn");
  await ui.finish(app, "idle");
  assert.deepEqual(ui.job().alsoChanged, ["also.txt"]);
  assert.equal(app.changes.stagedCount, 1);
  assert.match(content(ui.at(app, "gc-agent-result")), /Also changed: also\.txt/);
  assert.equal(ui.at(app, "gcc-operation-continue").attrs.background, app.colors.solid);
  ui.click(app, "gcc-operation-continue");
  await ui.settled();
  assert.equal(ui.at(app, "gc-conflict-prompt"), null);
  assert.equal(app.agentJob.locked(), true);
  assert.deepEqual(ui.job().conflictPaths, ["two.txt"]);
  assert.deepEqual(ui.calls[1].slice(0, 5), ["send", "--if", "idle", "--json", "t1"]);
  resolve(fixture.dir, "two.txt");
  await ui.finish(app);
  assert.equal(ui.job().outcome, "ready");
});

test("Continue starts a fresh terminal for the same agent when its previous terminal exited", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  resolve(fixture.dir);
  Object.assign(ui.b.terminals[0], { status: null, state: "finished" });
  await ui.tick(app);
  ui.click(app, "gcc-operation-continue");
  await ui.settled();
  assert.equal(ui.at(app, "gc-conflict-prompt"), null);
  assert.deepEqual(ui.calls.map(([command]) => command), ["run", "run"]);
  assert.deepEqual(ui.job().agent.run, codex.run);
  assert.equal(ui.job().address, "t2");
});

test("an unexpected commit unlocks and links the commit and any extra paths it introduced", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  resolve(dir);
  write(dir, "extra.txt", "also committed");
  runGit(dir, ["add", "extra.txt"]);
  runGit(dir, ["commit", "-qm", "Unexpected merge"]);
  await ui.finish(app);
  const head = runGit(dir, ["rev-parse", "HEAD"]).trim();
  assert.equal(ui.job().outcome, "committed");
  assert.deepEqual(ui.job().commits, [head]);
  assert.deepEqual(ui.job().alsoChanged, ["extra.txt"]);
  assert.equal(app.agentJob.locked(), false);
  ui.click(app, "gc-agent-" + head);
  await ui.settled();
  assert.equal(app.view, "history");
  assert.equal(app.history.selected, head);
});

test("resolved squash conflicts unlock without offering Continue", async (t) => {
  const { dir } = divergent();
  runGit(dir, ["merge", "--squash", "topic"], 1);
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  resolve(dir);
  await ui.finish(app);
  assert.equal(ui.job().outcome, "resolved");
  assert.equal(app.agentJob.locked(), false);
  assert.match(content(ui.at(app, "gc-agent-result")), /no Git operation to continue/);
  assert.equal(ui.at(app, "gcc-operation-continue"), null);
});

test("an aborted rebase returns to orig-head even though launch HEAD differs", async (t) => {
  const fixture = divergent({ steps: 2 });
  const original = startOperation(fixture, "rebase");
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  assert.notEqual(ui.job().head, original);
  runGit(fixture.dir, ["rebase", "--abort"]);
  await ui.finish(app);
  assert.equal(ui.job().outcome, "aborted");
  assert.equal(app.agentJob.locked(), false);
  assert.match(content(ui.at(app, "gc-agent-result")), /operation was aborted/);
});

test("Stop keeps the lock and Take over only opens manual mode after a confirmed interrupt", async (t) => {
  const { dir } = merge();
  let interrupts = 0;
  const ui = harness(t, dir, {
    hc(args, b) {
      if (args[0] === "run") {
        const address = "t" + (b.terminals.length + 1);
        b.terminals.push({ address, labels: { "gitstave.job": ui.job().token }, state: "live", status: "working", turn: 0 });
        return success({ address });
      }
      assert.deepEqual(args, ["interrupt", "--json", b.terminals.at(-1).address]);
      interrupts++;
      if (interrupts === 1) return success({ outcome: "still_working" });
      Object.assign(b.terminals.at(-1), { status: "idle", turn: 1 });
      return success({ outcome: "stopped" });
    },
  });
  const app = await ui.open();
  await ui.start(app);
  ui.click(app, "gc-agent-take-over");
  await ui.settled();
  assert.match(content(ui.at(app, "gc-agent-card")), /has not confirmed/);
  assert.equal(ui.at(app, "gc-conflict-workspace"), null);
  assert.equal(app.agentJob.locked(), true);
  ui.click(app, "gc-agent-take-over");
  await ui.settled();
  assert.equal(app.agentJob.locked(), false);
  assert.ok(ui.at(app, "gc-conflict-workspace"));

  ui.click(app, "gc-conflict-hand");
  await ui.settled();
  await ui.start(app);
  ui.click(app, "gc-agent-stop");
  await ui.settled();
  assert.equal(app.agentJob.locked(), true);
  assert.match(content(ui.at(app, "gc-agent-card")), /Agent stopped/);
  ui.click(app, "gc-agent-unlock");
  assert.match(content(ui.at(app, "gc-agent-confirmation")), /may still be writing/);
  ui.click(app, "gc-agent-confirm");
  await ui.settled();
  assert.equal(app.agentJob.locked(), false);
  assert.equal(ui.job().state, "cancelled");
});

test("replacing an unmatched starting claim after 60 seconds requires explicit confirmation", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir, { hc: () => success({}) });
  const app = await ui.open();
  await ui.start(app);
  ui.replaceJob({ started: Date.now() - 61_000 });
  const token = ui.job().token;
  ui.click(app, "gc-agent-replace");
  assert.equal(ui.calls.length, 1);
  assert.match(content(ui.at(app, "gc-agent-confirmation")), /Start another agent/);
  ui.click(app, "gc-agent-confirm");
  await ui.settled();
  assert.equal(ui.calls.length, 2);
  assert.notEqual(ui.job().token, token);
  assert.equal(app.agentJob.locked(), true);
});

test("unlocking a starting job before its Git preflight completes cancels the launch", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  let release;
  const preflight = new Promise((resolve) => { release = resolve; });
  ui.b.exec = async (command, args, options) => {
    if (args.includes("status")) await preflight;
    return exec(command, args, options);
  };
  try {
    ui.click(app, "gc-conflict-start");
    assert.equal(app.agentJob.locked(), true);
    ui.click(app, "gc-agent-unlock");
    ui.click(app, "gc-agent-confirm");
    assert.equal(ui.job().state, "cancelled");
  } finally {
    release();
  }
  await ui.settled();
  assert.deepEqual(ui.calls, []);
});

test("a dialog already open in another copy cannot abort during an agent job", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), first = await ui.open(), second = await ui.open();
  ui.click(second, "gcc-operation-abort");
  assert.ok(ui.at(second, "gc-operation-ask"));
  await ui.start(first);
  ui.click(second, "gc-operation-confirm");
  await ui.settled();
  assert.match(runGit(dir, ["status", "--short"]), /UU one\.txt/);
  assert.equal(second.remoteDisabled("pull"), true);
  assert.equal(second.remoteDisabled("fetch"), false);
  second.branches.toggle(ui.cx);
  await ui.settled();
  assert.equal(ui.at(second, "gbr-new-branch")?.attrs.opacity, 0.45);
  second.branches.openAsk("new-branch", null, second.branches.list, ui.cx);
  assert.equal(second.branches.ask, null);
});

test("a write queued before the claim checks the lock again before invoking Git", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), first = await ui.open(), second = await ui.open();
  let release;
  second.writeQueues.set(second.repo.root, new Promise((resolve) => { release = resolve; }));
  try {
    ui.click(second, "gcc-operation-abort");
    ui.click(second, "gc-operation-confirm");
    assert.equal(second.writing, true);
    ui.click(first, "gc-conflict-start");
    assert.equal(first.agentJob.locked(), true);
  } finally {
    release();
  }
  await ui.settled();
  assert.match(runGit(dir, ["status", "--short"]), /UU one\.txt/);
  assert.equal(second.writing, false);
  assert.ok(ui.at(first, "gc-agent-card"));
});

for (const status of ["done", "idle"]) {
  test(`an agent that answers after ending ${status} with a question is followed again and evaluated`, async (t) => {
    const { dir } = merge();
    const ui = harness(t, dir), app = await ui.open();
    await ui.start(app);
    await ui.finish(app, status);
    assert.equal(ui.job().outcome, "remaining");
    await ui.tick(app);
    assert.equal(ui.job().outcome, "remaining");
    ui.b.terminals[0].status = "working";
    await ui.tick(app);
    assert.equal(ui.job().state, "working");
    assert.match(content(ui.at(app, "gc-agent-card")), /is resolving conflicts/);
    resolve(dir);
    await ui.finish(app, status);
    assert.equal(ui.job().outcome, "ready");
    assert.equal(app.agentJob.locked(), false);
  });
}

test("a turn that passed between two ticks, also after an error, is evaluated", async (t) => {
  const { dir } = merge({ steps: 2 });
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app, "error");
  assert.equal(ui.job().remaining, 2);
  resolve(dir);
  resolve(dir, "two.txt");
  await ui.finish(app);
  await ui.tick(app);
  assert.equal(ui.job().outcome, "ready");
});

test("a dialog that opens and closes without a turn is evaluated again", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app);
  ui.b.terminals[0].status = "blocked";
  await ui.tick(app);
  assert.match(content(ui.at(app, "gc-agent-card")), /Needs you/);
  ui.b.terminals[0].status = "idle";
  await ui.tick(app);
  assert.equal(ui.job().outcome, "remaining");
});

for (const late of [false, true]) {
  test(`a prompt after a ${late ? "late" : "confirmed"} Stop goes back to working and unlocks at the end`, async (t) => {
    const { dir } = merge();
    const ui = harness(t, dir, { hc(args, b) {
      if (args[0] === "run") {
        b.terminals.push({ address: "t1", labels: { "gitstave.job": ui.job().token }, state: "live", status: "working", turn: 0 });
        return success({ address: "t1" });
      }
      assert.equal(args[0], "interrupt");
      if (late) return success({ outcome: "still_working" });
      Object.assign(b.terminals[0], { status: "idle", turn: 1 });
      return success({ outcome: "stopped" });
    } });
    const app = await ui.open();
    await ui.start(app);
    ui.click(app, "gc-agent-stop");
    await ui.settled();
    await ui.tick(app);
    assert.equal(ui.job().stop, late ? "requested" : "stopped");
    Object.assign(ui.b.terminals[0], { status: "idle", turn: 1 });
    await ui.tick(app);
    assert.equal(ui.job().stop, "stopped");
    assert.equal(app.agentJob.locked(), true);
    ui.b.terminals[0].status = "working";
    await ui.tick(app);
    assert.equal(ui.job().stop, null);
    assert.equal(ui.job().state, "working");
    resolve(dir);
    await ui.finish(app);
    assert.equal(ui.job().outcome, "ready");
  });
}

test("Ask it to go on and Continue send to a terminal that reports done", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = harness(t, fixture.dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app);
  ui.click(app, "gc-agent-retry");
  await ui.settled();
  const sent = () => ui.calls.slice(-2).map((args) => args.slice(0, 3));
  assert.deepEqual(sent(), [["get", "--json", "t1"], ["send", "--json", "t1"]]);
  resolve(fixture.dir);
  await ui.finish(app);
  ui.calls.length = 0;
  ui.click(app, "gcc-operation-continue");
  await ui.settled();
  assert.deepEqual(sent(), [["get", "--json", "t1"], ["send", "--json", "t1"]]);
  assert.equal(ui.b.terminals[0].status, "working");
  assert.equal(app.agentJob.locked(), true);
});

test("a list that still says idle falls back to the done check", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app, "idle");
  ui.b.core = () => ({ ...ui.b.terminals[0], status: "done" });
  ui.click(app, "gc-agent-retry");
  await ui.settled();
  assert.deepEqual(ui.calls.slice(1).map((args) => args.slice(0, 2)), [["send", "--if"], ["get", "--json"], ["send", "--json"]]);
});

for (const [name, change] of Object.entries({
  working: { status: "working" }, blocked: { status: "blocked" }, "in another turn": { turn: 9 } })) {
  test(`nothing is sent to an agent that turns out to be ${name}`, async (t) => {
    const { dir } = merge();
    const ui = harness(t, dir), app = await ui.open();
    await ui.start(app);
    await ui.finish(app);
    ui.b.core = () => ({ ...ui.b.terminals[0], ...change });
    ui.click(app, "gc-agent-retry");
    await ui.settled();
    assert.deepEqual(ui.calls.slice(1).map(([command]) => command), ["get"]);
    assert.equal(ui.job().outcome, "send-error");
    assert.equal(app.agentJob.locked(), true);
  });
}

test("a message pasted but not submitted is reported without offering to paste it twice", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir, { pasted: true }), app = await ui.open();
  await ui.start(app);
  await ui.finish(app);
  ui.click(app, "gc-agent-retry");
  await ui.settled();
  assert.match(content(ui.at(app, "gc-agent-card")), /may not have been submitted/);
  assert.equal(ui.at(app, "gc-agent-retry"), null);
  assert.equal(app.agentJob.locked(), true);
  ui.b.terminals[0].status = "working";
  await ui.tick(app);
  assert.equal(ui.job().state, "working");
});

test("missing terminals keep the lock until Herdr confirms, also on Take over, and a returning turn locks again", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  ui.b.terminals[0].status = "working";
  await ui.tick(app);
  ui.replaceJob({ attached: 0 });
  resolve(dir);
  const all = ui.b.terminals;
  // The harness also ticks by itself, so a list is not left empty for long.
  const once = () => { ui.b.terminals = []; app.agentJob.sync(ui.cx); app.agentJob.sync(ui.cx); ui.b.terminals = all; };
  once();
  await ui.tick(app);
  assert.equal(app.agentJob.locked(), true);
  once();
  await ui.tick(app);
  assert.equal(ui.calls.length, 1);
  ui.b.terminals = [];
  ui.b.machines = [{ name: null, layout: "loading" }];
  for (let i = 0; i < 5; i++) await ui.tick(app);
  assert.equal(ui.calls.length, 1);
  ui.b.machines = undefined;
  ui.b.core = () => all[0];
  for (let i = 0; i < 4; i++) await ui.tick(app);
  assert.ok(ui.calls.some(([command]) => command === "get"));
  assert.equal(app.agentJob.locked(), true);
  const hc = ui.b.hc;
  ui.b.hc = async (args) => args[0] === "interrupt" ? success({ outcome: "still_working" }) : hc(args);
  ui.click(app, "gc-agent-take-over");
  await ui.settled();
  assert.equal(app.agentJob.locked(), true);
  assert.equal(ui.at(app, "gc-conflict-workspace"), null);
  ui.replaceJob({ stop: null, evaluatedTurn: null });
  ui.b.core = undefined;
  for (let i = 0; i < 4; i++) await ui.tick(app);
  assert.equal(ui.job().outcome, "ready");
  assert.equal(app.agentJob.locked(), false);
  ui.b.terminals = all;
  await ui.tick(app);
  assert.equal(app.agentJob.locked(), true, "the same turn still works");
  assert.equal(ui.job().state, "working");
});

test("Ask it to go on with a late terminal list does not start a second agent", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app);
  const all = ui.b.terminals;
  ui.b.terminals = [];
  ui.b.core = () => all[0];
  ui.click(app, "gc-agent-retry");
  await ui.settled();
  assert.deepEqual(ui.calls.map(([command]) => command).filter((command) => command !== "get"), ["run", "send"]);
});

test("a list that empties while Git is read does not unlock", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  resolve(dir);
  const all = ui.b.terminals;
  Object.assign(all[0], { status: "done", turn: 1 });
  ui.b.core = () => all[0];
  ui.b.exec = (...args) => { ui.b.terminals = []; return exec(...args); };
  await ui.tick(app);
  assert.equal(app.agentJob.locked(), true);
  ui.b.exec = exec;
  ui.b.terminals = all;
  await ui.tick(app);
  assert.equal(ui.job().outcome, "ready");
});

for (const outcome of ["aborted", "continued", "markers", "unmatched", "launch-error", "committed", "resolved", "different"]) {
  test(`a result of ${outcome} can be dismissed, and goes once the repository moved on`, async (t) => {
    const { dir } = divergent();
    const ui = harness(t, dir), app = await ui.open();
    const head = runGit(dir, ["rev-parse", "HEAD"]).trim();
    const key = app.conflict.key();
    const record = { token: "x", label: "x", state: "review", outcome, error: "Failed", agent: codex, operation: null, head,
      resultHead: head, resultKey: null, conflictPaths: [], changedPaths: [], started: Date.now() };
    const put = (fields) => { ui.b.shared[JOBS] = { [key]: { ...record, ...fields } }; };
    put();
    ui.click(app, "gc-agent-dismiss");
    assert.deepEqual(ui.b.shared[JOBS], {});
    assert.equal(ui.at(app, "gc-agent-result"), null);
    put();
    await app.refreshChanges(ui.cx, { refresh: true });
    assert.ok(ui.job(), "the result still describes the repository");
    runGit(dir, ["commit", "--allow-empty", "-qm", "Moved on"]);
    put({ recorded: Date.now() + 60_000 });
    await app.refreshChanges(ui.cx, { refresh: true });
    assert.ok(ui.job(), "an older read proves nothing");
    put();
    await app.refreshChanges(ui.cx, { refresh: true });
    assert.equal(ui.job(), undefined);
  });
}

test("Dismiss on Ready keeps Continue's handoff, and a finished operation drops the job", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  resolve(dir);
  await ui.finish(app);
  ui.click(app, "gc-agent-dismiss");
  assert.equal(ui.at(app, "gc-agent-result"), null);
  assert.equal(ui.job().outcome, "ready");
  ui.click(app, "gcc-operation-continue");
  await ui.settled();
  assert.equal(ui.job(), undefined);
});

test("records of removed worktrees and old results are dropped, live and recent ones stay", async (t) => {
  const { dir } = divergent();
  const ui = harness(t, dir), app = await ui.open();
  const started = Date.now() - 8 * 24 * 3600_000;
  const record = { state: "working", label: "a", started, commonDir: app.repo.commonDir, root: dir + "-gone" };
  ui.b.terminals = [{ address: "t9", labels: { "gitstave.job": "live" }, state: "live" }];
  ui.b.shared[JOBS] = { removed: record, live: { ...record, label: "live" }, recent: { ...record, started: Date.now() },
    present: { ...record, root: app.worktrees[0].path }, result: { ...record, commonDir: null, state: "cancelled" } };
  await app.refreshChanges(ui.cx, { refresh: true });
  assert.deepEqual(Object.keys(ui.b.shared[JOBS]).sort(), ["live", "present", "recent"]);
});

test("more conflicts than a shared array may hold keep every check", async (t) => {
  const { dir } = merge();
  const many = Array.from({ length: 10_500 }, (_, i) => `many/${i}.txt`);
  const shared = new Proxy({}, { set(target, key, value) {
    JSON.stringify(value, (_key, item) => {
      if (Array.isArray(item) && item.length > 10_000) throw new Error(`array has ${item.length} items, over the 10000-item bridge limit`);
      return item;
    });
    return Reflect.set(target, key, value);
  } });
  const ui = harness(t, dir, { shared }), app = await ui.open();
  const blob = runGit(dir, ["rev-parse", "HEAD:one.txt"]).trim();
  execFileSync("git", ["update-index", "--index-info"], { cwd: dir,
    input: many.flatMap((path) => [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\t${path}\n`)).join("") });
  await app.refreshChanges(ui.cx, { refresh: true, dirty: true });
  await ui.settled();
  assert.equal(app.changes.conflictCount, 10_501);
  ui.click(app, "gc-conflict-start");
  await ui.settled();
  assert.match(content(ui.at(app, "gc-agent-card")), /0 of 10501 files resolved/);
  assert.equal(ui.job().conflictPaths.count, 10_501);
  assert.equal(ui.calls.filter(([command]) => command === "run").length, 1);
  runGit(dir, ["rm", "-q", "--cached", "--", "many/9999.txt"]);
  write(dir, "extra.txt", "x");
  await app.refreshChanges(ui.cx, { refresh: true, dirty: true });
  assert.match(content(ui.at(app, "gc-agent-card")), /1 of 10501 files resolved/);
  await ui.finish(app);
  assert.equal(ui.job().outcome, "remaining");
  assert.deepEqual(ui.job().alsoChanged, ["extra.txt"]);
});

test("the progress of 5,000 conflicts is counted once per read of Changes", async (t) => {
  const { dir } = merge();
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  const all = Array.from({ length: 5000 }, (_, i) => `many/${i}.txt`);
  ui.replaceJob({ token: "many", conflictPaths: all });
  let reads = 0;
  app.changes.conflicts = all.slice(1).map((path) => ({ get path() { reads++; return path; } }));
  app.agentJob.progress(ui.job(), app.changes.conflicts);
  assert.equal(reads, 4999);
  assert.match(content(ui.at(app, "gc-agent-card")), /1 of 5000 files resolved/);
  assert.equal(reads, 4999);
});

test("a reused terminal's error ends the job once it has been seen working, also without a new turn", async (t) => {
  const { dir } = merge({ steps: 2 });
  const ui = harness(t, dir), app = await ui.open();
  await ui.start(app);
  await ui.finish(app, "error");
  const terminal = ui.b.terminals[0];
  terminal.status = "idle";
  // The send is answered before the agent shows any status of its own.
  ui.b.hc = async () => success({ started: true, turn: terminal.turn });
  ui.click(app, "gc-agent-retry");
  await ui.settled();
  assert.equal(ui.job().reused, true);
  // The error of the turn before, shown again before the agent works.
  terminal.status = "error";
  await ui.tick(app);
  assert.equal(ui.job().state, "starting");
  terminal.status = "working";
  await ui.tick(app);
  assert.equal(ui.job().state, "working");
  terminal.status = "error";
  await ui.tick(app);
  assert.equal(ui.job().state, "failed");
  assert.equal(ui.job().outcome, "remaining");
  // Followed again after that, in the same turn.
  terminal.status = "working";
  await ui.tick(app);
  assert.equal(ui.job().state, "working");
  terminal.status = "error";
  await ui.tick(app);
  assert.equal(ui.job().outcome, "remaining");
});
