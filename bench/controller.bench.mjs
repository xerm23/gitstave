// The real controller, views and Git layer on the stub host: what each thing a
// person does costs, in wall time, Git processes and requested redraws. Every
// notify redraws the whole Herdr window.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, now, resetSpawned, sleep, spawned, stats, until } from "./measure.mjs";
import { dirtyFixture, discard, fileText, git, historyFixture, scratchCopy } from "./fixtures.mjs";
import { clearStorage, Host, makeBench } from "../test/stubs/ui/host.mjs";

// The app's own housekeeping timer would land inside unrelated scenarios; they call
// poll() (Changes) or enterTab() (History) themselves. The 1 s tick stays: it is what pumps and follows spaces.
class BenchHost extends Host {
  every(ms, fn) { if (ms < 10_000) super.every(ms, fn); }
}

const slash = (p) => p.replace(/\\/g, "/");

export async function run({ quick }) {
  const Gitstave = (await import("../mods/gitstave/ui/app.js")).default;
  const results = [];
  const reps = quick ? 2 : 5;

  function open(dir, { view = "history", cold = true } = {}) {
    if (cold) { delete globalThis.__herdrGitstaveCacheV2; clearStorage(); }
    const path = slash(dir);
    const bench = makeBench(path, { exec, props: { view }, space: { id: path, folder: path },
      focus: { space: path, terminal: path, cwd: path } });
    const host = new BenchHost(bench);
    const client = new Gitstave();
    client.init({ folder: path }, host.cx);
    client.width = 1200; client.height = 800;
    return { client, host, bench, dir };
  }
  // Nothing running and nothing queued, for longer than any debounce.
  async function quiet(s, span = 350) {
    const c = s.client;
    const busy = () => spawned.active > 0 || c.historyTimer || c.changesTimer || c.worktreesTimer
      || c.historyBusy || c.changesBusy || c.changes.diffLoading || c.writing;
    for (let since = now(); now() - since < span;) { if (busy()) since = now(); await sleep(5); }
    if (s.bench.errors.length) throw new Error(`the controller failed: ${s.bench.errors[0].where}: ${s.bench.errors[0].message}`);
  }
  // Runs `act`, waits for `done`, then for the app to go quiet. Time is to
  // `done`; processes and redraws are for everything the action caused.
  async function scenario(name, s, act, done, opts = {}) {
    const times = [], settled = [];
    let procs = 0, rounds = 0, notifies = 0;
    for (let i = 0; i < (opts.reps ?? reps); i++) {
      if (opts.before) { await opts.before(i); await quiet(s); }
      resetSpawned();
      const n0 = s.bench.notifies, t = now();
      await act(i);
      await until(() => done(i), name);
      times.push(now() - t);
      await quiet(s);
      settled.push(Math.max(0, spawned.last - t));
      procs = spawned.count; rounds = spawned.rounds; notifies = s.bench.notifies - n0;
    }
    results.push({ name, ...stats(times), settled: stats(settled).median, procs, rounds, notifies, log: [...spawned.log] });
    process.stderr.write(".");
  }
  // A poll has no visible end: it is over when the reads it queued have run.
  async function poll(name, s, enter = false) {
    let seen = false;
    await scenario(name, s, () => { seen = false; if (enter) s.client.enterTab(s.host.cx); else { s.client.lastPoll = 0; s.client.poll(s.host.cx); } }, () => {
      seen ||= spawned.count > 0;
      const c = s.client;
      return seen && !c.historyTimer && !c.changesTimer && !c.historyBusy && !c.changesBusy && !c.changes.diffLoading && spawned.active === 0;
    });
  }
  const watchOf = (s) => s.bench.watches.filter((w) => slash(w.dir).toLowerCase() === slash(s.dir).toLowerCase()).at(-1);
  const event = (s, ...rel) => watchOf(s).emit(rel.map((r) => `${slash(s.dir)}/${r}`));
  const close = async (s) => { await quiet(s); await s.client.close(s.host.cx); s.host.shutdown(); };
  const opened = async (s) => {
    await until(() => s.client.validated && s.client.changes.loaded && s.client.history.loaded && s.client.worktrees.length, "open");
    await quiet(s);
  };

  for (const size of quick ? ["small", "medium"] : ["small", "medium", "large"]) {
    const dir = historyFixture(size);
    for (const cold of [true, false]) {
      const firsts = [], valid = [], settled = [];
      let procs, notifies;
      for (let i = 0; i < reps; i++) {
        resetSpawned();
        const t = now();
        const s = open(dir, { cold });
        await until(() => s.client.history.loaded && s.client.history.commits.length, "first rows");
        firsts.push(now() - t);
        await until(() => s.client.validated, "validation");
        valid.push(now() - t);
        await opened(s);
        settled.push(spawned.last - t);
        procs = spawned.count; notifies = s.bench.notifies;
        await close(s);
      }
      results.push({ name: `${size}/open ${cold ? "cold" : "warm"}: first rows`, ...stats(firsts), settled: stats(settled).median, procs, notifies, log: [...spawned.log] });
      results.push({ name: `${size}/open ${cold ? "cold" : "warm"}: writes allowed`, ...stats(valid) });
      process.stderr.write(".");
    }
    const s = open(dir);
    const c = s.client, cx = s.host.cx;
    await opened(s);
    await poll(`${size}/enter the History tab (idle)`, s, true);
    await scenario(`${size}/select a commit: details`, s,
      (i) => c.selectCommit(c.history.commits[i + 1].hash, cx, { immediate: true }),
      () => c.history.details?.sha === c.history.selected && !c.history.detailsLoading);
    await until(() => c.history.details?.files.length, "files");
    await scenario(`${size}/open a commit's file: diff`, s,
      () => c.openCommitDiff(cx, c.history.details.files[0]),
      () => c.history.diff && !c.history.diff.loading, { before: () => c.closeCommitDiff() });
    c.closeCommitDiff();
    await scenario(`${size}/hold Down through 20 commits`, s, async () => {
      for (let k = 0; k < 20; k++) { c.moveHistory(1, cx); await sleep(33); }
    }, () => c.history.details?.sha === c.history.selected, { reps: 1 });
    if (size !== "small") {
      await scenario(`${size}/load the next page`, s, () => c.askMore(cx), () => !c.moreBusy && !c.loadingMore && spawned.active === 0 && spawned.count > 0);
    }
    const loaded = c.history.commits.length;
    await scenario(`${size}/commit in another terminal`, s, () => {
      git(dir, ["update-ref", "refs/heads/bench-moved", loaded % 2 ? "main" : "main~1"]);
      event(s, ".git/index", ".git/HEAD", ".git/refs/heads/main", ".git/logs/HEAD");
    }, () => spawned.count > 0 && spawned.active === 0 && !c.historyTimer && !c.historyBusy && !c.changesBusy, { reps: 1 });
    results.push({ name: `${size}/  ... commits listed before: ${loaded}, after: ${c.history.commits.length}`, note: true });
    git(dir, ["update-ref", "-d", "refs/heads/bench-moved"]);
    await close(s);
  }

  // Changes view: refreshes, writes and the watch, on a copy that may be written.
  for (const count of quick ? [30] : [30, 600, 3000]) {
    const dir = scratchCopy(dirtyFixture(count), `dirty-${count}`);
    try {
      const s = open(dir, { view: "changes" });
      const c = s.client, cx = s.host.cx, tag = `dirty-${count}`;
      await opened(s);
      const big = c.changes.entries.find((e) => e.path === "big-diff.js");
      c.openChangeDiff(cx, big);
      await until(() => c.changes.diff?.rows?.length > 1000, "diff");
      await quiet(s);
      await poll(`${tag}/idle 20 s poll, Changes with a diff open`, s);
      // Nothing changed on disk: does a poll keep what the person was looking
      // at, and write no changes cache for the unchanged refresh?
      const rows = c.changes.diff.rows;
      c.diffSelect = { start: 5, end: 8 };
      const ls = globalThis.localStorage;
      const realSetItem = ls.setItem;
      let blobWrites = 0;
      ls.setItem = (key, value) => {
        if (key.includes(".changes.") && !key.includes(".changes-sel.")) blobWrites++;
        return realSetItem.call(ls, key, value);
      };
      c.lastPoll = 0; c.poll(cx); await sleep(300); await quiet(s);
      ls.setItem = realSetItem;
      results.push({ name: `${tag}/  ... an idle poll kept the diff rows: ${c.changes.diff.rows === rows}; kept the line selection: ${Boolean(c.diffSelect)}; changes-blob writes: ${blobWrites}`, note: true });
      let rev = 0;
      await scenario(`${tag}/save the open file: new diff`, s, () => {
        appendFileSync(join(dir, "big-diff.js"), `// edit ${++rev}\n`);
        event(s, "big-diff.js");
      }, () => c.changes.diff?.rows?.at(-1)?.text === `// edit ${rev}`);
      const unstaged = () => c.changes.groups.unstaged.filter((e) => !e.untracked);
      await scenario(`${tag}/click another file: diff`, s,
        (i) => c.openChangeDiff(cx, unstaged()[i + 1]),
        (i) => c.changes.diffKey === unstaged()[i + 1].key && !c.changes.diffLoading);
      await scenario(`${tag}/stage one file`, s, () => c.performWrite(cx, "stage", [unstaged()[0]]), () => !c.writing);
      await scenario(`${tag}/unstage one file`, s, () => c.performWrite(cx, "unstage", [c.changes.groups.staged[0]]), () => !c.writing);
      // A build writing to the tree, ignored or not, for five seconds.
      resetSpawned();
      const n0 = s.bench.notifies, t = now();
      let ticks = 0;
      while (now() - t < 5000) { event(s, `build/out-${ticks++}.o`); await sleep(25); }
      const seconds = (now() - t) / 1000;
      results.push({ name: `${tag}/5 s of a build writing files`, procs: spawned.count, notifies: s.bench.notifies - n0,
        extra: `${(spawned.count / seconds).toFixed(1)} git processes/s` });
      await quiet(s);
      await scenario(`${tag}/commit`, s, () => c.performWrite(cx, "commit", [], "bench commit"), () => !c.writing,
        { reps: 2, before: async () => {
          const file = `commit-${++rev}.js`;
          writeFileSync(join(dir, file), fileText(rev)); git(dir, ["add", file]);
          event(s, ".git/index");
          await sleep(200);
        } });
      await close(s);
    } finally { discard(dir); }
  }

  // Switching spaces between two repositories already seen.
  {
    const a = historyFixture("small"), b = historyFixture("medium");
    const s = open(a);
    const c = s.client, cx = s.host.cx;
    await opened(s);
    const visits = [];
    await scenario("switch space: rows painted and validated", s, (i) => {
      const path = slash(i % 2 ? a : b);
      s.bench.space = { id: path, folder: path };
      s.bench.focus = { space: path, terminal: path, cwd: path };
      c.syncSpace(cx);
      visits.push(path);
    }, () => c.validated && !c.resolving && c.history.commits.length > 0, { reps: 6 });
    await close(s);
  }
  process.stderr.write("\n");
  return results;
}
