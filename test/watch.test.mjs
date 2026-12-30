// Watch dispatch against the path spellings Windows actually delivers: the
// folder watcher hands out verbatim names (\\?\C:\..., \\?\UNC\server\...),
// slash-normalized to //?/C:/... and //?/UNC/server/..., while the watched
// root may sit in either spelling. Every event must still fold onto its root
// so refs and stash updates land; unrelated roots stay silent, and POSIX and
// plain paths keep their exact bytes. The recorded real Windows sequences -
// a sibling's add, commit, switch and rebase; a worktree's add, lock, unlock,
// move, remove and prune; the main's own add; a linked checkout's own add
// and commit - are dispatched whole and one path per batch, and must wake
// exactly what the operation changed. One live check runs real Git under a
// real recursive fs.watch (Windows and macOS, the platforms that report
// file names) and counts what a sibling's `git add` wakes: nothing.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { WatchManager } from "../mods/gitstave/watch.js";
import { cleanup, initRepo, normalized, sh, temp, write } from "./helpers.js";

after(cleanup);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CX = {};

// One dispatch through a fresh manager, returning the fired handler counts.
function probe(dir, paths) {
  const fired = { changes: 0, refs: 0, meta: 0, stash: 0 };
  const manager = new WatchManager();
  manager.handlers = {
    changes: () => { fired.changes++; },
    refs: () => { fired.refs++; },
    meta: () => { fired.meta++; },
    stash: () => { fired.stash++; },
  };
  manager.dispatch(CX, dir, paths, manager.token);
  return fired;
}

const none = { changes: 0, refs: 0, meta: 0, stash: 0 };

test("dispatch folds verbatim Windows names onto the watched root, and only that root", () => {
  // A drive-letter git dir in the plain spelling; the events arrive verbatim,
  // one in the slash form and one still in backslashes: a branch move and a
  // stash push must reach the refs and stash handlers.
  const drive = probe({ path: "C:/Users/t/repo/.git", scope: "git" }, [
    "//?/C:/Users/t/repo/.git/refs/heads/main",
    "\\\\?\\C:\\Users\\t\\repo\\.git\\logs\\refs\\stash",
  ]);
  assert.deepEqual(drive, { changes: 0, refs: 1, meta: 0, stash: 1 });

  // The same root spelled verbatim (backslashes) with plain events: the
  // folding has to hold in both directions.
  const drivePlain = probe({ path: "\\\\?\\C:\\Users\\t\\repo\\.git", scope: "git" }, [
    "C:/Users/t/repo/.git/index",
    "//?/C:/Users/t/repo/.git/refs/heads/feature",
  ]);
  assert.deepEqual(drivePlain, { changes: 1, refs: 1, meta: 0, stash: 0 });

  // A UNC root: the verbatim //?/UNC/server/share spelling must fold onto
  // the //server/share root, for both the stash ref and its reflog.
  const unc = probe({ path: "//server/share/repo/.git", scope: "git" }, [
    "//?/UNC/server/share/repo/.git/refs/heads/main",
    "//?/UNC/server/share/repo/.git/refs/stash",
    "//?/UNC/server/share/repo/.git/logs/refs/stash",
  ]);
  assert.deepEqual(unc, { changes: 0, refs: 1, meta: 0, stash: 1 });

  // Root overflow reports the watched root itself; verbatim on either side,
  // everything fires - pre-fix this is the form that went wholly silent.
  const overflow = probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["//?/C:/Users/t/repo/.git"]);
  assert.deepEqual(overflow, { changes: 1, refs: 1, meta: 1, stash: 1 });

  // Events under another root - or another server - are not this root's, in
  // either spelling: nothing fires.
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["//?/C:/Users/other/repo/.git/refs/heads/main"]), none);
  assert.deepEqual(probe({ path: "//server/share/repo/.git", scope: "git" },
    ["//?/UNC/server/share/other/repo/.git/refs/heads/main",
     "//?/C:/Users/t/repo/.git/refs/heads/main"]), none);

  // POSIX and plain paths are untouched: refs, stash and working-tree events
  // keep landing exactly as before.
  const posix = probe({ path: "/home/u/repo/.git", scope: "git" }, [
    "/home/u/repo/.git/refs/heads/main",
    "/home/u/repo/.git/logs/refs/stash",
  ]);
  assert.deepEqual(posix, { changes: 0, refs: 1, meta: 0, stash: 1 });
  const worktree = probe({ path: "/home/u/repo", scope: "worktree" },
    ["/home/u/repo/a.txt"]);
  assert.deepEqual(worktree, { changes: 1, refs: 0, meta: 0, stash: 0 });

  // A bare ref folder is a directory report, not a ref change: Windows
  // persists directory mtimes lazily, and one surfaced in a sibling's first
  // `git add` long after the branch was created. A real ref change reports
  // the file itself, lock included, so the folder names wake nothing.
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["C:/Users/t/repo/.git/refs"]), none);
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["C:/Users/t/repo/.git/refs/heads"]), none);
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["C:/Users/t/repo/.git/refs/heads/feature"]), { changes: 0, refs: 1, meta: 0, stash: 0 });
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["C:/Users/t/repo/.git/refs/heads/feature.lock"]), { changes: 0, refs: 1, meta: 0, stash: 0 });
});

