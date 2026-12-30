import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";
import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

after(cleanup);

// Use the real controller, views and Git modules. Only the host is simulated.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../history.js" || specifier === "../changes.js") {
      return next(new URL(specifier, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../mods/gitstave/ui/app.js");

function findNode(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function words(node) {
  return typeof node === "string" ? node : (node?._children ?? []).map(words).join(" ");
}

async function fixture(t, { tracked = true, timeout = 0, preference = null } = {}) {
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const origin = temp(), source = initRepo(temp()), root = initRepo(temp());
  sh(origin, ["init", "-qb", "main", "--bare"]);
  const base = commit(source, "base", { files: { "shared.txt": "base\n" } });
  sh(source, ["remote", "add", "origin", origin]);
  sh(source, ["push", "-q", "origin", "main"]);
  sh(root, ["remote", "add", "origin", origin]);
  sh(root, ["fetch", "-q", "origin"]);
  sh(root, ["reset", "-q", "--hard", "origin/main"]);
  if (tracked) sh(root, ["branch", "-q", "-u", "origin/main"]);
  const bench = makeBench(root, {
    exec: (program, args, options) => new Promise((resolve, reject) => {
      execFile(program, args, {
        cwd: options?.cwd, encoding: "utf8", windowsHide: true, timeout: args.includes("push") && args.includes("--porcelain") ? timeout : 0,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error?.code ?? 0, stdout, stderr });
      });
    }),
  });
  const host = new Host(bench);
  const app = new Gitstave();
  t.after(async () => {
    await app.close();
    host.shutdown();
    await host.settle({ timeout: 45000 });
  });
  const settle = async () => {
    assert.equal(await host.settle({ timeout: 45000 }), true);
    assert.deepEqual(bench.errors, []);
  };
  app.init({}, host.cx);
  await settle();
  const preferenceKey = `gitstave.pull.${app.repo.commonDir}`;
  if (preference) localStorage.setItem(preferenceKey, preference);
  const render = () => app.render(host.cx);
  const find = (id) => findNode(render(), id);
  const click = (id) => {
    const element = find(id);
    assert.ok(element?.attrs.on_click, `No clickable element ${id}`);
    element.attrs.on_click({}, host.cx);
  };
  const refresh = async () => {
    app.refreshAll(host.cx);
    await settle();
  };
  const key = (key) => app.keyDown({ key }, host.cx);
  return { app, origin, source, root, base, host, bench, settle, find, click, refresh, key, render, preferenceKey };
}

test("Publish names the chosen remote and keeps the differently named upstream explicit", async (t) => {
  const { app, root, origin, base, find, click, key, refresh, settle, bench } = await fixture(t);
  const elsewhere = temp();
  sh(elsewhere, ["init", "-qb", "main", "--bare"]);
  sh(root, ["remote", "add", "else/where", elsewhere]);
  sh(root, ["switch", "-qc", "topic", "--track", "origin/main"]);
  const tip = commit(root, "topic", { files: { "topic.txt": "topic\n" } });
  await refresh();
  assert.match(words(find("gc-push")), /Publish/);
  click("gc-push");
  await settle();
  assert.match(words(find("gc-remote-upstream")), /Push to origin\/main/);
  assert.match(words(find("gc-remote-publish-0")), /Publish to else\/where\/topic/);
  key("escape");
  assert.equal(find("gc-remote-ask"), null);
  assert.equal(sh(origin, ["rev-parse", "main"]).trim(), base);
  click("gc-push");
  await settle();
  click("gc-remote-publish-0");
  await settle();
  assert.equal(sh(elsewhere, ["rev-parse", "topic"]).trim(), tip);
  assert.equal(sh(origin, ["rev-parse", "main"]).trim(), base);
  assert.equal(app.changes.upstream, "else/where/topic");
  assert.match(words(find("gc-push")), /Push/);
  sh(root, ["branch", "--unset-upstream"]);
  bench.watches.find((watch) => watch.dir === app.repo.root).emit([join(root, ".git", "config")]);
  const deadline = Date.now() + 20000;
  while (!words(find("gc-push")).includes("Publish") && Date.now() < deadline) await sleep(20);
  await settle();
  assert.match(words(find("gc-push")), /Publish/);
});

test("Pull and Push show the commits they would move, refreshed by a fetch", async (t) => {
  const { app, root, source, host, find, click, settle, refresh } = await fixture(t);
  const pill = (id) => words(find(id)).match(/\d+/)?.[0] ?? null;
  assert.equal(pill("gc-pull"), null);
  assert.equal(pill("gc-push"), null);
  for (let i = 0; i < 5; i++) commit(source, `incoming ${i}`, { files: { [`in${i}.txt`]: `${i}\n` } });
  sh(source, ["push", "-q", "origin", "main"]);
  commit(root, "local 1", { files: { "l1.txt": "1\n" } });
  commit(root, "local 2", { files: { "l2.txt": "2\n" } });
  await refresh();
  assert.equal(pill("gc-pull"), null);
  assert.equal(pill("gc-push"), "2");
  click("gc-fetch");
  await settle();
  assert.equal(pill("gc-pull"), "5");
  assert.equal(pill("gc-push"), "2");
  assert.equal(pill("gc-force-push"), null);

  const drawn = app.changes;
  app.changes = { ...drawn, upstreamKnown: false };
  assert.equal(pill("gc-pull"), null);
  assert.equal(pill("gc-push"), null);
  app.changes = { ...drawn, branch: "other" };
  assert.equal(pill("gc-pull"), null);
  assert.equal(pill("gc-push"), null);
  app.changes = drawn;

  app.narrow = true;
  app.setView("changes", host.cx);
  await settle();
  assert.equal(pill("gc-remote-menu"), "5");
  app.narrow = false;

  // Push would send to another remote, so the upstream's ahead count is not
  // what it would send.
  const alternate = temp();
  sh(alternate, ["init", "-qb", "main", "--bare"]);
  sh(root, ["remote", "add", "alternate", alternate]);
  sh(root, ["config", "branch.main.pushRemote", "alternate"]);
  await refresh();
  assert.match(words(find("gc-push")), /Push/);
  assert.equal(pill("gc-pull"), "5");
  assert.equal(pill("gc-push"), null);
  sh(root, ["config", "--unset", "branch.main.pushRemote"]);
  await refresh();
  assert.equal(pill("gc-push"), "2");

  sh(root, ["switch", "-q", "--detach"]);
  await refresh();
  assert.equal(pill("gc-pull"), null);
  assert.equal(pill("gc-push"), null);

  sh(root, ["switch", "-qc", "topic"]);
  commit(root, "topic", { files: { "topic.txt": "topic\n" } });
  await refresh();
  assert.match(words(find("gc-push")), /Publish/);
  assert.equal(pill("gc-push"), null);
});

test("narrow Remote menu fetches and shows the refreshed upstream counts", async (t) => {
  const { app, source, host, find, click, key, settle, render } = await fixture(t);
  commit(source, "incoming", { files: { "incoming.txt": "upstream\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  app.narrow = true;
  app.setView("changes", host.cx);
  await settle();
  assert.equal(find("gc-push"), null);
  click("gc-remote-menu");
  assert.ok(find("gc-push"));
  key("escape");
  assert.equal(find("gc-push"), null);
  click("gc-remote-menu");
  click("gc-fetch");
  assert.match(words(find("gc-remote-progress")), /Fetching \u00B7 0s/);
  await settle();
  assert.match(words(render()), /\u21931/);
  assert.equal(find("gc-remote-progress"), null);
  assert.equal(find("gc-push"), null);
});

test("a rejected push offers an explicit force review with the remote tip and commits", async (t) => {
  const { app, root, source, origin, find, click, refresh, settle } = await fixture(t);
  const local = commit(root, "local", { files: { "local.txt": "local\n" } });
  const remote = commit(source, "remote commit to remove", { files: { "upstream.txt": "upstream\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  // Obtain the object's history while keeping the remote-tracking ref the
  // controller sees at its previous tip, so the button comes from rejection.
  sh(root, ["fetch", "-q", origin, "main"]);
  await refresh();
  assert.equal(find("gc-force-push"), null);
  click("gc-push");
  await settle();
  assert.match(app.lastMessage, /failed to push/);
  click("gc-force-push");
  await settle();
  assert.match(words(find("gc-remote-ask")), new RegExp(remote));
  assert.match(words(find("gc-remote-ask")), /remote commit to remove/);
  click("gc-remote-confirm-force");
  await settle();
  assert.equal(sh(origin, ["rev-parse", "main"]).trim(), local);
});

test("divergent pull can be cancelled and remembers a conflict-producing merge choice", async (t) => {
  const { app, root, source, click, find, refresh, settle, preferenceKey } = await fixture(t, { preference: "rebase" });
  const head = commit(root, "local", { files: { "shared.txt": "local\n" } });
  commit(source, "incoming", { files: { "shared.txt": "incoming\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  await refresh();
  click("gc-pull");
  await settle();
  assert.match(words(find("gc-remote-ask")), /Pull requires a merge or rebase/);
  assert.equal(find("gc-remote-rebase").attrs.background, app.colors.solid);
  click("gc-remote-cancel");
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), head);
  assert.equal(localStorage.getItem(preferenceKey), "rebase");
  assert.ok(find("gc-force-push"), "divergence also offers a force review");
  click("gc-pull");
  await settle();
  click("gc-remote-merge");
  await settle();
  assert.equal(localStorage.getItem(preferenceKey), "merge");
  assert.equal(app.view, "changes");
  assert.match(words(find("gcc-operation")), /Merge in progress.*1 conflict/);
  assert.match(words(find("gc-conflict-prompt")), /Merge stopped on conflicts/);
});

test("remote progress spins natively, ticks only while visible and warns on an unknown push", async (t) => {
  const { app, root, find, click, refresh, settle, host, bench } = await fixture(t, { timeout: 3500 });
  t.after(() => sleep(2000)); // An interrupted hook can outlive Git on Windows.
  const hook = ".git/hooks/pre-push";
  write(root, hook, '#!/bin/sh\ntouch "$PWD/hook-started"\nsleep 5\nexit 1\n');
  chmodSync(join(root, hook), 0o755);
  commit(root, "outgoing", { files: { "outgoing.txt": "outgoing\n" } });
  await refresh();
  click("gc-push");
  const deadline = Date.now() + 20000;
  while (!existsSync(join(root, "hook-started")) && Date.now() < deadline) await sleep(20);
  assert.ok(existsSync(join(root, "hook-started")));
  const progress = find("gc-remote-progress");
  assert.ok(progress._children[0].calls.includes("spin"));
  app.remoteBusy.lastTick = Date.now() - 1100;
  bench.visible = false;
  const count = bench.notifies;
  app.tickRemote(host.cx);
  assert.equal(bench.notifies, count);
  bench.visible = true;
  app.tickRemote(host.cx);
  app.tickRemote(host.cx);
  assert.equal(bench.notifies, count + 1);
  await settle();
  assert.equal(find("gc-remote-progress"), null);
  assert.match(app.lastMessage, /may still be running.*push result is unknown/i);
  assert.equal(bench.notifications.find((n) => /unknown/.test(n.title))?.level, "warning");
});
