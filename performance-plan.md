# Gitstave performance plan

Written 2026-11-30. Measured at `1681e0c`; line numbers are for `f29dc39`. The benchmarks are in `bench/` (see `bench/README.md`). No app code has changed yet. `PLAN.md` is the separate feature plan. This plan goes first.

Two things cost the most: **how many Git processes Gitstave starts**, and **diff coloring that does not fit in Herdr's render budget**. Both can be fixed without changing what Gitstave shows.

| Phase | What | Fixes | Size | Depends on |
|---|---|---|---|---|
| 0 | [Safety](#phase-0-safety) | F3, F8, B1 | S | |
| 1 | [History reads](#phase-1-history-reads) | F1, F6, B2 | M | |
| 2 | [Changes reads](#phase-2-changes-reads) | F5, F8 | M | |
| 3 | [Refresh policy](#phase-3-refresh-policy) | F2, F4 | S | 1, 2 |
| 4 | [Opening and previews](#phase-4-opening-and-previews) | F7, F10 | S | |
| 5 | [Render and cache work](#phase-5-render-and-cache-work) | F9, F11, F12 | M | 0 |

Phases 0 to 2 remove most of the cost. Each phase is one or more commits and ends with the "Finishing a change" steps in `AGENTS.md`, plus the benchmark check under [Verification](#verification).

---

## How the host limits us

Measured in herdr-app 0.1.18 through `herdr-app check`, unless marked otherwise. These shape every fix below.

- **The runtime is QuickJS, with no JIT.** Node timings say nothing about this layer.
- **A render is interrupted after about 50 ms.** Init and tasks get about 500 ms. Tasks run in the same turn share that budget, so one slow task also kills the ones queued behind it.
- **An interrupt skips `catch` and `finally`.** A busy flag cleared in `finally` stays set. The `catch` in `decorateDiffRows` that is meant to fall back to plain rows never runs.
- **Every `cx.notify()` redraws the whole Herdr window** (host guide).
- **On Windows and macOS, folder watches include Git-ignored folders** (host guide).
- **A bare `git` process costs 25 to 55 ms here.** Count processes and sequential rounds before anything else.
- **Unknown:** the budget of virtual-list row builders. A check never lays anything out, so this plan assumes render's 50 ms.

---

## Findings

Baseline on a Ryzen 9 5900X, Windows 11, Git 2.42, real-time virus scanning on. Medians. "Medium" is 5,000 commits with 40 unmerged branches, "large" is 50,000 commits with 300 unmerged branches and 1,000 tags.

| # | Finding | Measured |
|---|---|---|
| F1 | Every History refresh reads the first log page again, even when no ref moved | large 4.0 s and 14 processes, medium 221 ms. Reading only refs and HEAD: 58 and 53 ms |
| F2 | The 10 s poll is expensive when nothing changed | 11 processes, 13 with a diff open. Large: 4.3 s and 21 processes |
| F3 | Coloring a diff overruns render | One 400-row slice: 34 to 64 ms at about 70 characters a line (interrupted in some runs), 83 to 106 ms at 200 (always interrupted) |
| F4 | File events have no rate limit | 30 to 44 Git processes a second for as long as a build writes files |
| F5 | `readChanges` starts 7 processes; 5 only look for a merge or rebase | 94 to 227 ms, against 34 to 75 ms for its `git status` alone. Staging one file takes 17 processes |
| F6 | Git looks every 40-hex argument up as a possible ref name | First log page 143 -> 70 ms (medium) and 420 -> 275 ms (large) without it; one `merge-base` chunk 252 -> 104 ms |
| F7 | `resolveRepo` runs 4 processes in 3 rounds | 129 to 198 ms, against 43 to 52 ms for one `rev-parse` |
| F8 | The staged fingerprint is hashed with BigInt | 1,000 staged files: 80 to 99 ms. 3,000: 175 to 305 ms. 6,000: interrupted |
| F9 | Changes rebuilds its file tree on every render | 2,500 files: 25 to 43 ms, most of the render budget |
| F10 | Previews run Git commands one after another | `commitDiff` 5 processes in 3 rounds, 180 to 224 ms; `changeDiff` 2 in 2 rounds, 54 to 88 ms |
| F11 | Cache writes serialize too much | `putChanges`: 28 ms at 1,500 files, on every refresh, and the 1.3 MB result is then over the cap and dropped. `putHistory`: 77 to 114 ms at 5,000 refs |
| F12 | Drawing the graph gets slow with many lanes | Visible rows: 39 ms at 60 lanes, 83 to 103 ms at 200, which did not survive a 50 ms budget |

What F3 and F8 look like to the person:

- **F3** resumes where it stopped, so it costs failed frames and stalls rather than a permanent freeze. Minified files are the worst: a 400-row slice with 1,200 characters a line needs about 2.2 s of script time.
- **F8** would leave `changesBusy` set after an interrupt, and Changes would stop refreshing until another repository is opened. The stuck flag was reproduced in QuickJS, not in the live app.

Already fine, leave alone: the cached first paint (4 to 33 ms), status parsing, log parsing, `layoutPage`, and deep pages (a page 40,000 commits down costs the same as the first).

### Bugs found on the way

| # | Bug | Where it is fixed |
|---|---|---|
| B1 | An idle poll clears the dragged line selection, and recolors the whole diff, although nothing changed (seen in all three dirty fixtures) | Phase 0 |
| B2 | A ref change drops the loaded History pages: 600 commits listed before, 100 after | Phase 1 |
| B3 | `diffRowAt` (`ui/app.js:2243`) divides the pointer position by zoom twice, so hover and clicks can land on the wrong row when zoom is not 1. Found by reading, not reproduced | Phase 0 |
| B4 | `stashes.js:144` tests `"\\0"` where it needs `"\0"`. Found by reading | Improvement plan (`PLAN.md`), phase 0 |

---

## Phase 0: safety

Small, independent fixes for things that fail rather than just run slowly.

1. **Time-bounded coloring (F3).** In `lexRows` and `markRows` (`ui/diff-rows.js`), stop on a deadline of about 8 ms as well as at `DECO_SLICE`, checked after each row. `HIGHLIGHT_CHARS` already caps one row at 2,000 characters, so a slice stays well under 50 ms. Remove the `catch` fallback and its comment: an interrupt never reaches it.
2. **Pump in short turns (F3).** `pumpDeco` (`ui/app.js:846`) blocks up to 120 ms once a second. Chain `cx.timer.after` turns of about 10 ms while rows are pending, and redraw at most every 100 ms. It only pumps `changes.diff` and `history.diff`; add the Stashes and file-history diffs, which today color only when something else redraws them.
3. **Keep an unchanged diff (B1).** In `openChangeDiff` (`ui/app.js:1978`), when the new patch text equals the one on screen, keep the rows, colors, hover and selection, and skip the redraw. The text is already in hand, so this costs nothing.
4. **Fix the zoom (B3).** Divide once. Test it at zoom 1.1 and 1.5.
5. **A digest that survives (F8).** Until phase 2 removes the hashing, use two 32-bit `Math.imul` halves. About twice as fast, so the limit only moves; phase 2 is the real fix.
6. **Busy flags that recover.** Record when `historyBusy`, `changesBusy`, `worktreesBusy` and `stashBusy` were set. `poll` clears a read that is older than the longest it could legitimately take, and bumps its sequence number so a late result is dropped. Never do this to `pendingWrites`: a write may still be running.

Tests: a slice of long rows stops at the deadline and resumes; the pump covers all four diffs; an unchanged poll keeps rows identity and selection; a changed file still refreshes; a stuck read flag recovers and its late result is ignored.

Target: every "decorate" and "first render of a diff" case reads `ok` in a real render, at any line length.

---

## Phase 1: history reads

1. **Stop when the signature matches (F1).** `historySnapshot` (`history.js:291`) already has everything the signature needs after reading refs and HEAD. Accept `options.known`, and return `{ unchanged: true, head, branch, signature }` when it matches, before reducing tips or reading the log. `refreshHistory` already discards an unchanged snapshot, so only the wasted work goes.
2. **HEAD in one process.** `symbolic-ref` and `rev-parse HEAD` become one command. An unborn or detached HEAD must give the same answers as today.
3. **Choose tips with one command (F1).** Replace the chunked `merge-base --independent` in `independentTips` (`history.js:198`) with `for-each-ref --no-merged=HEAD`, plus HEAD itself. Measured with item 4: large 3.0 to 3.1 s -> 0.5 s and 14 -> 4 processes, medium about 200 -> 140 to 170 ms, small no gain, and a byte-identical first page in all three. It leaves a tip that is an ancestor of another unmerged tip in the list, which `git log` handles, but the argument list can be longer. Keep `independentTips` as the fallback when it would pass `MAX_TIP_ARG_BYTES`.
4. **`-c core.warnAmbiguousRefs=false` (F6)** on every command that is given full object ids: `log`, `merge-base`, `diff`, `show`, `rev-parse --verify`. It skips a lookup and a warning; a full id resolves to the same object either way. Do not put it into `READ` until short names have been checked too.
5. **Keep the loaded pages (B2).** On a ref change, read as many commits as were loaded, up to 2,000, in the one log call. Reading 2,001 costs what 101 does (large 240 against 229 ms). Parsing them is about 11 ms per 1,000 in QuickJS, which a task can afford. Selection and scroll position then survive.

Contract: update the header of `history.js`, and `test/stubs/ui/fake-history.mjs` for the new return shape.

`PLAN.md` phase 4 adds worktrees to the graph. The unchanged check must include whatever that phase adds to the signature, and detached worktree heads must join the tips after `--no-merged`. Whichever lands second adapts.

Tests: an unchanged repository runs no `log`; moving, adding and deleting a branch, a tag, a remote ref and HEAD each do; unborn, detached and more than 256 unmerged branches; an annotated tag on an unmerged commit; loaded pages and selection kept after a commit.

Target: an unchanged refresh under 80 ms with 2 processes at any size. A changed one under 600 ms on large.

---

## Phase 2: changes reads

1. **Detect operations without Git (F5).** Read `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge/head-name`, `rebase-apply/next` and `rebase-apply/applying` with `readTextFile`, which answers null for a missing file. An empty file is present, so test against null.
   - **Check first:** `fs/promises` may only read inside the home folder. `readTextFile` has no such limit in the docs, but nothing here has read a `.git` outside home with it. Try it in the live app before building on it. If it is refused, keep the probes but run them only when the index or an operation file changed, which the watch already reports.
   - Use the worktree's own `gitDir`. Linked worktrees keep these files there.
2. **Fingerprint from status (F5, F8).** Porcelain v2 already carries the modes and object ids that `diff --cached --raw` reports. Build the token from the staged and unmerged records, and compare it as a plain string. No process and no hashing.
   - Leave out worktree columns: an unstaged edit must not make a review stale.
   - Keep the token out of the persisted cache. It would roughly double the JSON, and a cached review is replaced before any write is allowed.
   - **This is the guard every write relies on.** Keep the old fingerprint in the test suite and assert that both agree on whether anything changed, over every case below.
3. **One process for a read.** With 1 and 2, `readChanges` is `git status` alone: 7 processes in 2 rounds -> 1. Staging a file goes from 17 to 5.

Coordinate with `PLAN.md` phase 1, which adds continue, skip and abort and reads more of the same state files.

Tests, in real repositories: staged add, modify, delete, rename, copy, mode change and type change; intent-to-add; submodules; conflicts of every unmerged code, and resolving them; an unborn branch; a different index with the same paths; linked worktrees; each operation detected and cleared.

Target: `readChanges` within 10 ms of `git status` alone, 1 process. Nothing interrupted at 6,000 and 9,000 staged files.

---

## Phase 3: refresh policy

With phases 1 and 2 an idle poll is already 3 processes instead of 11. This phase decides when to spend them.

1. **Back off under load (F4).** `queueChanges` (`ui/app.js:634`) always waits 140 ms. Wait at least twice as long as the last read took, between 140 ms and 2 s, while events keep arriving. The first event after a quiet spell keeps today's delay, so a save still feels immediate. The last event always gets a read.
2. **Ignored folders (F4).** Watch events from ignored folders cannot be told apart cheaply, so the backoff covers them. If it is not enough, remember the top-level ignored folders from one `git status --ignored` and drop their events, rereading when an ignore file changes.
3. **Poll only in Changes, every 20 s (F2).** Today one 10 s poll (`poll`, `ui/app.js`) rereads both History and Changes, whichever tab is showing. Decided instead:
   - The poll reads only Changes, and only while that tab is showing and the window is visible.
   - Entering Changes reads at once, without `queueChanges`' 140 ms delay, and restarts the 20 s.
   - Entering History checks the refs at once (`setView` does nothing today when History is loaded). After phase 1 that is 2 processes when nothing moved. History has no poll; Stashes has none today.
   - The folder watch stays on in every tab, so History and the Changes count keep updating by themselves. Only a *dropped* event waits: for the next poll in Changes, or for the tab to be entered again elsewhere.
   - While the watch is not healthy, poll whichever tab is showing every 20 s, so History does not go stale without anyone noticing.
   - Restarting a failed watch and clearing stuck busy flags (phase 0) need no Git, so they stay on their own timer in every tab. So does `askMore`, which paging relies on.
   - Becoming visible again counts as entering the tab.
   - A ref change seen by the watch still refreshes both, so the branch and ahead/behind counts stay right.
4. **Do not reread an open diff on every poll (F2).** A poll that found the same status rereads the diff only if the file could have changed: compare its size and modification time, if the host can give them cheaply. Otherwise reread at the 20 s rate.
5. **Details while holding Down.** `scheduleDetails` (`ui/app.js:1166`) throttles, so 20 rows load about 6 commits nobody reads (24 to 28 processes). Wait for the selection to rest for 120 ms instead.

Tests: a storm of events is bounded and ends with one read of the final state; a single save keeps its delay; an idle History or Stashes tab runs no Git while the watch is healthy; entering Changes reads at once and restarts the interval; entering History checks refs; an unhealthy watch polls the visible tab; a failed watch is restarted from any tab; a hidden window runs no Git, and showing it reads once; only the last commit's details load.

Target: under 4 Git processes a second during a build. No idle Git processes in History and Stashes while the watch is healthy. In Changes, at most 1 process every 20 s, 3 with a diff open. One details load after a held key.

---

## Phase 4: opening and previews

1. **`resolveRepo` in one process (F7).** One `rev-parse` for the bare flag, root, Git directories, HEAD and branch, with today's sequence as the fallback for bare and unborn repositories, where that command fails. 4 processes in 3 rounds -> 1.
2. **`changeDiff` in one (F10).** `diff --numstat --patch` instead of one after the other: 93 -> 32 ms. The numstat exists to avoid reading a huge patch, so do this only when the file's size is known to be small, or keep both and run them together.
3. **`commitDiff` (F10).** The parent check repeats what `commitDetails` just read. Pass the known parents and skip that round. 5 processes in 3 rounds -> 4 in 2.
4. **`commitDetails`.** One `diff --raw --numstat` instead of name-status and numstat. 5 -> 4 processes.

Keep the literal pathspecs, the rename sides, and the preflight that never fetches a patch for a multi-megabyte blob.

Target: `resolveRepo` and `changeDiff` within 20 ms of a single process; `commitDiff` in 2 rounds.

---

## Phase 5: render and cache work

Only pays off on large change sets and busy graphs, so it comes last.

1. **Cache the Changes rows (F9).** Build the tree once per entries, query and collapsed folders, and compute the header's selected state on top. `selectedChangeEntries` and `diffWidth` can be cached the same way; `changes.diff.width` already exists and the view ignores it.
2. **Write the cache less (F11).** Skip `putChanges` when the fingerprint is unchanged. Store entries once instead of three times (`entries`, `groups`, `conflicts`). Check the entry count before serializing something that cannot fit.
3. **Short history keys (F11).** The ref signature is 61 KB at 1,000 refs and 310 KB at 5,000, and it is the key of the history map and part of the persisted `latest` map. Derive a short key once per snapshot. Change the `v2` storage prefix so old entries are ignored.
4. **Cap drawn lanes (F12).** Draw at most about 40 lanes, with a mark that more exist, and merge the straight segments of a lane. Decided: cap at about 40. The cap is for drawing only; the lane layout stays complete.

Target: rendering 2,500 changed files under 15 ms; no `putChanges` on an unchanged refresh; 200 lanes survive a render budget.

---

## Not planned

- **Writing a commit-graph.** It halves the large log (360 -> 172 ms), but reads must not write under `.git`. The README could suggest `git commit-graph write --reachable` for very large repositories.
- **Dropping `--date-order`.** Faster (large 420 -> 219 ms), but it changes the order of the rows.
- **Buffering log pages.** Reading 2,000 commits at once and laying out 100 at a time would make every later page free. Worth doing only if paging still feels slow after phase 1.

---

## Verification

```sh
# before: on the parent commit, with nothing else running
node --import ./bench/hooks.mjs bench/run.mjs --json bench/results/before.json

# after
node --import ./bench/hooks.mjs bench/run.mjs --compare bench/results/before.json
```

- **Process and round counts are exact.** They are the first thing to check, and they do not depend on the machine.
- **Times are noisy.** With other work running, identical code differed by 40% or more between runs. Rows within a Git fixture are timed round-robin, so compare those with each other. Check the process floor before comparing two runs.
- **`INTERRUPTED` in a render case is a failure**, whatever its median.
- **Correctness comes first.** Every phase runs both test suites and `herdr-app check .`.
- **What the benchmarks cannot see:** Herdr's own `exec` speed (Git is timed through Node), real layout and painting, and localStorage writes to disk. After phases 1 and 2, compare the read times in Gitstave's footer before and after in the live app.

### Targets at a glance

| Scenario | Today | After | Phase |
|---|---|---|---|
| Idle History, medium | 11 processes every 10 s | 0 | 3 |
| Idle History, large | 4.3 s, 21 processes every 10 s | 0 | 3 |
| Entering History, nothing moved | reads nothing | under 80 ms, 2 processes | 1, 3 |
| Idle Changes with a diff | 13 processes every 10 s | 3 or fewer every 20 s | 2, 3 |
| Open the large repository, cold | 3.6 s, 26 processes | under 1 s, 8 processes or fewer | 1, 2, 4 |
| Stage one file | 17 processes | 5 | 2 |
| A build writing files | 30 to 44 processes/s | under 4 | 3 |
| First render of a 400-line diff | 33 to 58 ms, sometimes interrupted | under 20 ms | 0 |
| 6,000 staged files | interrupted | works | 2 |

"After" is a target, not a measurement, except where a phase quotes a measured candidate.

## Decisions

Settled on 2026-11-30:

1. The poll runs every 20 s and only in Changes; entering the tab reads at once and restarts it (phase 3).
2. The drawn graph is capped at about 40 lanes (phase 5).
3. This plan goes before `PLAN.md`.
