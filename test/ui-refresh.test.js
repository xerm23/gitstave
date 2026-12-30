// The refresh policy: backoff for watch events, the 20 s poll in Changes only,
// entering a tab, hidden windows, an unhealthy or failed watch, and the
// rested-selection wait for commit details. Real controller on the stub host;
// reads are counted through the fake backends and `bench.exec`.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;

const POLL_MS = 20000;
const hash = (n) => n.toString(16).padStart(40, "0");

async function started(extra = {}) {
  const backend = { total: 50, pageSize: 50, signatureVersion: 1, snapshotCalls: 0, pageCalls: [], changesCalls: 0, ...extra };
  globalThis.__gcBackend = backend;
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const execs = { count: 0 };
  const bench = makeBench("D:/fixture/repo", { exec: async () => { execs.count++; return { code: 0, stdout: "", stderr: "" }; } });
  const host = new Host(bench);
  const delays = [];
  const after = host.cx.timer.after;
  host.cx.timer.after = (ms, fn) => { delays.push(ms); return after(ms, fn); };
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  assert.equal(await host.settle(), true);
  for (let i = 0; i < 100 && !(client.validated && client.watch.started); i++) await sleep(20);
  assert.equal(await host.settle(), true);
  delays.length = 0;
  const emit = (paths) => bench.watches.filter((w) => w.dir === bench.repo).at(-1).emit(paths);
  return { client, host, bench, backend, delays, execs, emit };
}

const age = (client) => { client.lastPoll = Date.now() - POLL_MS - 1; };
const reads = (b, e) => [b.snapshotCalls, b.changesCalls, e.count];

test("a storm of events is bounded and ends with one read after the last event", async () => {
  const { client, host, backend } = await started();
  try {
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    const starts = [];
    backend.changesGate = async () => { starts.push(Date.now()); await sleep(100); };
    const before = backend.changesCalls;
    const t0 = Date.now();
    let last = 0;
    while (Date.now() - t0 < 3000) {
      client.queueChanges(host.cx, true); last = Date.now();
      await sleep(20);
    }
    assert.equal(await host.settle({ timeout: 10000 }), true);
    const count = backend.changesCalls - before;
    // One process per read, under 3 a second.
    assert.ok(count <= Math.ceil((last - t0) / 334) + 2, `reads: ${count}`);
    assert.ok(count >= 3);
    assert.ok(starts.at(-1) > last, "the final read starts after the last event");
  } finally { host.shutdown(); }
});

test("a single save keeps 140 ms, also after a storm went quiet", async () => {
  const { client, host, backend, delays } = await started();
  try {
    client.queueChanges(host.cx, true);
    assert.deepEqual(delays, [140]);
    assert.equal(await host.settle(), true);
    delays.length = 0;
    for (let i = 0; i < 10; i++) { client.queueChanges(host.cx, true); await sleep(30); }
    assert.equal(await host.settle({ timeout: 10000 }), true);
    assert.ok(delays.some((d) => d > 140));
    await sleep(800);
    delays.length = 0;
    client.queueChanges(host.cx, true);
    assert.deepEqual(delays, [140]);
    assert.equal(await host.settle(), true);
    assert.ok(backend.changesCalls > 0);
  } finally { host.shutdown(); }
});

test("a read in flight does not let the next one start before its backoff", async () => {
  const { client, host, backend } = await started();
  try {
    const starts = [];
    backend.changesGate = async () => { starts.push(Date.now()); await sleep(300); };
    client.refreshChanges(host.cx, { refresh: true, quiet: true });
    client.queueChanges(host.cx, true);
    for (let i = 0; i < 100 && starts.length < 2; i++) await sleep(50);
    assert.equal(starts.length, 2);
    assert.ok(starts[1] - starts[0] >= 550, `gap ${starts[1] - starts[0]}`);
  } finally { host.shutdown(); }
});

test("idle History and Stashes tabs run no Git while the watch is healthy", async () => {
  for (const view of ["history", "stashes"]) {
    const { client, host, backend, execs } = await started();
    try {
      client.setView(view, host.cx);
      assert.equal(await host.settle(), true);
      assert.equal(client.watch.healthy, true);
      const before = reads(backend, execs);
      for (let i = 0; i < 15; i++) { age(client); client.poll(host.cx); client.housekeeping(host.cx); }
      assert.equal(await host.settle(), true);
      assert.deepEqual(reads(backend, execs), before);
    } finally { host.shutdown(); }
  }
});

