// A read the host never finishes (an interrupted script skips catch and
// finally) must not hold its busy flag for good. These tests hang one read per
// flag (history, changes, worktrees, stashes), move the clock past the limit,
// and check that recoverStuckReads frees the flag, the next refresh runs, and
// the late old result, resolved or rejected, changes nothing, not even the new
// read's busy flag. Writes and page fetches are never touched.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;

const LIMIT = 180000;
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

async function started() {
  skew = 0;
  const backend = {
    total: 50, pageSize: 50, signatureVersion: 1, snapshotCalls: 0, pageCalls: [], changesCalls: 0,
  };
  globalThis.__gcBackend = backend;
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench("D:/fixture/repo", { exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  assert.equal(await host.settle(), true);
  return { client, host, bench, backend };
}

// A gate whose first call hangs until settled by the test, and which hangs
// once more whenever `hangNext` is set; other calls pass.
function hangFirst() {
  const hangs = [];
  let calls = 0;
  const gate = () => {
    calls++;
    if (calls === 1 || gate.hangNext) {
      gate.hangNext = false;
      return new Promise((resolve, reject) => hangs.push({ resolve, reject }));
    }
    return undefined;
  };
  gate.hangs = hangs;
  return gate;
}

const settleLate = (hang, mode) => (mode === "reject" ? hang.reject(new Error("late failure")) : hang.resolve());
const later = () => sleep(40);

const FLAGS = {
  history: {
    busy: (c) => c.historyBusy,
    gate: "snapshotGate",
    start: (c, cx) => c.refreshHistory(cx, { refresh: true, quiet: true }),
    mark: (b, n) => { b.signatureVersion = n; },
    seen: (c) => Number(/r(\d+)$/.exec(c.history.snapshot.signature)[1]),
  },
  changes: {
    busy: (c) => c.changesBusy,
    gate: "changesGate",
    start: (c, cx) => c.refreshChanges(cx, { refresh: true, quiet: true }),
    mark: (b, n) => { b.changeGroups = { unstaged: Array.from({ length: n }, (_, i) => ({ path: `f${i}.txt`, key: `unstaged:f${i}.txt`, code: "M" })) }; },
    seen: (c) => c.changes.fileCount,
  },
  worktrees: {
    busy: (c) => c.worktreesBusy,
    gate: "worktreesGate",
    start: (c, cx) => c.loadWorktrees(cx),
    mark: (b, n) => { b.worktreeName = `wt${n}`; },
    seen: (c) => c.worktrees[0].name,
    label: (n) => `wt${n}`,
  },
};

for (const [name, flag] of Object.entries(FLAGS)) {
  for (const mode of ["resolve", "reject"]) {
    test(`a hung ${name} read is recovered and its late ${mode === "reject" ? "rejection" : "result"} is ignored`, async () => {
      const { client, host, backend, bench } = await started();
      try {
        const expected = (n) => (flag.label ? flag.label(n) : n);
        const gate = hangFirst();
        backend[flag.gate] = gate;
        flag.mark(backend, 1);
        flag.start(client, host.cx);
        await later();
        assert.equal(flag.busy(client), true);
        assert.equal(gate.hangs.length, 1);

        // Younger than the limit: untouched.
        skew = LIMIT - 1000;
        client.recoverStuckReads();
        assert.equal(flag.busy(client), true);

        skew = LIMIT + 1000;
        client.recoverStuckReads();
        assert.equal(flag.busy(client), false);
        if (name !== "worktrees") assert.equal(client.loading[name], false);

        // The next refresh is accepted and applied.
        flag.mark(backend, 2);
        flag.start(client, host.cx);
        await later();
        assert.equal(flag.busy(client), false);
        assert.equal(flag.seen(client), expected(2));

        // A second hung read; the old one finishing must not free it.
        gate.hangNext = true;
        flag.start(client, host.cx);
        await later();
        assert.equal(flag.busy(client), true);
        flag.mark(backend, 3);
        settleLate(gate.hangs[0], mode);
        await later();
        assert.equal(flag.busy(client), true);
        assert.equal(flag.seen(client), expected(2));
        assert.equal(client.history.error, null);
        assert.equal(client.changes.error, null);
        assert.equal(client.lastMessage ?? null, null);

        gate.hangs[1].resolve();
        await later();
        assert.equal(flag.busy(client), false);
        assert.equal(flag.seen(client), expected(3));
        assert.deepEqual(bench.errors, []);
      } finally {
        skew = 0;
        host.shutdown();
      }
    });
  }
}

const OID = "a".repeat(40);
const stashList = (n) => ["stash@{0}", OID, "100", `message ${n}`].join("\x00") + "\n";

for (const mode of ["resolve", "reject"]) {
  test(`a hung stash read is recovered and its late ${mode === "reject" ? "rejection" : "result"} is ignored`, async () => {
    const { client, host, bench } = await started();
    try {
      const hangs = [];
      let message = 1, hangNext = true;
      bench.exec = (command, args) => {
        if (!args.includes("list")) return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        if (hangNext) { hangNext = false; return new Promise((resolve, reject) => hangs.push({ resolve, reject })); }
        return Promise.resolve({ code: 0, stdout: stashList(message), stderr: "" });
      };
      client.refreshStashes(host.cx, { quiet: true });
      await later();
      assert.equal(client.stashBusy, true);

      skew = LIMIT - 1000;
      client.recoverStuckReads();
      assert.equal(client.stashBusy, true);
      skew = LIMIT + 1000;
      client.recoverStuckReads();
      assert.equal(client.stashBusy, false);
      assert.equal(client.stashes.loading, false);

      message = 2;
      client.refreshStashes(host.cx, { quiet: true });
      await later();
      assert.equal(client.stashBusy, false);
      assert.equal(client.stashes.list[0].message, "message 2");

      hangNext = true;
      client.refreshStashes(host.cx, { quiet: true });
      await later();
      assert.equal(client.stashBusy, true);
      message = 3;
      if (mode === "reject") hangs[0].reject(new Error("late failure"));
      else hangs[0].resolve({ code: 0, stdout: stashList(9), stderr: "" });
      await later();
      assert.equal(client.stashBusy, true);
      assert.equal(client.stashes.list[0].message, "message 2");
      assert.equal(client.stashes.error, null);

      hangs[1].resolve({ code: 0, stdout: stashList(3), stderr: "" });
      await later();
      assert.equal(client.stashBusy, false);
      assert.equal(client.stashes.list[0].message, "message 3");
      assert.deepEqual(bench.errors, []);
    } finally {
      skew = 0;
      host.shutdown();
    }
  });
}

test("recovery leaves writes and page fetches alone, and housekeeping runs it", async () => {
  const { client, host } = await started();
  try {
    client.pendingWrites = 1; client.writing = true;
    client.stashActionBusy = "apply";
    client.moreBusy = true; client.loadingMore = true;
    client.historyBusy = true; client.historyStart = Date.now();
    skew = LIMIT + 1000;
    client.housekeeping(host.cx);
    assert.equal(client.historyBusy, false);
    assert.equal(client.pendingWrites, 1);
    assert.equal(client.writing, true);
    assert.equal(client.stashActionBusy, "apply");
    assert.equal(client.moreBusy, true);
    assert.equal(client.loadingMore, true);
  } finally {
    skew = 0;
    client.pendingWrites = 0; client.writing = false; client.stashActionBusy = null;
    client.moreBusy = false; client.loadingMore = false;
    host.shutdown();
  }
});

test("recovery runs while the window is hidden", async () => {
  const { client, host, bench } = await started();
  try {
    bench.visible = false;
    client.changesBusy = true; client.changesStart = Date.now();
    skew = LIMIT + 1000;
    client.housekeeping(host.cx);
    assert.equal(client.changesBusy, false);
  } finally {
    skew = 0;
    host.shutdown();
  }
});