test("HEAD.lock wakes refs and meta like HEAD, index.lock wakes changes, reftable files wake refs, meta and stash", () => {
  const git = { path: "C:/Users/t/repo/.git", scope: "git" };
  const at = (rel) => probe(git, [`C:/Users/t/repo/.git/${rel}`]);
  const refsMeta = { changes: 0, refs: 1, meta: 1, stash: 0 };
  assert.deepEqual(at("HEAD"), refsMeta);
  assert.deepEqual(at("HEAD.lock"), refsMeta);
  assert.deepEqual(at("packed-refs.lock"), refsMeta);
  assert.deepEqual(at("index.lock"), { changes: 1, refs: 0, meta: 0, stash: 0 });
  // refs/stash and its reflog live in the reftable, so a stash push or drop
  // from a terminal reports only reftable files.
  const refsMetaStash = { changes: 0, refs: 1, meta: 1, stash: 1 };
  assert.deepEqual(at("reftable/tables.list"), refsMetaStash);
  assert.deepEqual(at("reftable/tables.list.lock"), refsMetaStash);
  assert.deepEqual(at("reftable/0x000000000001-0x000000000002-1a2b3c4d.ref"), refsMetaStash);
  // The bare folder is a directory report.
  assert.deepEqual(at("reftable"), none);
  assert.deepEqual(at("worktrees/wt2/reftable/tables.list"), refsMeta);
  assert.deepEqual(at("worktrees/wt2/reftable"), none);
  // Through a worktree watch too.
  assert.deepEqual(probe({ path: "C:/Users/t/repo", scope: "worktree" },
    ["C:/Users/t/repo/.git/reftable/tables.list"]), { changes: 0, refs: 1, meta: 1, stash: 1 });
});

