# Gitstave improvements plan

Written 2026-11-30 against `b302bc9`. Combines `PLAN.md` (features) and `performance-plan.md`, after checking both against the code, the test suites, the benchmark results, Herdr's API and real Git repositories. Where this file differs from them, this one is right.

Phase numbers here are new. Sizes are relative: S is one sitting, M a few, L is a feature of its own.

| # | Phase | Size | Depends on | Was |
|---|---|---|---|---|
| – | [Done: performance](#done-performance) | | | performance 0 to 4 |
| 1 | [Fixes](#phase-1-fixes) | S | | feature 0, plus new |
| 2 | [Watch, render and cache](#phase-2-watch-render-and-cache) | M | | performance 5, plus new |
| 3 | [Continue, skip and abort](#phase-3-continue-skip-and-abort) | M | 1 | feature 1 |
| 4 | [Conflict popup and manual mode](#phase-4-conflict-popup-and-manual-mode) | L | 3 | feature 2 |
| 5 | [Agent resolution](#phase-5-agent-resolution) | L | 3, the popup from 4 | feature 3 |
| 6 | [Worktrees in the graph](#phase-6-worktrees-in-the-graph) | M | 2 (items 1 and 4) | feature 4 |
| 7 | [Publish, force push and pull choice](#phase-7-publish-force-push-and-pull-choice) | M | 1; 4 for pull conflicts | feature 5 |
| 8 | [Branches, tags and remotes](#phase-8-branches-tags-and-remotes) | L | 6 | feature 6 |
| 9 | [History search and commit actions](#phase-9-history-search-and-commit-actions) | M | | feature 7 |
| 10 | [Undo and reflog](#phase-10-undo-and-reflog) | M | 7, 8 | feature 8 |
| 11 | [Commit menu and Shift to push](#phase-11-commit-menu-and-shift-to-push) | M | 1; parts wait for 5, 7, 8 | feature 9 |
| 12 | [Backlog](#phase-12-backlog) | | | feature 10 |

**Order.** Performance goes first, as decided, and only phase 2 is left of it. Then 3, the popup with ours/theirs (4a) and 5 is the shortest way to agent resolution; 4b can follow later. 6 and 9 are independent of the conflict work, and 11a and 11b can follow phase 1 directly. Run the [spikes](#spikes) for 5 and 11b before writing their code.

Every phase ends with the "Finishing a change" steps in `AGENTS.md`. Phases 2 and 6, and anything else that touches reads or render, also run the [benchmark check](#verification).

---

## Validation

### What was wrong or missing

| # | Finding | Evidence | Fixed in |
|---|---|---|---|
| V1 | `-c core.editor=true` does not stop an editor when `GIT_EDITOR` is set. `exec` uses the person's environment and takes no `env` | Reproduced: `merge --continue` exits 1 | 3 |
| V2 | `detectOperation` tests merge before rebase. A `rebase --rebase-merges` that stops in a merge has both, so Abort would run `merge --abort`, which leaves the rebase running without the merge | Reproduced | 1 |
| V3 | A cherry-pick sequence whose conflict was committed by hand keeps only `sequencer/`. Gitstave sees no operation, although Git says one is in progress | Reproduced | 1 |
| V4 | `git checkout -m` cannot undo a modify/delete or rename conflict, or any resolution that deleted the file | Reproduced for `UD`, `DD`, `UA`, `AU`: "does not have all necessary versions", or no such path | 4a |
| V5 | Conflicts without an operation are not always from a stash. `merge --squash` and `cherry-pick -n` leave the same shape | Reproduced | 3 |
| V6 | The agent result table has no row for an agent that continues into a *later* step: the operation is still active | By reading | 5 |
| V7 | "Write the claim, then re-read it" does not stop two copies from launching: each may read back its own value before the other writes | By reading | 5 |
| V8 | `setShared` re-renders every mod, and shared values are persisted | Host API | 4, 5 |
| V9 | Pushing to the upstream is not what Push does. A `feature` branch made from `origin/main` tracks `origin/main`: plain `git push` refuses, but Commit & push would push to `main` | Reproduced the tracking and the refusal | 7, 8, 11b |
| V10 | `runRemote` has a 120 s timeout, and pre-push hooks run there too | By reading `git.js` | 1 |
| V11 | Treating a bisect as an operation would block commits, which Git allows during one | Reproduced | 3 |
| V12 | One missing object makes the whole `git log` fail, so a pruned detached worktree could empty the graph. `--ignore-missing` avoids it without another process | Reproduced | 6 |
| V13 | `watch.js` treats everything under `worktrees/` as a ref and meta change, including another worktree's `index`. A linked worktree even does it for its own. Each wakes History, Changes and worktrees | By reading; not measured | 2 |
| V14 | The graph's `git worktree list` raises an unchanged History read from 2 processes to 3; the pacing constant and the target were not adjusted | By reading `HISTORY_PROCS` | 6 |
| V15 | `diff --check` does not look inside files Git treats as binary | Reproduced | 3 |
| V16 | `git am --continue` with nothing staged also needs Skip, and exits 128, not 1 | Reproduced | 3 |

### What held up

- **Tests.** 171 Git-backed, 91 UI and 11 pure tests pass, and `herdr-app check .` passes. The installed copy's scripts and icons are identical to this checkout.
- **State files outside home.** The open "check first" of performance phase 2 is settled: the installed copy reports no operation for repositories on `D:`. A refused read counts as present, so it would have shown one.
- **Host API.** Present as assumed: the `hc run` options, `hc send`, `knownAgents`, `tab.new {argv, task, folder, focus}`, `spin`, `on_modifiers_changed`, and modifiers on click and mouse move. `exec` rejects on timeout, capped at 600 s.
- **Git behavior.** Rechecked: the empty cherry-pick exiting 1, markers found in staged and unstaged files (also with `-text` and `-whitespace`), `checkout -m` on `AA`, resolve-undo data, and the refusal to commit with unmerged files.
- **Already fixed:** the NUL check in `stashes.js` (feature phase 0, item 2; B4).

Not rechecked, taken from `PLAN.md`: `git apply` on unmerged and CRLF files, side order in a rebase, stash conflicts leaving no operation, resolve-undo surviving the commit, pushing an exact commit, and launching with labels through `hc`.

---

## Done: performance

Performance phases 0 to 4 and bugs B1 to B4 are in `b302bc9`. Numbers are from `bench/results/baseline.json` and `after-p4.json`; the second was recorded on `c81b979`, whose content is the same.

| Scenario | Before | After | Target |
|---|---|---|---|
| Enter History, nothing moved (large) | not read | 68 ms, 2 processes | under 80 ms, 2 |
| History snapshot that changed (large) | 4.0 s, 14 processes | 537 ms, 4 | under 600 ms |
| Open the large repository, cold | 3.6 s, 26 processes | 671 ms, 7 | under 1 s, 8 |
| Idle Changes with a diff open | 13 processes every 10 s | 2 every 20 s | 3 or fewer |
| Idle History, healthy watch | 11 to 21 processes every 10 s | 0 | 0 |
| Stage one file | 17 processes | 4 | 5 |
| `readChanges`, 30 to 3,000 files | 7 processes | 1, within 5 ms of `git status` | within 10 ms |
| A build writing files | 30 to 44 processes/s | 2/s | under 4/s |
| First render of a 400-line diff | 33 to 58 ms | 9 ms | under 20 ms |
| Coloring 1,200-character lines | interrupted | 11 ms | `ok` |
| Staged fingerprint | interrupted at 6,000 files | 3 ms at 9,000 | works |
| Hold Down through 20 commits | 24 processes | 3 (one commit) | one load |
| Commits listed after a commit elsewhere | 600 → 100 | 600 → 600 | kept |

**Counts are exact, times are not.** The baseline ran on a busier machine: a bare `git --version` was 27 to 55% faster in the later run. Record a new baseline before phase 2.

Deliberately not done:

- **Remembering ignored folders.** Backoff alone meets the target.
- **Skipping the diff reread by file size and time.** The host has no cheap stat, so the poll rereads it every 20 s.
- **`git commit-graph write`.** Reads must not write under `.git`. The README could suggest it for very large repositories.
- **Dropping `--date-order`.** It changes the order of the rows.
- **Buffering log pages.** Only if paging still feels slow.

Still open: comparing the footer's read times in the live app on an idle machine.

### Rules that stay in force

- **The runtime is QuickJS, without a JIT.** Render is interrupted after about 50 ms, init and tasks after about 500 ms, and tasks run in the same turn share that. An interrupt skips `catch` and `finally`, so a flag must never depend on them alone.
- **Every `cx.notify()` redraws the whole Herdr window.**
- **A bare `git` process costs 25 to 55 ms.** New reads count processes and sequential rounds first.
- **Folder watches include Git-ignored folders** on Windows and macOS.
- **No new per-refresh process without a reason written here.** Phase 6 adds one. Reads used only during a conflict (phase 4) don't run otherwise.

---

## Phase 1: fixes

1. **Long hooks time out.** Commit (`changes.js:1083`) and `writeCommitAction` pass no timeout and get 30 s; `runRemote` passes 120 s, and push runs pre-push hooks (V10). Pass 600,000 ms, the host's maximum, to all of them and to any later command that can run hooks.
   - A rejection means *unknown*, not failed. Re-read the repository before reporting: the commit may have been made, and Git may still be running ([spike 7](#spikes)). For a push, fetch and compare.
   - Report it with its own code, `unknown`, so no caller retries it by itself.
2. **Operation precedence (V2).** Test rebase first, then merge, cherry-pick, revert and am.
3. **Sequencer without a HEAD file (V3).** When nothing else is found, read `sequencer/todo`. Its first command, `pick` or `revert`, names the operation. One more `readTextFile`, no process.

Tests: a slow pre-commit and a slow pre-push hook pass the longer timeout to the host; a rejected commit that was made is not reported as failed; a `--rebase-merges` stop is a rebase; a hand-committed sequence step is still a cherry-pick or a revert.

---

## Phase 2: watch, render and cache

1. **Filter `worktrees/` events (V13).** In `dispatch`, look at the path below a worktree's entry:
   - `HEAD`: refs and meta. `gitdir`, `locked`, or the entry itself appearing or going: meta and refs.
   - Anything else (`index`, `logs/`, operation files): nothing. A linked worktree's own folder is watched separately as `git`.
   - If the platform reports only the `worktrees` folder, refresh both.
   - Check on Windows and macOS that replacing `HEAD` through `HEAD.lock` reports the final name.

   This matters most with several agents in sibling worktrees, where each `git add` can otherwise wake three reads.
2. **Cache the Changes rows (F9).** Build the tree once per entries, query and collapsed folders, and compute the header's selected state on top. Cache `selectedChangeEntries` too, and use `changes.diff.width`, which exists and which the view ignores. Now: `changeRows` 23 ms and rendering Changes 24 ms (worst 32 ms) at 2,500 files.
3. **Write the changes cache less (F11).** Skip `putChanges` when the fingerprint is unchanged; `refreshChanges` still calls it in that branch. Keep the selection current through `patchChanges`. Store entries once instead of three times (`entries`, `groups`, `conflicts`). Check the entry count before serializing something that cannot fit. Now: 22 ms and 1.36 MB at 1,500 files, which is over the 900,000 cap and dropped.
4. **Short history keys (F11).** The signature is 61 KB at 1,000 refs and 310 KB at 5,000, and it is the key of the history map and part of the persisted `latest` map. Derive a short key once per snapshot, and compare the full signature before trusting a hit. Change the `v2` storage prefix so old entries are ignored. Now: `putHistory` 15 ms at 1,000 refs and 66 ms at 5,000.
5. **Cap drawn lanes (F12).** Draw at most about 40 lanes, with a mark that more exist, and merge the straight segments of a lane. The cap is for drawing only; the lane layout stays complete, and a commit beyond it still shows a dot at the edge. Now: 26 ms at 60 lanes; 72 ms and **interrupted** at 200.

Tests: a sibling's index write wakes nothing and its HEAD change wakes refs and meta, from the main and from a linked checkout; rows rebuilt on entries, query and collapse but not on selection; no write on an unchanged refresh, with the selection still kept; a key collision is not trusted; commits beyond the lane cap.

Target: 2,500 changed files render under 15 ms; no `putChanges` on an unchanged refresh; 200 lanes survive a render; no Git processes for a sibling's `git add`.

---

## Phase 3: continue, skip and abort

Today Gitstave detects an operation and blocks committing until it is finished, but offers no way to finish it.

**UI.** A bar at the top of Changes while an operation is active:

```text
⚠ Rebase in progress · step 3 of 7 · 2 conflicts      [Continue] [Skip] [Abort…]
```

- Continue is disabled while conflicts remain. The bar says how many.
- Skip appears only for rebase, cherry-pick, revert and am. It asks first when there are local changes, since it discards this step's work.
- Abort asks first, and says what it throws away.
- Rebase progress comes from `rebase-merge/msgnum` and `rebase-merge/end` (`rebase-apply/next` and `last` for the apply backend and am), through `readTextFile`.
- A rebase can also stop without conflicts (`edit`, `break`, a failed `exec`). With staged changes after `edit`, Continue amends that commit (verified), so the bar says so.

**Git layer.** New `writeOperation(repo, reviewed, "continue" | "skip" | "abort", isCurrent)`, on the same queue and with the same staleness rules as the other writes, and phase 1's timeout. It also refuses when the operation differs from the one on screen.

- **No editor (V1).** Run continue through a fixed alias, the way `gitstave-check-ignore` already works: `git -c alias.gitstave-continue='!GIT_EDITOR=true git merge --continue' gitstave-continue`. One constant per operation, with nothing from the repository in it. Verified for merge with `GIT_EDITOR` set to a failing command; test every operation. Skip can stop at a next step, so it runs the same way.
- **Nothing left to commit.** A cherry-pick resolved down to nothing exits 1, and am exits 128 (V16), both asking for skip. Report `empty` so the bar can offer Skip.
- A rebase that stops at its next commit is a new conflict, not a failure. Report `conflict`. Decide from the re-read repository and not from the exit code, since a rebase stops for other reasons too.
- Before continuing, look for leftover markers with `diff --check` and `diff --cached --check`, keeping only "leftover conflict marker" lines (the command also reports whitespace). If any remain, ask with the file names. Git itself accepts markers once a file is staged. List conflicted files Git treats as binary as "not checked" (V15).

**Bisect (V11).** Detect it from `BISECT_LOG`, but keep it out of `operation`, which blocks commits, stashing and commit actions. It becomes `bisect: true`, shown in the bar with a Reset button. A merge during a bisect shows both.

**Conflicts without an operation (V5).** `stash apply`, `merge --squash` and `cherry-pick -n` leave unmerged files and nothing to continue or abort. The bar says "2 conflicted files" and has no buttons. Only when Gitstave's own stash apply caused them does it name the stash, and say that it is kept.

Files: `changes.js` and its contract header, `ui/app.js`, `ui/changes-view.js`. Tests: each operation continued, skipped and aborted in real repositories, with `GIT_EDITOR` set to a command that fails; a multi-step rebase; a `--rebase-merges` stop aborted whole; the empty cherry-pick and am; an `edit` stop; markers left in a staged file; a commit during a bisect; a squash conflict; a stale operation refused.

---

## Phase 4: conflict popup and manual mode

### The popup

```text
┌ Merge stopped on conflicts ──────────────────────────┐
│ 4 files need a decision.                             │
│                                                      │
│  (•) Let an agent resolve them    [ Claude Code ▾ ]  │
│  ( ) Resolve them manually                           │
│                                                      │
│  [Abort merge…]              [Decide later] [Start]  │
└──────────────────────────────────────────────────────┘
```

- The agent choice is preselected, and the dropdown remembers the last pick. With no agent installed, or until phase 5 exists, that row is disabled and Manual is selected.
- It is drawn inside Gitstave like its other dialogs, so it paints last in `render`.
- Escape means "Decide later": Changes stays unlocked, and the phase 3 bar gains a **Resolve…** button that reopens the popup.
- Conflicts without an operation (V5) have no Abort button.

**When it opens: once per operation.**

- Right after a Gitstave action stops on conflicts (merge, cherry-pick, revert, rebase step, pull, stash apply), or when conflicts appear from outside, the first time Gitstave is visible and sees them.
- Once answered or dismissed, it never reopens by itself for that operation. Resolve… in the bar is the way back.
- Later steps of the same rebase or cherry-pick sequence don't ask again. They reuse the choice: manual mode locks again, the agent gets the next step (phase 5), and Decide later stays with the bar.
- An operation is identified by Git directory, kind and starting point: `rebase-merge/orig-head` (`rebase-apply/orig-head`), HEAD with `MERGE_HEAD`, or the sequencer's starting HEAD. A lone cherry-pick or revert uses HEAD and its commit. Conflicts without an operation use HEAD and the conflicted paths as first seen: resolving one of them must not look like a new conflict.
- The answer is kept in `shared("gitstave.prompted")`, so a second Gitstave copy, a reload or a restart doesn't ask again. Drop the entry when the operation ends, so the same merge tried again does ask. Write it only when it changes (V8).
- It also opens when an agent already works in that worktree, since the conflict may come from that agent's own merge. The popup then adds "Codex is working in this folder" and makes Decide later the primary button, so a second agent isn't started on the same files by reflex.

### Manual mode (4a)

Changes locks to the conflict workspace. The normal groups, stage buttons and commit form are hidden until the conflicts are resolved or the operation is aborted.

```text
Resolving merge · 2 of 4 resolved         [Hand to agent ▾] [Abort…]
┌ Files ──────────────┬ src/app.js ─────────────────────────────────┐
│ ! src/app.js        │ [Use main] [Use topic] [Open] [Merge tool]  │
│ ! README.md         │                                             │
│ ✓ src/git.js   undo │   ...                                       │
│ ✓ old.js       undo │                           [Mark resolved]   │
└─────────────────────┴─────────────────────────────────────────────┘
```

- **The lock covers this worktree's writes**, not reading: History, Stashes and the worktree switcher still open. Row actions there are disabled with the reason.
- **There is always a way out.** Without an operation there is nothing to abort, so the Abort button becomes Leave, which does what Decide later does.
- **Labels name the sides.** Git swaps "ours" and "theirs" in a rebase: stage 2 is the branch being rebased onto, and stage 3 is your commit. The buttons show branch or commit names and never the words ours and theirs.
- **Deleted on one side** (`UD`, `DU`): the choices are Keep file and Delete file. `checkout --theirs` fails on these, so run `git add` or `git rm` according to which stage exists. Cover all seven unmerged codes. A conflicted submodule is listed but left to the terminal.
- **Resolved files come from Git.** `git ls-files --resolve-undo -z` lists them however they were staged, so restarts, terminals and agents all count. It survives the final commit, so read it only while a conflict is active, and only for paths in this conflict's set.
- **Undo** reopens a resolved file. It overwrites the file, so it asks first.
  - `checkout -m` works only when both sides have the file (V4). Use one path for every code: take the modes and ids from `ls-files --resolve-undo`, drop stage 0 and put the stages back with `update-index -z --index-info`, then write the file. Use `checkout -m` when both sides exist and `checkout-index -f --stage=2` (or 3) when one does. With only stage 1 (`DD`) there is no file to write.
  - `--index-info` reads stdin, which `exec` lacks. A fixed alias pipes the records in from positional arguments, like `gitstave-check-ignore`. Verified for `UD`, resolved with both `git rm` and `git add`, on a path with a space and brackets.
  - Offer Undo only for paths that still have resolve-undo data.
- **Mark resolved** runs `git add` or `git rm`, and warns about leftover markers.
- When the last file is resolved, the workspace shows the staged result for review, with Continue as the primary button (none without an operation).

### Per-block resolver (4b)

Parse the conflict markers of the worktree file into blocks. Each block offers Use A, Use B, Both (A then B), Both (B then A). Show the base side when the file has one (`diff3`, `zdiff3`).

- Write through a patch file and `git apply` to the worktree. `exec` has no stdin and only `.patches` is writable. Apply works on an unmerged path, leaves it unmerged, keeps CRLF, and refuses when the file changed, which is the staleness check.
- Parse only complete marker sequences. Fall back to whole-file actions for nested, partial or custom-size markers, binary files, and anything over the existing diff caps.
- Slice the parsing and coloring with a deadline, like `decorateDiffRows`, and drain it in short turns, like `decoTurn`.
- Arbitrary editing stays in the editor (Open, Merge tool).

Files: new `conflicts.js` (reads and writes), new `ui/conflict-view.js`, `ui/app.js`. Tests: new `test/conflicts.test.mjs` for all unmerged codes resolved and undone, rebase side names, resolve-undo and CRLF; new `test/ui-conflicts.test.js` for the popup opening once per operation (across refreshes, copies, restarts and rebase steps, and again for a retried merge), the note about a working agent, the lock, leaving it without an operation, and Hand to agent.

---

## Phase 5: agent resolution

### What the person sees

Pressing Start launches the agent in a background tab and locks Changes. The Changes tab label gets a spinner, visible from every view, and the tab's body becomes:

```text
                    ◠
     Claude Code is resolving conflicts
        2 of 4 files resolved · 1m 12s
      [Open agent]  [Stop]  [Take over]
```

- Progress is live: the folder watch already fires when the agent stages a file. Elapsed time redraws at most once a second, and only while visible.
- The spinner is `svg(...).spin(900)`, which runs natively without renders. It needs a new `icons/loader.svg`.
- If the agent is blocked, the spinner becomes an amber **Needs you** in the tab label and the card. Open agent becomes the primary button.
- **Open agent** focuses its terminal. **Stop** interrupts it (`hc interrupt`) and keeps the lock. **Take over** interrupts it and opens manual mode; it must confirm the agent stopped before unlocking.

### Choosing the agent

The dropdown lists every installed agent from `knownAgents()`, Claude Code and Codex first. It already knows the icons, names and how each starts, including the person's overrides in `programs.json`. In particular, Codex must start with `--no-daemon`, so a hard-coded `codex` would be wrong. `knownAgents` rejects when its check fails: show that with a retry, not an empty list.

Permission modes stay the person's own. Gitstave never adds flags that skip permission prompts.

### Starting it

Start with `hc run` rather than by typing into a shell:

```text
hc run --bg --json --no-parent --no-notify --cwd <root>
       --label gitstave.job=<token> --label herdr.space=<space> --label herdr.tab=<new id>
       -- <agent.run...> "<task>"
```

- It returns the terminal's address, so the lock follows that exact agent.
- The agent is the terminal's own program. When it exits, the terminal finishes, which unlocks the tab. In a `tab.new` shell, Windows does not clear the status when the agent exits, so the lock could stick.
- The task is an argument, never shell text. Checked for `PLAN.md` on Windows with quotes, `$`, `%`, `&` and `;`.

If the agent can't start this way (a shell function, or a PATH the core doesn't have), fall back to `tab.new {argv, task, folder, focus: false}` and find the new terminal by comparing `terminals()` before and after. If that is ambiguous, don't lock: say so and show Open agent.

### The task

One line, without quotes or line breaks, since some agents start through batch shims on Windows:

> Resolve conflicts on this repo. A git merge is in progress in this folder. Resolve every conflicted file, keeping the intent of both sides, and stage each one with git add or git rm. Do not commit, do not continue, skip or abort the operation, and do not push, reset, stash or switch branches. Ask me if a choice is unclear. When done, say what you chose for each file.

- Only the operation name varies, with a fixed sentence when there is no operation. File names, branch names and commit messages stay out, because they come from the repository and could carry instructions.
- `settings.agent.task` in `mod.json` replaces the text.
- **The agent only resolves and stages. It never commits or continues the operation; the person does.** That leaves a review step before anything is committed, and it works the same for every operation. There is no setting to let it finish alone.

### Knowing when it is done

The agent's status says when to look. Git says what happened.

Status comes from `terminals()`, which carries each agent's own report (`working`, `blocked`, `done`, `idle`), its turn count and whether it is live. A freshly started agent is `idle` with turn 0, so idle counts as finished only once the turn has advanced. `done` becomes `idle` when someone looks at the tab, so treat the two alike. An agent whose own sub-agents still work is not finished.

When it stops or exits, re-read the repository and take the **first** row that matches:

| Repository state | Result |
|---|---|
| A different operation is active, or the branch changed outside a rebase | Unlock, warn, and show what is there |
| Same operation, but HEAD or the step moved (`msgnum`, `sequencer/todo`), conflicts or not (V6) | It continued despite the task. Unlock and warn, with the new commits for review |
| Conflicts remain | "Stopped with 2 files left": Ask it to go on (`hc send --if idle`), Open agent, Take over |
| No conflicts, but markers left in files | Unlock, list those files, offer manual mode |
| Operation active, no conflicts, no markers | **Ready to review.** Unlock, show the staged result, Continue is primary |
| HEAD moved, and no operation is active | It committed despite the task. Unlock and warn, with a link to the commit for review |
| The job had no operation, HEAD did not move | Unlock. There is nothing to continue |
| Operation gone, HEAD back where it started | It aborted. Unlock and say so |

"Back where it started" is the HEAD before the operation; for a rebase that is `orig-head`, not the HEAD at launch.

Also compare the changed paths with those from before the start, and list any the agent touched outside the conflict. A file that was already modified won't show up, so word it as "also changed", not as a guarantee.

When the person presses Continue and the next step conflicts, the same agent gets a new task without another popup: `hc send --if idle` to its terminal if it is still live, otherwise a fresh start. The lock returns, and each step still ends in a review.

### The lock

- The job is plain data in `shared("gitstave.jobs")`, keyed by Git directory: token, address, agent, operation, starting HEAD, HEAD and step at launch, conflict paths, start time and state. Every open Gitstave copy sees it, and it survives a hot reload or restart.
- **Write it only when the state changes (V8).** Progress and elapsed time are computed, never stored. A writer re-reads the whole value and changes one key in the same turn, so jobs of other worktrees aren't lost.
- States: `starting`, `working`, `blocked`, `review`, `failed`, `cancelled`.
- **One launch per claim (V7).** Read and set the claim in one synchronous turn, and refuse when a live one exists. If [spike 6](#spikes) shows that copies don't see each other's values at once, use an exclusive file in a granted folder instead: `writeTextFile(path, text, null)` only creates. A claim stuck in `starting` with no matching terminal can be replaced after 60 s, after asking.
- On startup, match the job to a live terminal by address **and** label. Without a match, evaluate the repository as if the agent had exited.
- While locked, every write for that worktree is refused in the controller and again in the queued `isCurrent` check, so a dialog or menu opened earlier can't slip through. This includes pull and the Changes popup menu. Fetch, reading, and other worktrees stay available.
- No report within 60 s of starting usually means a trust or login prompt. Say "Waiting for the agent" and make Open agent primary.
- There is always a way out: **Unlock anyway**, behind a confirmation that the agent may still be writing. Nothing unlocks by timeout while an agent is working.
- The lock binds Gitstave only. Terminals and other agents can still write, so the normal staleness checks stay.

Files: new `ui/agent-job.js` (launch, state machine, evaluation), `ui/conflict-view.js`, `ui/app.js`, `icons/loader.svg`. Tests: new `test/ui-agent-job.test.js` with `hc`, `knownAgents` and `terminals` added to the stub host: every row of the table above, turn 0 idle, blocked, exit without a report, restart with and without a live terminal, two copies starting at once, no shared write for progress, and writes refused from an already open dialog.

---

## Phase 6: worktrees in the graph

Today the graph shows branches, tags, remotes and this checkout's own HEAD. Two things are missing: which branches are checked out in another worktree, and **commits that exist only in a detached worktree, which the graph leaves out entirely**. Its starting points come from refs and the current HEAD only.

**Display.** Use the folder icon in place of the branch icon:

- A branch checked out in a worktree keeps its single chip, with the folder icon instead of the branch icon. A second chip would only repeat the name.
- A detached worktree gets its own chip: folder icon and the folder's name, in the lane color.
- The worktree on screen keeps the bold active style it has now.
- A repository without linked worktrees looks as it does today.
- A locked or missing worktree is dimmed. The drawer shows each worktree's full path and state.
- Worktree chips come right after HEAD in the sort order, so the column's chip limit never hides them first.

```text
● 📁 master        Show the commit description…
│ ● 📁 feature-x   Parser for the new format        (linked worktree)
│ │ ● 📁 wt-try    Experiment                       (detached worktree)
● │ │ ⎇ old-idea   Earlier attempt                  (plain branch)
```

**Actions.** The row menu gains "Open worktree feature-x", which calls the existing `selectWorktree`. "Open in new Herdr space" can use the `worktree` mod that already exists.

**Agents, later.** A dot on the chip can show the status of an agent working in that folder, from `agents()` and `panes()`. It gives an overview of parallel agents across worktrees, and is cheap once the chips exist.

**Implementation.**

- `historySnapshot` takes the worktree list and adds `{ kind: "worktree", name, path, sha, branch, locked, prunable }`. Detached worktree heads join the tips in "All refs" only, after `--no-merged` and before the `MAX_TIP_ARG_BYTES` check.
- **A missing head must not break the read (V12).** Pass `--ignore-missing` to `log`, on later pages too, when detached heads are among the tips. In the `independentTips` fallback, leave prunable worktrees' heads out, since `merge-base` fails on a missing object.
- Put worktree identity (path, sha, branch, locked, prunable) in the snapshot signature so adding, moving or removing one refreshes the graph, and so `options.known` covers it. The snapshot is shared by linked worktrees, so which one is current is decided when drawing.
- The signature's `v1` becomes `v2`, so cached graphs from before the change aren't reused. It is the input of phase 2's short key.
- The merge menu's `sources` filter must not treat a worktree as a branch to merge.
- Watching relies on phase 2's filter: a `HEAD` below `worktrees/` is refs and meta. Check the linked worktree case, where that folder is in the shared directory.
- **Cost (V14).** One extra `git worktree list` per refresh, about 27 ms, in the same round as `readRefs` and `readHead`: an unchanged refresh becomes 3 processes, still 1 round. Set `HISTORY_PROCS` to 3 so the cap of 4 processes a second holds, and hand the list to `loadWorktrees` instead of reading it twice for one event.

Files: `history.js` and its contract header, `ui/history-view.js`, `ui/app.js`, `ui/cache.js`, `test/stubs/ui/fake-history.mjs`. Tests in `history.test.js`, `history-reads.test.js`, `worktrees.test.js` and `ui-history.test.js`: a commit only on a detached worktree appears, branch chips change icon, switching a branch in another worktree updates the chips, and a missing worktree, with and without its commit, doesn't break the read.

Target: an unchanged refresh under 80 ms with 3 processes in 1 round; a changed one under 600 ms on large.

---

## Phase 7: publish, force push and pull choice

- **Publish.** Without an upstream, the button becomes **Publish** and runs `git push -u <remote> HEAD:refs/heads/<branch>`, refusing if the branch on screen moved. With several remotes, ask which.
- **An upstream with another name (V9)**, such as `feature` tracking `origin/main`, also gets Publish, to a branch of its own name. Pushing to the other name is a separate, explicit choice that names it. An upstream on remote `.` is a local branch and can't be pushed to.
- **Force push.** Offered after a rejected push, or when the branch and its upstream have diverged. Always `--force-with-lease=<ref>:<oid>` with the remote commit that was on screen. The bare form trusts the remote-tracking ref, which a background fetch moves. The dialog lists the remote commits that would be lost.
- **Pull.** When fast-forward isn't possible, ask: merge, rebase or cancel. The choice is remembered per repository. A merge passes `--no-edit`. Conflicts go to the phase 4 popup.
- **Queue.** `runRemote` only uses the controller's queue. Move it to a write function that returns `{ ok, code, message, changes }`, like the other writes. Pull runs on the Git-directory queue. Push and fetch take it only for their checks: with phase 1's timeout, a slow pre-push hook would otherwise hold up staging for ten minutes.
- **Progress.** Show elapsed time and a spinner. Cancelling needs a process the mod can stop, which `exec` doesn't give. Look at running it through `hc run`, as in phase 5.

Tests run against a local bare remote: no upstream, two remotes, an upstream with another name, divergence, a lease broken by someone else's push, staging during a slow push, and a pull that conflicts.

---

## Phase 8: branches, tags and remotes

A **Branches** popup opened from the branch badge in the header, searchable, grouped into local, remote and tags.

- **Checkout** a local branch (`switch`), a remote one as tracking (`switch --track`), or a new one (`switch -c`). Also "Checkout branch" in the History row menu, and "Switch to it" in the New branch dialog.
- A new branch from a remote one of another name passes `--no-track`, so it doesn't track `origin/main` by accident (V9).
- A branch that is checked out in another worktree can't be switched to: Git refuses. Offer **Open that worktree** instead. Phase 6 supplies the data.
- When local changes block the switch, offer Stash and switch, or Cancel.
- Rename, delete (with an unmerged warning), set upstream, fast-forward a branch that isn't checked out.
- Rebase the current branch onto another. Conflicts go to the phase 4 popup.
- Annotated and signed tags, delete tag, push tag.
- Add, edit, rename and remove remotes. Fetch with prune.
- Deleting anything on a remote always asks, and names the remote.

Commands that run checkout or rebase hooks take phase 1's timeout. Test each action in real repositories, against a local bare remote where one is involved.

---

## Phase 9: history search and commit actions

**Search.** A field in the History toolbar, focused with `/`: message, author, SHA, path, and content (`-S`, `-G`). Run it in Git, since the list is paged. Results are a flat list without lanes, paged, and dropped when the query changes. Scope gains picking one or more branches.

- Run content search on Enter only. `exec` can't be cancelled, so run one search at a time, keep the 30 s default timeout and say when it was reached.
- Pass the query joined to its option (`-S<text>`, `--grep=<text>`) so it can't be read as an option, and paths as literal pathspecs after `--`.

**Commit actions** in the row menu and drawer: copy SHA, subject or message; open on the host (GitHub, GitLab); restore a file from this commit; save as patch; create worktree here.

**Several commits.** Ctrl-click currently builds a two-commit comparison. Extend the selection so cherry-pick and revert accept several commits, in the right order.

**Diffs.** Ignore whitespace, more context, find in diff, copy selected lines, then side by side. Line staging is off while whitespace is ignored, since its patch must match the file.

**Keyboard.** The History row menu by keyboard, as Changes already has.

---

## Phase 10: undo and reflog

- **Undo** for the last Gitstave action where it is safe (commit, amend, merge, reset, rebase, branch delete, stash drop). Record HEAD, branch and ref values before each write, and refuse if anything moved since.
- Undo restores commits and refs only. Uncommitted work lost to a hard reset is not in the reflog, and the button must not suggest otherwise.
- Never undo something already pushed without the force push dialog (phase 7).
- A **Reflog** view for HEAD and branches: create a branch here, or reset to here.
- Dropped stashes: keep the object id so Undo can `stash store` it again.

---

## Phase 11: commit menu and Shift to push

```text
                                   ┌──────────────────────────────┐
                                   │ Amend last commit            │
                                   │ Commit all changes (7)       │
                                   │ Commit & push          Shift │
                                   │ ──────────────────────────── │
                                   │ Skip hooks, this commit      │
                                   │ Sign off                     │
                                   │ ──────────────────────────── │
                                   │ Recent messages            ▸ │
                                   └──────────────────────────────┘
 hint or error          [Amend ×]   [ Amend commit         ] [ ^ ]
```

### The split button and menu (11a)

- The arrow is a fixed 26 px beside the commit button, and the menu opens upward. It is drawn inside Gitstave, after the body.
- **Choosing a mode never runs it.** It changes the main button, and the person still presses that. Modes reset after a successful commit and on a repository or worktree switch, as Amend does today.
- **The main button says what it will do**: `Commit 3 files`, `Amend commit`, `Commit all 7 files`, `Commit & push`.
- An active mode, and Skip hooks, shows a chip with an × beside the button. This replaces the Amend checkbox, which moves into the menu.
- The arrow opens even when Commit is disabled, since Amend works with nothing staged and Commit all needs only unstaged files. An unavailable item is dimmed and says why.

| Item | Behavior |
|---|---|
| Amend last commit | As today, message prefill included. Warns when HEAD is already on the upstream |
| Commit all changes | Stages every row that was on screen, then commits, in one queued write. The menu shows the count and says when untracked files are included. If the commit fails, the files stay staged and the message says so |
| Skip hooks | `--no-verify`, one commit only, never remembered. Pre-push hooks still run |
| Sign off | `--signoff`, remembered per repository |
| Recent messages | The last messages on this branch. Picking one fills the form, and asks before replacing typed text |

### Shift to push (11b)

Holding Shift turns the commit button into **Commit & push**, and releasing it turns it back. Shift-click commits, then pushes. The menu item arms the same mode for one commit, so it can be found, and used without the keyboard.

**What runs is what the button showed.** The click carries its own modifiers. If they don't match the label on screen, the click runs nothing and only corrects the label, so a missed key event can never push, or skip a push, silently. Keyboard activation arrives as a click too and follows the same rule. In the menu-armed mode the label is fixed and Shift changes nothing.

Keeping the label right:

- `on_modifiers_changed` goes on the view's root. It travels the keyboard focus path, so it is silent while a terminal has focus. `on_mouse_move` over the button carries modifiers too and covers that case.
- Shift is also how capitals are typed. While a text field has focus, Shift changes the label only when the pointer is over the button. Otherwise it works anywhere in Changes.
- A Shift release is lost when the window loses focus (Alt-Tab). Clear the state when `window()?.active` is false, when the view changes, and when a dialog or menu opens.
- Redraw only when the label changes: each `cx.notify()` redraws the whole window.
- The button reserves the width of its longest label, so it doesn't resize or move under the pointer.
- Submitting from the description field never pushes through Shift. It pushes only in the menu-armed mode, whose label is already on the button.

When pushing isn't possible, Shift shows `Commit & push` disabled, with the reason in the hint. It never falls back to a plain commit:

- no branch (detached HEAD), or a remote action is running;
- no upstream ("Publish the branch first"), until phase 7 lets this button publish;
- **the upstream has another name, is a local branch, or is not where Push would go** (`branch.<name>.pushRemote`, `remote.pushDefault`, a `remote.<name>.push` refspec) (V9). The hint names both. Checked again inside the queue;
- behind the upstream as last fetched ("Pull first");
- Amend is on and HEAD is already on the upstream, which needs phase 7's force push. Amending an unpushed commit can push.

The hint names the target and what else goes along: "Pushes to origin/main, with 2 earlier commits".

**Git layer.** A write function returning `{ ok, code, message, changes }`. Branch, upstream and HEAD must be the ones on screen. The commit runs on the Git-directory queue. After it, re-read HEAD, check `isCurrent` again, and push that exact commit to the exact upstream branch: `git push <remote> <oid>:refs/heads/<branch>`. This ignores `push.default` and can't pick up a commit made meanwhile. The push follows phase 7's rule and doesn't hold the queue.

**A failed push keeps the commit.** The form clears and the message reads "Committed. Push failed: …" with a Retry push button. It has its own code, `push-failed`, so the controller doesn't treat it as a failed commit. A push whose result is unknown (timeout) says so and fetches.

### Later (11c)

- **Commit to a new branch…**: `git switch -c`, then commit. The index carries over. Useful on noticing you are on `master`. With phase 8.
- **Publish from Commit & push**, and force push after an amend. With phase 7.
- **Fixup into a commit…**: pick from recent commits, then `git commit --fixup=<oid>`.
- **Write message with agent**: the agent reads the staged diff and fills the form. It never commits or overwrites typed text, and its message is dropped if the index changes meanwhile. After phase 5's launch code.

Left out: empty commits, author and date overrides, and tagging (phase 8).

Files: `changes.js`, `ui/app.js`, `ui/changes-view.js`, `ui/chrome.js`, and an icon. Builder methods used for the first time need support in `builder.mjs`.

Tests: in `actions.test.mjs`, each option, commit all with a failing hook, a push to a local bare remote, a rejected push keeping the commit, an upstream with another name and a `pushRemote` refused, and a branch or HEAD that moved before or between the two steps. In a new `test/ui-commit.test.js`, the menu with Commit disabled, modes resetting, Shift pressed and released, Shift while typing with the pointer on and off the button, click and label disagreeing, a lost release, and every disabled reason.

---

## Phase 12: backlog

In rough order of value:

- Blame, and the history of selected lines.
- Built-in interactive rebase: reorder, squash, fixup, reword, drop. Today it opens `git rebase -i` in a terminal tab.
- Commit message template, and autosquash for the fixups from phase 11.
- **Agent help beyond conflicts**, once phase 5 exists: review staged changes, fix a failing hook. (Writing a commit message is in phase 11.) They can share the launch code, but a locked tab only makes sense for work that writes.
- Stash: pop, rename, branch from stash, restore one file.
- Image diffs, submodules, LFS.
- Pull requests and CI status.
- Repositories on other machines. `exec` and `readTextFile` support `on`; writing patch files and watching folders do not.
- `git init` and clone.

---

## Spikes

These could not be checked outside a running mod. `herdr-app check` doesn't help: it ended before async host calls settled. Use a throwaway mod.

| # | Question | Needed by |
|---|---|---|
| 1 | Do labels in `terminals()` inside a mod match `hc get`, which does return them? | 5 |
| 2 | Does a terminal labelled with a new tab id appear without taking focus, and how is its tab named? | 5 |
| 3 | Does the turn counter advance at the end of a turn for both Claude Code and Codex? | 5 |
| 4 | What does each agent report while showing a folder trust prompt? | 5 |
| 5 | `hc run` on macOS with the core started from the Dock: is PATH complete? | 5 |
| 6 | Is a `setShared` in one Gitstave copy visible to another's `shared` at once? | 5 |
| 7 | When `exec` times out, is the process killed, and are its children? | 1 (wording only) |
| 8 | Does `on_modifiers_changed` on the root fire while a text field inside it has focus? | 11b |
| 9 | Does `on_mouse_move` report Shift while a terminal has focus? | 11b |

### Results (2026-11-30, Windows, Herdr core 0.1.22, throwaway mod in an isolated app home and core session)

- **1:** yes. `terminals()` inside a mod returns `labels` as plain data, the same as `hc get`, plus `status`, `report`, `turn`, `state` and `argv`.
- **2:** yes. `hc run --label herdr.space=… --label herdr.tab=<unknown id>` makes a new tab with that id; the shown tab and focus stay. The tab is unnamed, so it shows its number. The task argument arrived unchanged with spaces, `# Gitstave improvements plan

Written 2026-11-30 against `b302bc9`. Combines `PLAN.md` (features) and `performance-plan.md`, after checking both against the code, the test suites, the benchmark results, Herdr's API and real Git repositories. Where this file differs from them, this one is right.

Phase numbers here are new. Sizes are relative: S is one sitting, M a few, L is a feature of its own.

| # | Phase | Size | Depends on | Was |
|---|---|---|---|---|
| – | [Done: performance](#done-performance) | | | performance 0 to 4 |
| 1 | [Fixes](#phase-1-fixes) | S | | feature 0, plus new |
| 2 | [Watch, render and cache](#phase-2-watch-render-and-cache) | M | | performance 5, plus new |
| 3 | [Continue, skip and abort](#phase-3-continue-skip-and-abort) | M | 1 | feature 1 |
| 4 | [Conflict popup and manual mode](#phase-4-conflict-popup-and-manual-mode) | L | 3 | feature 2 |
| 5 | [Agent resolution](#phase-5-agent-resolution) | L | 3, the popup from 4 | feature 3 |
| 6 | [Worktrees in the graph](#phase-6-worktrees-in-the-graph) | M | 2 (items 1 and 4) | feature 4 |
| 7 | [Publish, force push and pull choice](#phase-7-publish-force-push-and-pull-choice) | M | 1; 4 for pull conflicts | feature 5 |
| 8 | [Branches, tags and remotes](#phase-8-branches-tags-and-remotes) | L | 6 | feature 6 |
| 9 | [History search and commit actions](#phase-9-history-search-and-commit-actions) | M | | feature 7 |
| 10 | [Undo and reflog](#phase-10-undo-and-reflog) | M | 7, 8 | feature 8 |
| 11 | [Commit menu and Shift to push](#phase-11-commit-menu-and-shift-to-push) | M | 1; parts wait for 5, 7, 8 | feature 9 |
| 12 | [Backlog](#phase-12-backlog) | | | feature 10 |

**Order.** Performance goes first, as decided, and only phase 2 is left of it. Then 3, the popup with ours/theirs (4a) and 5 is the shortest way to agent resolution; 4b can follow later. 6 and 9 are independent of the conflict work, and 11a and 11b can follow phase 1 directly. Run the [spikes](#spikes) for 5 and 11b before writing their code.

Every phase ends with the "Finishing a change" steps in `AGENTS.md`. Phases 2 and 6, and anything else that touches reads or render, also run the [benchmark check](#verification).

---

## Validation

### What was wrong or missing

| # | Finding | Evidence | Fixed in |
|---|---|---|---|
| V1 | `-c core.editor=true` does not stop an editor when `GIT_EDITOR` is set. `exec` uses the person's environment and takes no `env` | Reproduced: `merge --continue` exits 1 | 3 |
| V2 | `detectOperation` tests merge before rebase. A `rebase --rebase-merges` that stops in a merge has both, so Abort would run `merge --abort`, which leaves the rebase running without the merge | Reproduced | 1 |
| V3 | A cherry-pick sequence whose conflict was committed by hand keeps only `sequencer/`. Gitstave sees no operation, although Git says one is in progress | Reproduced | 1 |
| V4 | `git checkout -m` cannot undo a modify/delete or rename conflict, or any resolution that deleted the file | Reproduced for `UD`, `DD`, `UA`, `AU`: "does not have all necessary versions", or no such path | 4a |
| V5 | Conflicts without an operation are not always from a stash. `merge --squash` and `cherry-pick -n` leave the same shape | Reproduced | 3 |
| V6 | The agent result table has no row for an agent that continues into a *later* step: the operation is still active | By reading | 5 |
| V7 | "Write the claim, then re-read it" does not stop two copies from launching: each may read back its own value before the other writes | By reading | 5 |
| V8 | `setShared` re-renders every mod, and shared values are persisted | Host API | 4, 5 |
| V9 | Pushing to the upstream is not what Push does. A `feature` branch made from `origin/main` tracks `origin/main`: plain `git push` refuses, but Commit & push would push to `main` | Reproduced the tracking and the refusal | 7, 8, 11b |
| V10 | `runRemote` has a 120 s timeout, and pre-push hooks run there too | By reading `git.js` | 1 |
| V11 | Treating a bisect as an operation would block commits, which Git allows during one | Reproduced | 3 |
| V12 | One missing object makes the whole `git log` fail, so a pruned detached worktree could empty the graph. `--ignore-missing` avoids it without another process | Reproduced | 6 |
| V13 | `watch.js` treats everything under `worktrees/` as a ref and meta change, including another worktree's `index`. A linked worktree even does it for its own. Each wakes History, Changes and worktrees | By reading; not measured | 2 |
| V14 | The graph's `git worktree list` raises an unchanged History read from 2 processes to 3; the pacing constant and the target were not adjusted | By reading `HISTORY_PROCS` | 6 |
| V15 | `diff --check` does not look inside files Git treats as binary | Reproduced | 3 |
| V16 | `git am --continue` with nothing staged also needs Skip, and exits 128, not 1 | Reproduced | 3 |

### What held up

- **Tests.** 171 Git-backed, 91 UI and 11 pure tests pass, and `herdr-app check .` passes. The installed copy's scripts and icons are identical to this checkout.
- **State files outside home.** The open "check first" of performance phase 2 is settled: the installed copy reports no operation for repositories on `D:`. A refused read counts as present, so it would have shown one.
- **Host API.** Present as assumed: the `hc run` options, `hc send`, `knownAgents`, `tab.new {argv, task, folder, focus}`, `spin`, `on_modifiers_changed`, and modifiers on click and mouse move. `exec` rejects on timeout, capped at 600 s.
- **Git behavior.** Rechecked: the empty cherry-pick exiting 1, markers found in staged and unstaged files (also with `-text` and `-whitespace`), `checkout -m` on `AA`, resolve-undo data, and the refusal to commit with unmerged files.
- **Already fixed:** the NUL check in `stashes.js` (feature phase 0, item 2; B4).

Not rechecked, taken from `PLAN.md`: `git apply` on unmerged and CRLF files, side order in a rebase, stash conflicts leaving no operation, resolve-undo surviving the commit, pushing an exact commit, and launching with labels through `hc`.

---

## Done: performance

Performance phases 0 to 4 and bugs B1 to B4 are in `b302bc9`. Numbers are from `bench/results/baseline.json` and `after-p4.json`; the second was recorded on `c81b979`, whose content is the same.

| Scenario | Before | After | Target |
|---|---|---|---|
| Enter History, nothing moved (large) | not read | 68 ms, 2 processes | under 80 ms, 2 |
| History snapshot that changed (large) | 4.0 s, 14 processes | 537 ms, 4 | under 600 ms |
| Open the large repository, cold | 3.6 s, 26 processes | 671 ms, 7 | under 1 s, 8 |
| Idle Changes with a diff open | 13 processes every 10 s | 2 every 20 s | 3 or fewer |
| Idle History, healthy watch | 11 to 21 processes every 10 s | 0 | 0 |
| Stage one file | 17 processes | 4 | 5 |
| `readChanges`, 30 to 3,000 files | 7 processes | 1, within 5 ms of `git status` | within 10 ms |
| A build writing files | 30 to 44 processes/s | 2/s | under 4/s |
| First render of a 400-line diff | 33 to 58 ms | 9 ms | under 20 ms |
| Coloring 1,200-character lines | interrupted | 11 ms | `ok` |
| Staged fingerprint | interrupted at 6,000 files | 3 ms at 9,000 | works |
| Hold Down through 20 commits | 24 processes | 3 (one commit) | one load |
| Commits listed after a commit elsewhere | 600 → 100 | 600 → 600 | kept |

**Counts are exact, times are not.** The baseline ran on a busier machine: a bare `git --version` was 27 to 55% faster in the later run. Record a new baseline before phase 2.

Deliberately not done:

- **Remembering ignored folders.** Backoff alone meets the target.
- **Skipping the diff reread by file size and time.** The host has no cheap stat, so the poll rereads it every 20 s.
- **`git commit-graph write`.** Reads must not write under `.git`. The README could suggest it for very large repositories.
- **Dropping `--date-order`.** It changes the order of the rows.
- **Buffering log pages.** Only if paging still feels slow.

Still open: comparing the footer's read times in the live app on an idle machine.

### Rules that stay in force

- **The runtime is QuickJS, without a JIT.** Render is interrupted after about 50 ms, init and tasks after about 500 ms, and tasks run in the same turn share that. An interrupt skips `catch` and `finally`, so a flag must never depend on them alone.
- **Every `cx.notify()` redraws the whole Herdr window.**
- **A bare `git` process costs 25 to 55 ms.** New reads count processes and sequential rounds first.
- **Folder watches include Git-ignored folders** on Windows and macOS.
- **No new per-refresh process without a reason written here.** Phase 6 adds one. Reads used only during a conflict (phase 4) don't run otherwise.

---

## Phase 1: fixes

1. **Long hooks time out.** Commit (`changes.js:1083`) and `writeCommitAction` pass no timeout and get 30 s; `runRemote` passes 120 s, and push runs pre-push hooks (V10). Pass 600,000 ms, the host's maximum, to all of them and to any later command that can run hooks.
   - A rejection means *unknown*, not failed. Re-read the repository before reporting: the commit may have been made, and Git may still be running ([spike 7](#spikes)). For a push, fetch and compare.
   - Report it with its own code, `unknown`, so no caller retries it by itself.
2. **Operation precedence (V2).** Test rebase first, then merge, cherry-pick, revert and am.
3. **Sequencer without a HEAD file (V3).** When nothing else is found, read `sequencer/todo`. Its first command, `pick` or `revert`, names the operation. One more `readTextFile`, no process.

Tests: a slow pre-commit and a slow pre-push hook pass the longer timeout to the host; a rejected commit that was made is not reported as failed; a `--rebase-merges` stop is a rebase; a hand-committed sequence step is still a cherry-pick or a revert.

---

## Phase 2: watch, render and cache

1. **Filter `worktrees/` events (V13).** In `dispatch`, look at the path below a worktree's entry:
   - `HEAD`: refs and meta. `gitdir`, `locked`, or the entry itself appearing or going: meta and refs.
   - Anything else (`index`, `logs/`, operation files): nothing. A linked worktree's own folder is watched separately as `git`.
   - If the platform reports only the `worktrees` folder, refresh both.
   - Check on Windows and macOS that replacing `HEAD` through `HEAD.lock` reports the final name.

   This matters most with several agents in sibling worktrees, where each `git add` can otherwise wake three reads.
2. **Cache the Changes rows (F9).** Build the tree once per entries, query and collapsed folders, and compute the header's selected state on top. Cache `selectedChangeEntries` too, and use `changes.diff.width`, which exists and which the view ignores. Now: `changeRows` 23 ms and rendering Changes 24 ms (worst 32 ms) at 2,500 files.
3. **Write the changes cache less (F11).** Skip `putChanges` when the fingerprint is unchanged; `refreshChanges` still calls it in that branch. Keep the selection current through `patchChanges`. Store entries once instead of three times (`entries`, `groups`, `conflicts`). Check the entry count before serializing something that cannot fit. Now: 22 ms and 1.36 MB at 1,500 files, which is over the 900,000 cap and dropped.
4. **Short history keys (F11).** The signature is 61 KB at 1,000 refs and 310 KB at 5,000, and it is the key of the history map and part of the persisted `latest` map. Derive a short key once per snapshot, and compare the full signature before trusting a hit. Change the `v2` storage prefix so old entries are ignored. Now: `putHistory` 15 ms at 1,000 refs and 66 ms at 5,000.
5. **Cap drawn lanes (F12).** Draw at most about 40 lanes, with a mark that more exist, and merge the straight segments of a lane. The cap is for drawing only; the lane layout stays complete, and a commit beyond it still shows a dot at the edge. Now: 26 ms at 60 lanes; 72 ms and **interrupted** at 200.

Tests: a sibling's index write wakes nothing and its HEAD change wakes refs and meta, from the main and from a linked checkout; rows rebuilt on entries, query and collapse but not on selection; no write on an unchanged refresh, with the selection still kept; a key collision is not trusted; commits beyond the lane cap.

Target: 2,500 changed files render under 15 ms; no `putChanges` on an unchanged refresh; 200 lanes survive a render; no Git processes for a sibling's `git add`.

---

## Phase 3: continue, skip and abort

Today Gitstave detects an operation and blocks committing until it is finished, but offers no way to finish it.

**UI.** A bar at the top of Changes while an operation is active:

```text
⚠ Rebase in progress · step 3 of 7 · 2 conflicts      [Continue] [Skip] [Abort…]
```

- Continue is disabled while conflicts remain. The bar says how many.
- Skip appears only for rebase, cherry-pick, revert and am. It asks first when there are local changes, since it discards this step's work.
- Abort asks first, and says what it throws away.
- Rebase progress comes from `rebase-merge/msgnum` and `rebase-merge/end` (`rebase-apply/next` and `last` for the apply backend and am), through `readTextFile`.
- A rebase can also stop without conflicts (`edit`, `break`, a failed `exec`). With staged changes after `edit`, Continue amends that commit (verified), so the bar says so.

**Git layer.** New `writeOperation(repo, reviewed, "continue" | "skip" | "abort", isCurrent)`, on the same queue and with the same staleness rules as the other writes, and phase 1's timeout. It also refuses when the operation differs from the one on screen.

- **No editor (V1).** Run continue through a fixed alias, the way `gitstave-check-ignore` already works: `git -c alias.gitstave-continue='!GIT_EDITOR=true git merge --continue' gitstave-continue`. One constant per operation, with nothing from the repository in it. Verified for merge with `GIT_EDITOR` set to a failing command; test every operation. Skip can stop at a next step, so it runs the same way.
- **Nothing left to commit.** A cherry-pick resolved down to nothing exits 1, and am exits 128 (V16), both asking for skip. Report `empty` so the bar can offer Skip.
- A rebase that stops at its next commit is a new conflict, not a failure. Report `conflict`. Decide from the re-read repository and not from the exit code, since a rebase stops for other reasons too.
- Before continuing, look for leftover markers with `diff --check` and `diff --cached --check`, keeping only "leftover conflict marker" lines (the command also reports whitespace). If any remain, ask with the file names. Git itself accepts markers once a file is staged. List conflicted files Git treats as binary as "not checked" (V15).

**Bisect (V11).** Detect it from `BISECT_LOG`, but keep it out of `operation`, which blocks commits, stashing and commit actions. It becomes `bisect: true`, shown in the bar with a Reset button. A merge during a bisect shows both.

**Conflicts without an operation (V5).** `stash apply`, `merge --squash` and `cherry-pick -n` leave unmerged files and nothing to continue or abort. The bar says "2 conflicted files" and has no buttons. Only when Gitstave's own stash apply caused them does it name the stash, and say that it is kept.

Files: `changes.js` and its contract header, `ui/app.js`, `ui/changes-view.js`. Tests: each operation continued, skipped and aborted in real repositories, with `GIT_EDITOR` set to a command that fails; a multi-step rebase; a `--rebase-merges` stop aborted whole; the empty cherry-pick and am; an `edit` stop; markers left in a staged file; a commit during a bisect; a squash conflict; a stale operation refused.

---

## Phase 4: conflict popup and manual mode

### The popup

```text
┌ Merge stopped on conflicts ──────────────────────────┐
│ 4 files need a decision.                             │
│                                                      │
│  (•) Let an agent resolve them    [ Claude Code ▾ ]  │
│  ( ) Resolve them manually                           │
│                                                      │
│  [Abort merge…]              [Decide later] [Start]  │
└──────────────────────────────────────────────────────┘
```

- The agent choice is preselected, and the dropdown remembers the last pick. With no agent installed, or until phase 5 exists, that row is disabled and Manual is selected.
- It is drawn inside Gitstave like its other dialogs, so it paints last in `render`.
- Escape means "Decide later": Changes stays unlocked, and the phase 3 bar gains a **Resolve…** button that reopens the popup.
- Conflicts without an operation (V5) have no Abort button.

**When it opens: once per operation.**

- Right after a Gitstave action stops on conflicts (merge, cherry-pick, revert, rebase step, pull, stash apply), or when conflicts appear from outside, the first time Gitstave is visible and sees them.
- Once answered or dismissed, it never reopens by itself for that operation. Resolve… in the bar is the way back.
- Later steps of the same rebase or cherry-pick sequence don't ask again. They reuse the choice: manual mode locks again, the agent gets the next step (phase 5), and Decide later stays with the bar.
- An operation is identified by Git directory, kind and starting point: `rebase-merge/orig-head` (`rebase-apply/orig-head`), HEAD with `MERGE_HEAD`, or the sequencer's starting HEAD. A lone cherry-pick or revert uses HEAD and its commit. Conflicts without an operation use HEAD and the conflicted paths as first seen: resolving one of them must not look like a new conflict.
- The answer is kept in `shared("gitstave.prompted")`, so a second Gitstave copy, a reload or a restart doesn't ask again. Drop the entry when the operation ends, so the same merge tried again does ask. Write it only when it changes (V8).
- It also opens when an agent already works in that worktree, since the conflict may come from that agent's own merge. The popup then adds "Codex is working in this folder" and makes Decide later the primary button, so a second agent isn't started on the same files by reflex.

### Manual mode (4a)

Changes locks to the conflict workspace. The normal groups, stage buttons and commit form are hidden until the conflicts are resolved or the operation is aborted.

```text
Resolving merge · 2 of 4 resolved         [Hand to agent ▾] [Abort…]
┌ Files ──────────────┬ src/app.js ─────────────────────────────────┐
│ ! src/app.js        │ [Use main] [Use topic] [Open] [Merge tool]  │
│ ! README.md         │                                             │
│ ✓ src/git.js   undo │   ...                                       │
│ ✓ old.js       undo │                           [Mark resolved]   │
└─────────────────────┴─────────────────────────────────────────────┘
```

- **The lock covers this worktree's writes**, not reading: History, Stashes and the worktree switcher still open. Row actions there are disabled with the reason.
- **There is always a way out.** Without an operation there is nothing to abort, so the Abort button becomes Leave, which does what Decide later does.
- **Labels name the sides.** Git swaps "ours" and "theirs" in a rebase: stage 2 is the branch being rebased onto, and stage 3 is your commit. The buttons show branch or commit names and never the words ours and theirs.
- **Deleted on one side** (`UD`, `DU`): the choices are Keep file and Delete file. `checkout --theirs` fails on these, so run `git add` or `git rm` according to which stage exists. Cover all seven unmerged codes. A conflicted submodule is listed but left to the terminal.
- **Resolved files come from Git.** `git ls-files --resolve-undo -z` lists them however they were staged, so restarts, terminals and agents all count. It survives the final commit, so read it only while a conflict is active, and only for paths in this conflict's set.
- **Undo** reopens a resolved file. It overwrites the file, so it asks first.
  - `checkout -m` works only when both sides have the file (V4). Use one path for every code: take the modes and ids from `ls-files --resolve-undo`, drop stage 0 and put the stages back with `update-index -z --index-info`, then write the file. Use `checkout -m` when both sides exist and `checkout-index -f --stage=2` (or 3) when one does. With only stage 1 (`DD`) there is no file to write.
  - `--index-info` reads stdin, which `exec` lacks. A fixed alias pipes the records in from positional arguments, like `gitstave-check-ignore`. Verified for `UD`, resolved with both `git rm` and `git add`, on a path with a space and brackets.
  - Offer Undo only for paths that still have resolve-undo data.
- **Mark resolved** runs `git add` or `git rm`, and warns about leftover markers.
- When the last file is resolved, the workspace shows the staged result for review, with Continue as the primary button (none without an operation).

### Per-block resolver (4b)

Parse the conflict markers of the worktree file into blocks. Each block offers Use A, Use B, Both (A then B), Both (B then A). Show the base side when the file has one (`diff3`, `zdiff3`).

- Write through a patch file and `git apply` to the worktree. `exec` has no stdin and only `.patches` is writable. Apply works on an unmerged path, leaves it unmerged, keeps CRLF, and refuses when the file changed, which is the staleness check.
- Parse only complete marker sequences. Fall back to whole-file actions for nested, partial or custom-size markers, binary files, and anything over the existing diff caps.
- Slice the parsing and coloring with a deadline, like `decorateDiffRows`, and drain it in short turns, like `decoTurn`.
- Arbitrary editing stays in the editor (Open, Merge tool).

Files: new `conflicts.js` (reads and writes), new `ui/conflict-view.js`, `ui/app.js`. Tests: new `test/conflicts.test.mjs` for all unmerged codes resolved and undone, rebase side names, resolve-undo and CRLF; new `test/ui-conflicts.test.js` for the popup opening once per operation (across refreshes, copies, restarts and rebase steps, and again for a retried merge), the note about a working agent, the lock, leaving it without an operation, and Hand to agent.

---

## Phase 5: agent resolution

### What the person sees

Pressing Start launches the agent in a background tab and locks Changes. The Changes tab label gets a spinner, visible from every view, and the tab's body becomes:

```text
                    ◠
     Claude Code is resolving conflicts
        2 of 4 files resolved · 1m 12s
      [Open agent]  [Stop]  [Take over]
```

- Progress is live: the folder watch already fires when the agent stages a file. Elapsed time redraws at most once a second, and only while visible.
- The spinner is `svg(...).spin(900)`, which runs natively without renders. It needs a new `icons/loader.svg`.
- If the agent is blocked, the spinner becomes an amber **Needs you** in the tab label and the card. Open agent becomes the primary button.
- **Open agent** focuses its terminal. **Stop** interrupts it (`hc interrupt`) and keeps the lock. **Take over** interrupts it and opens manual mode; it must confirm the agent stopped before unlocking.

### Choosing the agent

The dropdown lists every installed agent from `knownAgents()`, Claude Code and Codex first. It already knows the icons, names and how each starts, including the person's overrides in `programs.json`. In particular, Codex must start with `--no-daemon`, so a hard-coded `codex` would be wrong. `knownAgents` rejects when its check fails: show that with a retry, not an empty list.

Permission modes stay the person's own. Gitstave never adds flags that skip permission prompts.

### Starting it

Start with `hc run` rather than by typing into a shell:

```text
hc run --bg --json --no-parent --no-notify --cwd <root>
       --label gitstave.job=<token> --label herdr.space=<space> --label herdr.tab=<new id>
       -- <agent.run...> "<task>"
```

- It returns the terminal's address, so the lock follows that exact agent.
- The agent is the terminal's own program. When it exits, the terminal finishes, which unlocks the tab. In a `tab.new` shell, Windows does not clear the status when the agent exits, so the lock could stick.
- The task is an argument, never shell text. Checked for `PLAN.md` on Windows with quotes, `$`, `%`, `&` and `;`.

If the agent can't start this way (a shell function, or a PATH the core doesn't have), fall back to `tab.new {argv, task, folder, focus: false}` and find the new terminal by comparing `terminals()` before and after. If that is ambiguous, don't lock: say so and show Open agent.

### The task

One line, without quotes or line breaks, since some agents start through batch shims on Windows:

> Resolve conflicts on this repo. A git merge is in progress in this folder. Resolve every conflicted file, keeping the intent of both sides, and stage each one with git add or git rm. Do not commit, do not continue, skip or abort the operation, and do not push, reset, stash or switch branches. Ask me if a choice is unclear. When done, say what you chose for each file.

- Only the operation name varies, with a fixed sentence when there is no operation. File names, branch names and commit messages stay out, because they come from the repository and could carry instructions.
- `settings.agent.task` in `mod.json` replaces the text.
- **The agent only resolves and stages. It never commits or continues the operation; the person does.** That leaves a review step before anything is committed, and it works the same for every operation. There is no setting to let it finish alone.

### Knowing when it is done

The agent's status says when to look. Git says what happened.

Status comes from `terminals()`, which carries each agent's own report (`working`, `blocked`, `done`, `idle`), its turn count and whether it is live. A freshly started agent is `idle` with turn 0, so idle counts as finished only once the turn has advanced. `done` becomes `idle` when someone looks at the tab, so treat the two alike. An agent whose own sub-agents still work is not finished.

When it stops or exits, re-read the repository and take the **first** row that matches:

| Repository state | Result |
|---|---|
| A different operation is active, or the branch changed outside a rebase | Unlock, warn, and show what is there |
| Same operation, but HEAD or the step moved (`msgnum`, `sequencer/todo`), conflicts or not (V6) | It continued despite the task. Unlock and warn, with the new commits for review |
| Conflicts remain | "Stopped with 2 files left": Ask it to go on (`hc send --if idle`), Open agent, Take over |
| No conflicts, but markers left in files | Unlock, list those files, offer manual mode |
| Operation active, no conflicts, no markers | **Ready to review.** Unlock, show the staged result, Continue is primary |
| HEAD moved, and no operation is active | It committed despite the task. Unlock and warn, with a link to the commit for review |
| The job had no operation, HEAD did not move | Unlock. There is nothing to continue |
| Operation gone, HEAD back where it started | It aborted. Unlock and say so |

"Back where it started" is the HEAD before the operation; for a rebase that is `orig-head`, not the HEAD at launch.

Also compare the changed paths with those from before the start, and list any the agent touched outside the conflict. A file that was already modified won't show up, so word it as "also changed", not as a guarantee.

When the person presses Continue and the next step conflicts, the same agent gets a new task without another popup: `hc send --if idle` to its terminal if it is still live, otherwise a fresh start. The lock returns, and each step still ends in a review.

### The lock

- The job is plain data in `shared("gitstave.jobs")`, keyed by Git directory: token, address, agent, operation, starting HEAD, HEAD and step at launch, conflict paths, start time and state. Every open Gitstave copy sees it, and it survives a hot reload or restart.
- **Write it only when the state changes (V8).** Progress and elapsed time are computed, never stored. A writer re-reads the whole value and changes one key in the same turn, so jobs of other worktrees aren't lost.
- States: `starting`, `working`, `blocked`, `review`, `failed`, `cancelled`.
- **One launch per claim (V7).** Read and set the claim in one synchronous turn, and refuse when a live one exists. If [spike 6](#spikes) shows that copies don't see each other's values at once, use an exclusive file in a granted folder instead: `writeTextFile(path, text, null)` only creates. A claim stuck in `starting` with no matching terminal can be replaced after 60 s, after asking.
- On startup, match the job to a live terminal by address **and** label. Without a match, evaluate the repository as if the agent had exited.
- While locked, every write for that worktree is refused in the controller and again in the queued `isCurrent` check, so a dialog or menu opened earlier can't slip through. This includes pull and the Changes popup menu. Fetch, reading, and other worktrees stay available.
- No report within 60 s of starting usually means a trust or login prompt. Say "Waiting for the agent" and make Open agent primary.
- There is always a way out: **Unlock anyway**, behind a confirmation that the agent may still be writing. Nothing unlocks by timeout while an agent is working.
- The lock binds Gitstave only. Terminals and other agents can still write, so the normal staleness checks stay.

Files: new `ui/agent-job.js` (launch, state machine, evaluation), `ui/conflict-view.js`, `ui/app.js`, `icons/loader.svg`. Tests: new `test/ui-agent-job.test.js` with `hc`, `knownAgents` and `terminals` added to the stub host: every row of the table above, turn 0 idle, blocked, exit without a report, restart with and without a live terminal, two copies starting at once, no shared write for progress, and writes refused from an already open dialog.

---

## Phase 6: worktrees in the graph

Today the graph shows branches, tags, remotes and this checkout's own HEAD. Two things are missing: which branches are checked out in another worktree, and **commits that exist only in a detached worktree, which the graph leaves out entirely**. Its starting points come from refs and the current HEAD only.

**Display.** Use the folder icon in place of the branch icon:

- A branch checked out in a worktree keeps its single chip, with the folder icon instead of the branch icon. A second chip would only repeat the name.
- A detached worktree gets its own chip: folder icon and the folder's name, in the lane color.
- The worktree on screen keeps the bold active style it has now.
- A repository without linked worktrees looks as it does today.
- A locked or missing worktree is dimmed. The drawer shows each worktree's full path and state.
- Worktree chips come right after HEAD in the sort order, so the column's chip limit never hides them first.

```text
● 📁 master        Show the commit description…
│ ● 📁 feature-x   Parser for the new format        (linked worktree)
│ │ ● 📁 wt-try    Experiment                       (detached worktree)
● │ │ ⎇ old-idea   Earlier attempt                  (plain branch)
```

**Actions.** The row menu gains "Open worktree feature-x", which calls the existing `selectWorktree`. "Open in new Herdr space" can use the `worktree` mod that already exists.

**Agents, later.** A dot on the chip can show the status of an agent working in that folder, from `agents()` and `panes()`. It gives an overview of parallel agents across worktrees, and is cheap once the chips exist.

**Implementation.**

- `historySnapshot` takes the worktree list and adds `{ kind: "worktree", name, path, sha, branch, locked, prunable }`. Detached worktree heads join the tips in "All refs" only, after `--no-merged` and before the `MAX_TIP_ARG_BYTES` check.
- **A missing head must not break the read (V12).** Pass `--ignore-missing` to `log`, on later pages too, when detached heads are among the tips. In the `independentTips` fallback, leave prunable worktrees' heads out, since `merge-base` fails on a missing object.
- Put worktree identity (path, sha, branch, locked, prunable) in the snapshot signature so adding, moving or removing one refreshes the graph, and so `options.known` covers it. The snapshot is shared by linked worktrees, so which one is current is decided when drawing.
- The signature's `v1` becomes `v2`, so cached graphs from before the change aren't reused. It is the input of phase 2's short key.
- The merge menu's `sources` filter must not treat a worktree as a branch to merge.
- Watching relies on phase 2's filter: a `HEAD` below `worktrees/` is refs and meta. Check the linked worktree case, where that folder is in the shared directory.
- **Cost (V14).** One extra `git worktree list` per refresh, about 27 ms, in the same round as `readRefs` and `readHead`: an unchanged refresh becomes 3 processes, still 1 round. Set `HISTORY_PROCS` to 3 so the cap of 4 processes a second holds, and hand the list to `loadWorktrees` instead of reading it twice for one event.

Files: `history.js` and its contract header, `ui/history-view.js`, `ui/app.js`, `ui/cache.js`, `test/stubs/ui/fake-history.mjs`. Tests in `history.test.js`, `history-reads.test.js`, `worktrees.test.js` and `ui-history.test.js`: a commit only on a detached worktree appears, branch chips change icon, switching a branch in another worktree updates the chips, and a missing worktree, with and without its commit, doesn't break the read.

Target: an unchanged refresh under 80 ms with 3 processes in 1 round; a changed one under 600 ms on large.

---

## Phase 7: publish, force push and pull choice

- **Publish.** Without an upstream, the button becomes **Publish** and runs `git push -u <remote> HEAD:refs/heads/<branch>`, refusing if the branch on screen moved. With several remotes, ask which.
- **An upstream with another name (V9)**, such as `feature` tracking `origin/main`, also gets Publish, to a branch of its own name. Pushing to the other name is a separate, explicit choice that names it. An upstream on remote `.` is a local branch and can't be pushed to.
- **Force push.** Offered after a rejected push, or when the branch and its upstream have diverged. Always `--force-with-lease=<ref>:<oid>` with the remote commit that was on screen. The bare form trusts the remote-tracking ref, which a background fetch moves. The dialog lists the remote commits that would be lost.
- **Pull.** When fast-forward isn't possible, ask: merge, rebase or cancel. The choice is remembered per repository. A merge passes `--no-edit`. Conflicts go to the phase 4 popup.
- **Queue.** `runRemote` only uses the controller's queue. Move it to a write function that returns `{ ok, code, message, changes }`, like the other writes. Pull runs on the Git-directory queue. Push and fetch take it only for their checks: with phase 1's timeout, a slow pre-push hook would otherwise hold up staging for ten minutes.
- **Progress.** Show elapsed time and a spinner. Cancelling needs a process the mod can stop, which `exec` doesn't give. Look at running it through `hc run`, as in phase 5.

Tests run against a local bare remote: no upstream, two remotes, an upstream with another name, divergence, a lease broken by someone else's push, staging during a slow push, and a pull that conflicts.

---

## Phase 8: branches, tags and remotes

A **Branches** popup opened from the branch badge in the header, searchable, grouped into local, remote and tags.

- **Checkout** a local branch (`switch`), a remote one as tracking (`switch --track`), or a new one (`switch -c`). Also "Checkout branch" in the History row menu, and "Switch to it" in the New branch dialog.
- A new branch from a remote one of another name passes `--no-track`, so it doesn't track `origin/main` by accident (V9).
- A branch that is checked out in another worktree can't be switched to: Git refuses. Offer **Open that worktree** instead. Phase 6 supplies the data.
- When local changes block the switch, offer Stash and switch, or Cancel.
- Rename, delete (with an unmerged warning), set upstream, fast-forward a branch that isn't checked out.
- Rebase the current branch onto another. Conflicts go to the phase 4 popup.
- Annotated and signed tags, delete tag, push tag.
- Add, edit, rename and remove remotes. Fetch with prune.
- Deleting anything on a remote always asks, and names the remote.

Commands that run checkout or rebase hooks take phase 1's timeout. Test each action in real repositories, against a local bare remote where one is involved.

---

## Phase 9: history search and commit actions

**Search.** A field in the History toolbar, focused with `/`: message, author, SHA, path, and content (`-S`, `-G`). Run it in Git, since the list is paged. Results are a flat list without lanes, paged, and dropped when the query changes. Scope gains picking one or more branches.

- Run content search on Enter only. `exec` can't be cancelled, so run one search at a time, keep the 30 s default timeout and say when it was reached.
- Pass the query joined to its option (`-S<text>`, `--grep=<text>`) so it can't be read as an option, and paths as literal pathspecs after `--`.

**Commit actions** in the row menu and drawer: copy SHA, subject or message; open on the host (GitHub, GitLab); restore a file from this commit; save as patch; create worktree here.

**Several commits.** Ctrl-click currently builds a two-commit comparison. Extend the selection so cherry-pick and revert accept several commits, in the right order.

**Diffs.** Ignore whitespace, more context, find in diff, copy selected lines, then side by side. Line staging is off while whitespace is ignored, since its patch must match the file.

**Keyboard.** The History row menu by keyboard, as Changes already has.

---

## Phase 10: undo and reflog

- **Undo** for the last Gitstave action where it is safe (commit, amend, merge, reset, rebase, branch delete, stash drop). Record HEAD, branch and ref values before each write, and refuse if anything moved since.
- Undo restores commits and refs only. Uncommitted work lost to a hard reset is not in the reflog, and the button must not suggest otherwise.
- Never undo something already pushed without the force push dialog (phase 7).
- A **Reflog** view for HEAD and branches: create a branch here, or reset to here.
- Dropped stashes: keep the object id so Undo can `stash store` it again.

---

## Phase 11: commit menu and Shift to push

```text
                                   ┌──────────────────────────────┐
                                   │ Amend last commit            │
                                   │ Commit all changes (7)       │
                                   │ Commit & push          Shift │
                                   │ ──────────────────────────── │
                                   │ Skip hooks, this commit      │
                                   │ Sign off                     │
                                   │ ──────────────────────────── │
                                   │ Recent messages            ▸ │
                                   └──────────────────────────────┘
 hint or error          [Amend ×]   [ Amend commit         ] [ ^ ]
```

### The split button and menu (11a)

- The arrow is a fixed 26 px beside the commit button, and the menu opens upward. It is drawn inside Gitstave, after the body.
- **Choosing a mode never runs it.** It changes the main button, and the person still presses that. Modes reset after a successful commit and on a repository or worktree switch, as Amend does today.
- **The main button says what it will do**: `Commit 3 files`, `Amend commit`, `Commit all 7 files`, `Commit & push`.
- An active mode, and Skip hooks, shows a chip with an × beside the button. This replaces the Amend checkbox, which moves into the menu.
- The arrow opens even when Commit is disabled, since Amend works with nothing staged and Commit all needs only unstaged files. An unavailable item is dimmed and says why.

| Item | Behavior |
|---|---|
| Amend last commit | As today, message prefill included. Warns when HEAD is already on the upstream |
| Commit all changes | Stages every row that was on screen, then commits, in one queued write. The menu shows the count and says when untracked files are included. If the commit fails, the files stay staged and the message says so |
| Skip hooks | `--no-verify`, one commit only, never remembered. Pre-push hooks still run |
| Sign off | `--signoff`, remembered per repository |
| Recent messages | The last messages on this branch. Picking one fills the form, and asks before replacing typed text |

### Shift to push (11b)

Holding Shift turns the commit button into **Commit & push**, and releasing it turns it back. Shift-click commits, then pushes. The menu item arms the same mode for one commit, so it can be found, and used without the keyboard.

**What runs is what the button showed.** The click carries its own modifiers. If they don't match the label on screen, the click runs nothing and only corrects the label, so a missed key event can never push, or skip a push, silently. Keyboard activation arrives as a click too and follows the same rule. In the menu-armed mode the label is fixed and Shift changes nothing.

Keeping the label right:

- `on_modifiers_changed` goes on the view's root. It travels the keyboard focus path, so it is silent while a terminal has focus. `on_mouse_move` over the button carries modifiers too and covers that case.
- Shift is also how capitals are typed. While a text field has focus, Shift changes the label only when the pointer is over the button. Otherwise it works anywhere in Changes.
- A Shift release is lost when the window loses focus (Alt-Tab). Clear the state when `window()?.active` is false, when the view changes, and when a dialog or menu opens.
- Redraw only when the label changes: each `cx.notify()` redraws the whole window.
- The button reserves the width of its longest label, so it doesn't resize or move under the pointer.
- Submitting from the description field never pushes through Shift. It pushes only in the menu-armed mode, whose label is already on the button.

When pushing isn't possible, Shift shows `Commit & push` disabled, with the reason in the hint. It never falls back to a plain commit:

- no branch (detached HEAD), or a remote action is running;
- no upstream ("Publish the branch first"), until phase 7 lets this button publish;
- **the upstream has another name, is a local branch, or is not where Push would go** (`branch.<name>.pushRemote`, `remote.pushDefault`, a `remote.<name>.push` refspec) (V9). The hint names both. Checked again inside the queue;
- behind the upstream as last fetched ("Pull first");
- Amend is on and HEAD is already on the upstream, which needs phase 7's force push. Amending an unpushed commit can push.

The hint names the target and what else goes along: "Pushes to origin/main, with 2 earlier commits".

**Git layer.** A write function returning `{ ok, code, message, changes }`. Branch, upstream and HEAD must be the ones on screen. The commit runs on the Git-directory queue. After it, re-read HEAD, check `isCurrent` again, and push that exact commit to the exact upstream branch: `git push <remote> <oid>:refs/heads/<branch>`. This ignores `push.default` and can't pick up a commit made meanwhile. The push follows phase 7's rule and doesn't hold the queue.

**A failed push keeps the commit.** The form clears and the message reads "Committed. Push failed: …" with a Retry push button. It has its own code, `push-failed`, so the controller doesn't treat it as a failed commit. A push whose result is unknown (timeout) says so and fetches.

### Later (11c)

- **Commit to a new branch…**: `git switch -c`, then commit. The index carries over. Useful on noticing you are on `master`. With phase 8.
- **Publish from Commit & push**, and force push after an amend. With phase 7.
- **Fixup into a commit…**: pick from recent commits, then `git commit --fixup=<oid>`.
- **Write message with agent**: the agent reads the staged diff and fills the form. It never commits or overwrites typed text, and its message is dropped if the index changes meanwhile. After phase 5's launch code.

Left out: empty commits, author and date overrides, and tagging (phase 8).

Files: `changes.js`, `ui/app.js`, `ui/changes-view.js`, `ui/chrome.js`, and an icon. Builder methods used for the first time need support in `builder.mjs`.

Tests: in `actions.test.mjs`, each option, commit all with a failing hook, a push to a local bare remote, a rejected push keeping the commit, an upstream with another name and a `pushRemote` refused, and a branch or HEAD that moved before or between the two steps. In a new `test/ui-commit.test.js`, the menu with Commit disabled, modes resetting, Shift pressed and released, Shift while typing with the pointer on and off the button, click and label disagreeing, a lost release, and every disabled reason.

---

## Phase 12: backlog

In rough order of value:

- Blame, and the history of selected lines.
- Built-in interactive rebase: reorder, squash, fixup, reword, drop. Today it opens `git rebase -i` in a terminal tab.
- Commit message template, and autosquash for the fixups from phase 11.
- **Agent help beyond conflicts**, once phase 5 exists: review staged changes, fix a failing hook. (Writing a commit message is in phase 11.) They can share the launch code, but a locked tab only makes sense for work that writes.
- Stash: pop, rename, branch from stash, restore one file.
- Image diffs, submodules, LFS.
- Pull requests and CI status.
- Repositories on other machines. `exec` and `readTextFile` support `on`; writing patch files and watching folders do not.
- `git init` and clone.

---

## Spikes

These could not be checked outside a running mod. `herdr-app check` doesn't help: it ended before async host calls settled. Use a throwaway mod.

| # | Question | Needed by |
|---|---|---|
| 1 | Do labels in `terminals()` inside a mod match `hc get`, which does return them? | 5 |
| 2 | Does a terminal labelled with a new tab id appear without taking focus, and how is its tab named? | 5 |
| 3 | Does the turn counter advance at the end of a turn for both Claude Code and Codex? | 5 |
| 4 | What does each agent report while showing a folder trust prompt? | 5 |
| 5 | `hc run` on macOS with the core started from the Dock: is PATH complete? | 5 |
| 6 | Is a `setShared` in one Gitstave copy visible to another's `shared` at once? | 5 |
| 7 | When `exec` times out, is the process killed, and are its children? | 1 (wording only) |
| 8 | Does `on_modifiers_changed` on the root fire while a text field inside it has focus? | 11b |
| 9 | Does `on_mouse_move` report Shift while a terminal has focus? | 11b |
, `%`, `&` and `;`. `hc(...)` resolves with `{code, stdout, stderr}`. With no `--cwd`, it starts in home.
- **3:** Codex went from turn 0 to 1 at the end of its first turn (status `done`). For Claude Code only seen indirectly, on live terminals: 0 while the first turn runs, higher in later ones.
- **4:** Claude Code at the folder trust prompt reports `{state: "blocked", kind: "permission", msg: "trust this folder"}`, with turn 0. Codex here runs in a mode that does not ask, so its prompt was not seen. Codex showed its first report within seconds of starting.
- **5:** not checked: no macOS machine.
- **6:** yes. Two copies of a mod, each doing 300 read-add-write rounds on one shared key from timers, ended at exactly 600, and every `shared` right after `setShared` returned the new value. A synchronous read-then-set in one turn is an atomic claim between copies of one app.
- **7:** on Windows `exec` ends the program and its child processes ("took longer than 1.5 s and was stopped"; neither finished its work). A killed Git may leave `index.lock`. Not checked on macOS.
- **8, 9:** not checked: they need real key presses in a focused window. Phase 11b's click rule keeps a wrong label safe either way.
- `knownAgents()` returned `name`, `run` and `installed` (Codex as `["codex", "--no-daemon"]`).

---

## Verification

```sh
# before: on the parent commit, with nothing else running
node --import ./bench/hooks.mjs bench/run.mjs --json bench/results/before.json

# after
node --import ./bench/hooks.mjs bench/run.mjs --compare bench/results/before.json
```

- **Process and round counts are exact.** Check them first; they do not depend on the machine.
- **Times are noisy.** With other work running, identical code differed by 40% or more between runs. Rows within a Git fixture are timed round-robin, so compare those with each other, and check the process floor before comparing two runs.
- **`INTERRUPTED` in a render case is a failure**, whatever its median. Today only the History rows at 200 lanes fail (phase 2).
- **Correctness comes first.** Every phase runs both test suites and `herdr-app check .`.
- **What the benchmarks cannot see:** Herdr's own `exec` speed (Git is timed through Node), real layout and painting, the budget of virtual-list builders (assumed to be render's 50 ms), and localStorage writes to disk.
- **Try each UI phase once in the live app** after deploying, at a zoom other than 1. Neither the check nor the stub host paints anything.

---

## Decisions

Settled on 2026-11-30, carried over from the two plans:

1. The agent resolves and stages. It does not commit or continue; the person presses Continue.
2. The agent dropdown lists every installed agent.
3. The popup appears once, whether or not an agent is already working in the worktree.
4. A worktree's branch chip swaps its branch icon for the folder icon.
5. The commit button gets an arrow that opens a menu of commit options, and the Amend checkbox moves there.
6. Holding Shift turns the commit button into Commit & push.
7. The poll runs every 20 s and only in Changes; entering a tab reads at once (done).
8. The drawn graph is capped at about 40 lanes.
9. Performance goes before features.

Settled on 2026-11-30, after validation:

10. Commit & push is disabled when the upstream has another name or Push would go elsewhere (phase 11).
11. A new branch made from a differently named remote branch doesn't track it (phase 8).
12. Push and fetch don't hold the Git-directory queue, so staging keeps working meanwhile (phase 7).
13. A bisect is shown but doesn't block committing (phase 3).