test("idle Changes reads once per 20 s with one diff reread", async () => {
  const { client, host, backend } = await started();
  const entry = { path: "a.txt", key: "unstaged:a.txt", code: "M" };
  try {
    backend.changeGroups = { unstaged: [entry] };
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    const reads0 = backend.changesCalls, diffs0 = backend.diffCalls;
    client.poll(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.changesCalls, reads0, "the interval has not passed");
    age(client);
    client.poll(host.cx);
    client.poll(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.changesCalls, reads0 + 1);
    assert.equal(backend.diffCalls, diffs0 + 1);
  } finally { host.shutdown(); }
});

test("entering Changes reads at once and restarts the interval; re-selecting reads nothing", async () => {
  const { client, host, backend, delays } = await started();
  try {
    const before = backend.changesCalls;
    client.lastPoll = 0;
    client.setView("changes", host.cx);
    await sleep(40);
    assert.equal(backend.changesCalls, before + 1);
    assert.ok(!delays.includes(140));
    assert.ok(Date.now() - client.lastPoll < 1000);
    assert.equal(await host.settle(), true);
    const now = [backend.changesCalls, backend.snapshotCalls];
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual([backend.changesCalls, backend.snapshotCalls], now);
  } finally { host.shutdown(); }
});

test("entering Changes during a read queues exactly one more", async () => {
  const { client, host, backend } = await started();
  try {
    backend.changesGate = async () => { await sleep(100); };
    client.refreshChanges(host.cx, { refresh: true, quiet: true });
    client.setView("changes", host.cx);
    client.enterTab(host.cx);
    const before = backend.changesCalls;
    assert.equal(await host.settle(), true);
    assert.equal(backend.changesCalls - before, 1);
  } finally { host.shutdown(); }
});

test("entering History checks the refs once", async () => {
  const { client, host, backend } = await started();
  try {
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    const before = backend.snapshotCalls;
    client.setView("history", host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.snapshotCalls, before + 1);
  } finally { host.shutdown(); }
});

test("an unhealthy watch polls the showing tab every 20 s", async () => {
  const { client, host, backend, emit } = await started();
  try {
    emit([]);
    assert.equal(await host.settle(), true);
    assert.equal(client.watch.healthy, false);
    const before = backend.snapshotCalls;
    client.poll(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.snapshotCalls, before, "not yet due");
    age(client);
    client.poll(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.snapshotCalls, before + 1);
  } finally { host.shutdown(); }
});

test("a failed watch restarts from any tab and reads the showing tab", async () => {
  for (const view of ["history", "changes", "stashes"]) {
    const { client, host, backend, execs, emit } = await started();
    try {
      client.setView(view, host.cx);
      assert.equal(await host.settle(), true);
      emit([]);
      assert.equal(await host.settle(), true);
      assert.equal(client.watch.healthy, false);
      const before = view === "history" ? backend.snapshotCalls : view === "changes" ? backend.changesCalls : execs.count;
      client.housekeeping(host.cx);
      assert.equal(await host.settle(), true);
      assert.equal(client.watch.healthy, true);
      assert.equal(view === "history" ? backend.snapshotCalls : view === "changes" ? backend.changesCalls : execs.count, before, "the restart itself reads nothing");
      age(client);
      client.poll(host.cx);
      assert.equal(await host.settle(), true);
      const after = view === "history" ? backend.snapshotCalls : view === "changes" ? backend.changesCalls : execs.count;
      assert.ok(after > before, view);
    } finally { host.shutdown(); }
  }
});

test("a hidden window runs no Git, and showing it reads once", async () => {
  const { client, host, backend, bench, execs, emit } = await started();
  try {
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.watchVisibility(host.cx);
    bench.visible = false;
    client.watchVisibility(host.cx);
    const before = reads(backend, execs);
    emit([`${bench.repo}/src/file.txt`]);
    assert.equal(await host.settle(), true);
    emit([`${bench.repo}/.git/refs/heads/x`]);
    assert.equal(await host.settle(), true);
    age(client);
    client.poll(host.cx);
    client.housekeeping(host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(reads(backend, execs), before);
    bench.visible = true;
    client.watchVisibility(host.cx);
    client.watchVisibility(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.changesCalls, before[1] + 1);
    assert.equal(backend.snapshotCalls, before[0] + 1, "the marked refs read once");
  } finally { host.shutdown(); }
});

test("stuck-read recovery works from every tab, hidden or not", async () => {
  for (const view of ["history", "changes", "stashes"]) {
    const { client, host, bench } = await started();
    try {
      client.setView(view, host.cx);
      assert.equal(await host.settle(), true);
      bench.visible = false;
      client.changesBusy = true; client.changesStart = Date.now() - 181000;
      client.housekeeping(host.cx);
      assert.equal(client.changesBusy, false, view);
    } finally { host.shutdown(); }
  }
});

test("refs events refresh History and Changes in every tab", async () => {
  const { client, host, backend, bench, emit } = await started();
  try {
    client.setView("stashes", host.cx);
    assert.equal(await host.settle(), true);
    const before = [backend.snapshotCalls, backend.changesCalls];
    emit([`${bench.repo}/.git/refs/heads/x`]);
    assert.equal(await host.settle(), true);
    assert.deepEqual([backend.snapshotCalls, backend.changesCalls], [before[0] + 1, before[1] + 1]);
  } finally { host.shutdown(); }
});

test("holding Down over 20 rows loads only the last commit's details", async () => {
  const { client, host, backend } = await started();
  try {
    client.selectCommit(client.history.commits[0].hash, host.cx);
    assert.equal(await host.settle(), true);
    const before = (backend.detailsCalls ?? []).length;
    for (let i = 1; i <= 20; i++) {
      client.selectCommit(client.history.commits[i].hash, host.cx, { immediate: false });
      await sleep(10);
    }
    assert.equal(await host.settle(), true);
    const calls = backend.detailsCalls.slice(before);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sha, client.history.commits[20].hash);
  } finally { host.shutdown(); }
});