test("worktrees/ events: a sibling's index, logs and operation files wake nothing; its HEAD wakes refs and meta", () => {
  const refsMeta = { changes: 0, refs: 1, meta: 1, stash: 0 };
  // The main checkout's worktree watch: events below its own .git/worktrees
  // arrive after the `.git/` strip, from a linked checkout's sibling.
  const mainRoot = probe({ path: "C:/Users/t/repo", scope: "worktree" }, [
    "C:/Users/t/repo/.git/worktrees/wt2/index",
    "C:/Users/t/repo/.git/worktrees/wt2/logs/HEAD",
    "C:/Users/t/repo/.git/worktrees/wt2/ORIG_HEAD",
    "C:/Users/t/repo/.git/worktrees/wt2/MERGE_HEAD",
    "C:/Users/t/repo/.git/worktrees/wt2/rebase-merge/onto",
  ]);
  assert.deepEqual(mainRoot, none);

  // The same events through a linked checkout's shared-common-directory watch
  // (the main .git, watched as `shared`) - the spelling a sibling worktree's
  // writes arrive in from any checkout of the repository.
  const shared = probe({ path: "C:/Users/t/repo/.git", scope: "shared" }, [
    "C:/Users/t/repo/.git/worktrees/wt2/index",
    "C:/Users/t/repo/.git/worktrees/wt2/logs/refs/stash",
    "C:/Users/t/repo/.git/worktrees/wt2/sequencer/todo",
  ]);
  assert.deepEqual(shared, none);

  // A branch switch in the sibling worktree moves its HEAD: refs and meta.
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "shared" },
    ["C:/Users/t/repo/.git/worktrees/wt2/HEAD"]), refsMeta);
  // Git replaces HEAD through HEAD.lock; a watcher may report the lock name.
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "shared" },
    ["C:/Users/t/repo/.git/worktrees/wt2/HEAD.lock"]), refsMeta);
  // From the main checkout's own worktree watch, after the `.git/` strip.
  assert.deepEqual(probe({ path: "C:/Users/t/repo", scope: "worktree" },
    ["C:/Users/t/repo/.git/worktrees/wt2/HEAD"]), refsMeta);

  // The entry's identity files. The bare entry name is a directory report -
  // a sibling's index or operation write moves the same directory mtime, and
  // Windows flushes directory mtimes late - so it wakes nothing; an entry
  // appearing or going reports these files, and the `worktrees` folder above.
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "shared" },
    ["C:/Users/t/repo/.git/worktrees/wt2/gitdir"]), refsMeta);
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "shared" },
    ["C:/Users/t/repo/.git/worktrees/wt2/locked"]), refsMeta);
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "shared" },
    ["C:/Users/t/repo/.git/worktrees/wt2"]), none);

  // A platform that names only the `worktrees` folder refreshes both.
  assert.deepEqual(probe({ path: "C:/Users/t/repo/.git", scope: "shared" },
    ["C:/Users/t/repo/.git/worktrees"]), refsMeta);

  // A linked worktree's own folder is watched separately as `git`: its own
  // index is its checkout's index, and its own HEAD is a plain HEAD.
  const own = probe({ path: "C:/Users/t/repo/.git/worktrees/wt1", scope: "git" }, [
    "C:/Users/t/repo/.git/worktrees/wt1/index",
    "C:/Users/t/repo/.git/worktrees/wt1/HEAD",
  ]);
  assert.deepEqual(own, { changes: 1, refs: 1, meta: 1, stash: 0 });
});

