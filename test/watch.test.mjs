// Watch dispatch against the path spellings Windows actually delivers: the
// folder watcher hands out verbatim names (\\?\C:\..., \\?\UNC\server\...),
// slash-normalized to //?/C:/... and //?/UNC/server/..., while the watched
// root may sit in either spelling. Every event must still fold onto its root
// so refs and stash updates land; unrelated roots stay silent, and POSIX and
// plain paths keep their exact bytes. Pure dispatch: no watch is started.
import test from "node:test";
import assert from "node:assert/strict";
import { WatchManager } from "../watch.js";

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
  // everything fires — pre-fix this is the form that went wholly silent.
  const overflow = probe({ path: "C:/Users/t/repo/.git", scope: "git" },
    ["//?/C:/Users/t/repo/.git"]);
  assert.deepEqual(overflow, { changes: 1, refs: 1, meta: 1, stash: 1 });

  // Events under another root — or another server — are not this root's, in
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
});