test("immediate selection loads at once and voids a pending wait; a reset voids it too", async () => {
  const { client, host, backend } = await started();
  try {
    const n = () => (backend.detailsCalls ?? []).length;
    const before = n();
    client.selectCommit(client.history.commits[3].hash, host.cx, { immediate: false });
    client.selectCommit(client.history.commits[4].hash, host.cx);
    await sleep(40);
    assert.equal(n(), before + 1);
    assert.equal(await host.settle(), true);
    assert.equal(n(), before + 1);
    client.selectCommit(client.history.commits[5].hash, host.cx, { immediate: false });
    client.resetLoads();
    await sleep(250);
    assert.equal(n(), before + 1);
  } finally { host.shutdown(); }
});

test("a storm with a diff open stays under 4 processes a second", async () => {
  const { client, host, backend } = await started();
  const entry = { path: "a.txt", key: "unstaged:a.txt", code: "M" };
  try {
    backend.changeGroups = { unstaged: [entry] };
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    backend.changesGate = async () => { await sleep(100); };
    const procs = () => backend.changesCalls + 2 * backend.diffCalls;
    const t0 = Date.now();
    let mark = null;
    while (Date.now() - t0 < 5000) {
      client.queueChanges(host.cx, true);
      if (!mark && Date.now() - t0 > 1000) mark = { at: Date.now(), n: procs() };
      await sleep(20);
    }
    const rate = (procs() - mark.n) / ((Date.now() - mark.at) / 1000);
    assert.ok(rate < 4, `processes a second: ${rate}`);
    assert.equal(await host.settle({ timeout: 10000 }), true);
  } finally { host.shutdown(); }
});

test("a watch that keeps failing costs at most one read per 20 s", async () => {
  const realNow = Date.now;
  let skew = 0;
  const { client, host, backend, bench, emit } = await started();
  try {
    bench.watchFails = true;
    emit([]);
    await sleep(50);
    Date.now = () => realNow() + skew;
    client.lastPoll = Date.now();
    const before = backend.snapshotCalls;
    for (let sec = 1; sec <= 180; sec++) {
      skew += 1000;
      if (sec % 10 === 0) client.housekeeping(host.cx);
      client.poll(host.cx);
      await sleep(2);
    }
    await sleep(100);
    const n = backend.snapshotCalls - before;
    assert.ok(n >= 1 && n <= 9, `reads: ${n}`);
  } finally { Date.now = realNow; host.shutdown(); }
});

test("a user refresh during an in-flight read in a storm reruns at once", async () => {
  const { client, host, backend } = await started();
  try {
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    const starts = [], hstarts = [];
    backend.changesGate = async () => { starts.push(Date.now()); await sleep(300); };
    backend.snapshotGate = async () => { hstarts.push(Date.now()); await sleep(300); };
    client.queueChanges(host.cx, true); client.queueHistory(host.cx);
    await sleep(200);
    client.queueChanges(host.cx, true); client.queueHistory(host.cx);
    assert.equal(client.changesBusy, true);
    client.refreshAll(host.cx);
    for (let i = 0; i < 60 && (starts.length < 2 || hstarts.length < 2); i++) await sleep(50);
    assert.ok(starts.length >= 2 && hstarts.length >= 2);
    // The first read ends 300 ms after its start; the rerun follows at once.
    assert.ok(starts[1] - starts[0] < 450, `changes gap ${starts[1] - starts[0]}`);
    assert.ok(hstarts[1] - hstarts[0] < 450, `history gap ${hstarts[1] - hstarts[0]}`);
  } finally { host.shutdown(); }
});