// Real recorded Windows sequences (recursive fs.watch on the common
// directory, git 2.42): every path the watcher delivered, deduplicated and
// abridged only where the object database repeats itself. The host coalesces
// batches at will, so each sequence is dispatched whole and one path per
// batch: no split may wake more than the whole, the whole no more than the
// union of its parts, and a sibling's own writes wake nothing either way.
test("recorded sequences: what each real operation wakes, whole and split", () => {
  const SHARED = { path: "C:/Users/t/repo/.git", scope: "shared" };
  const GITDIR = { path: "C:/Users/t/repo/.git/worktrees/wt", scope: "git" };
  const refsMeta = { changes: 0, refs: 1, meta: 1, stash: 0 };
  const kinds = (fired) => Object.keys(fired).filter((k) => fired[k]).sort();
  const recordings = [
    // The first add in the entry also carried two late directory-mtime
    // flushes from the worktree's creation - the bare entry name and a bare
    // refs/heads - which must not turn the sibling's staging into a read.
    { name: "a sibling's git add", dir: SHARED, fires: none, paths: [
      "worktrees/wt", "worktrees/wt/index.lock", "refs/heads",
      "objects/56/a6051ca2b02b04ef92d5150c9ef600403cb1de", "worktrees/wt/index",
    ] },
    // Its commit moves the branch (the ref file, and the lock a replace
    // writes first) and replaces the entry's HEAD: refs and meta. The final
    // HEAD name never arrived - only HEAD.lock did - so the lock must wake.
    { name: "a sibling's git commit", dir: SHARED, fires: refsMeta, paths: [
      "worktrees/wt/index.lock", "worktrees/wt", "worktrees/wt/index",
      "worktrees/wt/COMMIT_EDITMSG", "objects", "worktrees/wt/HEAD.lock",
      "refs/heads/wt.lock", "worktrees/wt/logs/HEAD", "logs/refs/heads/wt",
      "refs/heads", "refs/heads/wt", "logs/refs/heads", "logs",
      "objects/maintenance.lock",
    ] },
    { name: "a sibling's git switch -c other", dir: SHARED, fires: refsMeta, paths: [
      "refs/heads/other.lock", "logs/refs/heads/other", "refs/heads",
      "refs/heads/other", "worktrees/wt/HEAD.lock", "worktrees/wt/logs/HEAD",
      "worktrees/wt/HEAD", "worktrees/wt", "logs/refs/heads",
    ] },
    // A rebase writes a burst the watcher cannot carry whole: the root report
    // means refresh everything, by the host's contract.
    { name: "a sibling's git rebase (burst overflowed the watcher)",
      dir: SHARED, fires: { changes: 1, refs: 1, meta: 1, stash: 1 },
      paths: ["", "worktrees/wt/index.lock"] },
    // The entry appears with its identity files (git 2.42 also writes
    // `locked` with the reason) and the `worktrees` folder above them; the
    // bare entry name arriving in the same batch wakes nothing on its own.
    { name: "git worktree add (an entry appearing)", dir: SHARED, fires: refsMeta, paths: [
      "refs/heads/topic.lock", "logs/refs/heads/topic", "refs/heads",
      "refs/heads/topic", "worktrees/wt2", "worktrees/wt2/locked",
      "worktrees/wt2/gitdir", "worktrees/wt2/HEAD", "worktrees/wt2/commondir",
      "worktrees", "worktrees/wt2/logs", "worktrees/wt2/logs/HEAD",
      "worktrees/wt2/HEAD.lock", "worktrees/wt2/index.lock",
      "worktrees/wt2/index", "worktrees/wt2/ORIG_HEAD.lock",
      "worktrees/wt2/ORIG_HEAD", "logs/refs/heads",
    ] },
    { name: "git worktree lock", dir: SHARED, fires: refsMeta,
      paths: ["worktrees/wt2/locked", "worktrees/wt2"] },
    { name: "git worktree unlock", dir: SHARED, fires: refsMeta,
      paths: ["worktrees/wt2/locked"] },
    { name: "git worktree move (its gitdir rewritten)", dir: SHARED, fires: refsMeta,
      paths: ["worktrees/wt2", "worktrees/wt2/gitdir"] },
    { name: "git worktree remove (an entry going)", dir: SHARED, fires: refsMeta, paths: [
      "worktrees/wt2/index.lock", "worktrees/wt2/index", "worktrees/wt2",
      "worktrees/wt2/commondir", "worktrees/wt2/gitdir", "worktrees/wt2/HEAD",
      "worktrees/wt2/logs/HEAD", "worktrees/wt2/logs", "worktrees/wt2/ORIG_HEAD",
      "worktrees",
    ] },
    { name: "git worktree prune (a stale entry going)", dir: SHARED, fires: refsMeta, paths: [
      "objects", "worktrees/wt/COMMIT_EDITMSG", "worktrees/wt/commondir",
      "worktrees/wt/gitdir", "worktrees/wt/HEAD", "worktrees/wt/index",
      "worktrees/wt/logs/HEAD", "worktrees/wt/logs", "worktrees/wt/ORIG_HEAD",
      "worktrees/wt", "worktrees",
    ] },
    // The main checkout's own add through a linked checkout's shared watch.
    { name: "the main's git add, on the shared watch", dir: SHARED,
      fires: { changes: 1, refs: 0, meta: 0, stash: 0 },
      paths: ["index.lock", "index", "objects/56/a6051ca2b02b04ef92d5150c9ef600403cb1de"] },
    // The same sibling operations through its own checkout's watch of its
    // administrative folder: its index is its own index, its HEAD a plain
    // HEAD (the AUTO_MERGE a finished rebase leaves behind wakes nothing).
    { name: "a linked checkout's own git add", dir: GITDIR,
      fires: { changes: 1, refs: 0, meta: 0, stash: 0 }, paths: ["index.lock", "index"] },
    { name: "a linked checkout's own git commit", dir: GITDIR,
      fires: { changes: 1, refs: 1, meta: 1, stash: 0 },
      paths: ["index.lock", "index", "COMMIT_EDITMSG", "HEAD.lock", "logs/HEAD", "AUTO_MERGE"] },
  ];
  for (const r of recordings) {
    const paths = r.paths.map((rel) => (rel === "" ? r.dir.path : `${r.dir.path}/${rel}`));
    assert.deepEqual(probe(r.dir, paths), r.fires, `${r.name}: the whole batch`);
    const split = new Set();
    for (const p of paths) {
      const fired = probe(r.dir, [p]);
      for (const kind of kinds(fired)) {
        assert.ok(r.fires[kind], `${r.name}: ${p} wakes ${kind} alone`);
        split.add(kind);
      }
    }
    assert.deepEqual([...split].sort(), kinds(r.fires), `${r.name}: the union of the splits`);
  }
});

// One real end-to-end count: real Git, a real recursive fs.watch, real event
// names - Windows and macOS report them; the test is skipped elsewhere. A
// first sibling `git add` warms the watch and absorbs the late NTFS
// directory-mtime flushes of the worktree's creation; each add must wake
// nothing, whichever batch the host hands its events over in.
test("a real sibling git add under a real fs.watch wakes nothing",
  { skip: process.platform !== "win32" && process.platform !== "darwin" }, async () => {
    const dir = initRepo(temp("gitstave-watch-"));
    write(dir, "a.txt", "one\n");
    sh(dir, ["add", "-A"]);
    sh(dir, ["commit", "-qm", "first"]);
    const base = temp("gitstave-watch-sib-");
    sh(dir, ["worktree", "add", "-q", join(base, "wt")]);
    const sibling = join(base, "wt");
    await sleep(600);
    const gitDir = join(dir, ".git");
    const paths = [];
    let warm = [];
    const watcher = fsWatch(gitDir, { recursive: true }, (event, name) => {
      paths.push(name == null ? gitDir : join(gitDir, String(name)));
    });
    try {
      write(sibling, "warm.txt", "one\n");
      sh(sibling, ["add", "-A"]);
      await sleep(600); // the warm add carries the late directory-mtime flushes
      warm = [...paths];
      paths.length = 0;
      write(sibling, "b.txt", "one\n");
      sh(sibling, ["add", "-A"]);
      const sawIt = () => paths.some((p) => normalized(p).toLowerCase().includes("/worktrees/wt/"));
      for (let i = 0; i < 50 && !sawIt(); i++) await sleep(100);
      assert.ok(sawIt(), `the watch reported nothing below worktrees/wt: ${JSON.stringify(paths)}`);
      await sleep(400); // let trailing events land
    } finally {
      watcher.close();
    }
    for (const batch of [[...paths], warm]) {
      assert.deepEqual(probe({ path: gitDir, scope: "shared" }, batch), none, "the whole batch");
      for (const p of batch) assert.deepEqual(probe({ path: gitDir, scope: "shared" }, [p]), none, p);
    }
  });
