# Fable audit

Whole-repository review of Gitstave at commit 3867f31, done on 2026-12-08.

Every finding was fixed in the commit that adds this file, apart from one accepted limit (L11, file names with a line break). See "Resolution". The sections after it are the audit as written, so their line numbers and "Fix" notes describe 3867f31, not the current code.

## Method

- Read in full: every root Git-layer module, `ui/app.js`, and the `ui/` modules that hold logic (`cache`, `outside`, `agent-job`, `message-agent`, `conflict-workspace`, `merge-tool`, `branches`, `ref-sections`, `reflog`, `diff-rows`, `menu`, `shared-paths`, `showing`). The pure view files (`*-view.js`, `theme`, `syntax`, `file-icons`, `lanes`, `held`) were only skimmed, and the vendored `node-diff3.js` was not reviewed.
- Suspicions were not tested by the reviewer. Each one was written up as a precise experiment and run by a Haiku subagent against the real modules through `test/stubs/hooks.mjs`, in throwaway repositories outside this checkout. Nothing in the repository was changed apart from this file.
- Test environment: git 2.42.0.windows.2, Node 24.18.0, Windows 11. The stub host decodes program output as UTF-8, like the `stdout: string` contract in `herdr.d.ts`.

Status of each finding:

- **Verified**: reproduced by a delegated test run. The experiment id is given (E = line staging, P = Git behavior probes, L = encoding, T = third batch).
- **Reasoned**: follows from reading the code; not run.
- **Unverifiable here**: needs something this machine lacks.

The four items already listed in `future-improvements.md` are not repeated.

## Summary

| Id | Severity | Finding | Status |
| --- | --- | --- | --- |
| H1 | High | With `diff.noprefix`, a line Stage writes to a different file and reports success | Verified (E3, T1) |
| H2 | High | Line Stage on a file with non-UTF-8 bytes silently corrupts the staged content | Verified (L1, L2) |
| H3 | High | Line Stage, Unstage and Discard always fail on files stored with CRLF | Verified (E1, E2) |
| H4 | High | The Changes diff obeys user diff config: colors, external diff and textconv break the preview and line actions | Verified (E5, E6, E8) |
| H5 | High | `log.showSignature=true` makes History and commit details fail | Verified (P3) |
| M1 | Medium | Merges by SHA produce "Merge commit '<sha>'" messages | Verified (P1) |
| M2 | Medium | Remotes of a partial clone are read with an empty fetch URL | Verified (P2) |
| M3 | Medium | A checkout blocked by 4 or more untracked files is not recognized as blocked | Verified (P5) |
| M4 | Medium | Undo contacts every remote while holding both write queues, and is refused offline | Reasoned |
| M5 | Medium | Ordinary lines such as `=====` or `>>> x` count as conflict markers | Verified (T3) |
| M6 | Medium | A leftover `.gitignore.gitstave-lock` blocks Ignore for good | Verified (T4) |
| M7 | Medium | Reftable repositories: no ref wake-ups, operations not detected | Unverifiable here |
| M8 | Medium | Per-root cache entries are never evicted from localStorage across runs | Reasoned |
| L1-L12 | Low | See "Low" below | Mixed |
| I1-I8 | Improvement | See "Improvements" below | Reasoned |

## Resolution

Checked on 2026-12-08 against the fixed tree with git 2.56.1.windows.2: all Git-backed, UI and pure-module suites pass.

| Id | State | What changed |
| --- | --- | --- |
| H1 | Fixed | `DIFF_SAFE` pins `a/` and `b/` prefixes on every patch read; `patchPathProblem` checks the patch's path before `git apply` |
| H2 | Fixed | `writeDiffLines` refuses a diff holding U+FFFD (`unsupported`); the UI hides the line actions and says why |
| H3 | Fixed | `filterPatch` splits on LF only and keeps the CR |
| H4 | Fixed | `DIFF_CONFIG` and `DIFF_SAFE` (`git.js`) on the Changes, History, stash and message-agent diffs |
| H5 | Fixed | `log.showSignature=false` in `READ` and `WRITE` |
| M1 | Fixed | `mergeMessage` passes the subject Git would write, in `writeCommitAction` and Pull |
| M2 | Fixed | The `git remote -v` pattern accepts the `[filter]` suffix |
| M3 | Fixed | Both checkout paths classify on the full stderr; `gitError` keeps the first `error:` or `fatal:` line |
| M4 | Fixed | Remotes are asked before the queues; an unreachable one answers `unverified` and the dialog offers "Undo anyway" |
| M5 | Fixed | Only the exact seven-character markers count; a stray `=======` is content |
| M6 | Fixed | The lock lives in the Git directory, one older than a minute is removed, a host rejection is `unknown` |
| M7 | Fixed, verified | `reftable/` wakes refs, meta and stash; pseudo-refs resolve through `git rev-parse`. `test/reftable.test.mjs` runs it against real reftable repositories |
| M8 | Fixed | The root order is persisted and `sweepStorage` drops per-root keys past the newest twelve; the repository and selection maps are bounded |
| L1 | Fixed | `diff.suppressBlankEmpty=false` on every patch read |
| L2 | Fixed | A pair that differs only in its line ending is labeled "line ending CRLF/LF" |
| L3 | Fixed | The blob sides are read with `git cat-file --filters` |
| L4 | Fixed | The agent writes its message to a file; the screen is the fallback |
| L5 | Fixed | The merge tool waits `HOOK_TIMEOUT_MS` for a reply after the receipt, and the reply key is cleared |
| L6 | Fixed | Stash Apply and Drop join the controller's write queue and call `syncSpace` |
| L7 | Fixed | `HEAD.lock` wakes meta, `index.lock` wakes Changes |
| L8 | Fixed | The header Fetch passes `--all` |
| L9 | Fixed | Reveal opens at most five folders |
| L10 | Fixed | `confirmDiscard` compares `ask.key` with the open diff first |
| L11 | Partly, accepted | The drive-letter rule applies only off macOS. A name holding a line break is still refused by the on-disk check (`worktreeLayout` reads an `ls` listing line by line), now with a message that names the file. Only macOS can hold such a name, so a fix could not be tested on the audit machine |
| L12 | Fixed | Both dialogs use `dialogCard`; no hardcoded Consolas; the repository is ASCII-only |
| I1 | Done | `WRITE` flags without the fsmonitor override |
| I2 | Done | `sortByPath` compares keys lowered once per entry |
| I3 | Done | See M3 |
| I4 | Done | See H4 |
| I5 | Done | `test/hostile-config.test.mjs` |
| I6 | Done | `deploy.ps1` merges the installed `settings` |
| I7 | Done | See H2; CRLF files now take line actions (H3) |
| I8 | Done | See L8 |

## High

### H1. `diff.noprefix` makes a line Stage hit another file

- **Where:** `changes.js:787` (the diff helper behind `changeDiff`, `changes.js:846`), `changes.js:2625` (`git apply` in `writeDiffLines`).
- **What happens:** `changeDiff` runs `git diff` with only `core.quotePath=false`, so the user's `diff.noprefix` applies and the header reads `diff --git sub/a.txt sub/a.txt`. `writeDiffLines` hands the filtered patch to `git apply`, whose default `-p1` strips the first path component. The patch then names `a.txt` in the repository root.
- **Evidence (E3):** two files with the same content, `a.txt` and `sub/a.txt`; one changed line in `sub/a.txt`; Stage on that line returned `ok: true`. Afterwards `git diff --cached --name-only` printed `a.txt`, the index blob of `sub/a.txt` was unchanged, and the root `a.txt` held the staged change. With `diff.mnemonicPrefix` (E4) the right file is staged, so the fault is specific to a missing prefix.
- **Discard (T1):** the same happens in the working tree. With only `sub/a.txt` changed, Discard fails with `error: patch failed: a.txt:1` and nothing is lost (T1a). With the same edit present in both files, Discard on the lines of `sub/a.txt` returned `ok: true`, reverted the root `a.txt`, and left `sub/a.txt` as it was (T1b). That is a silent loss of uncommitted work in a file the user did not pick.
- **Fix:** pin the prefixes on every diff that feeds `git apply`: `--src-prefix=a/ --dst-prefix=b/` (or `-c diff.noprefix=false -c diff.mnemonicPrefix=false`). As a second guard, check that the `+++` path of the filtered patch equals `entry.path` before applying.

### H2. Line Stage corrupts non-UTF-8 files without saying so

- **Where:** `changes.js:2600-2632` (`writeDiffLines` rebuilds the patch from the decoded diff text and writes it with `writeFile(file, filtered, "utf8")`).
- **What happens:** the host returns Git's output as a string. A byte that is not valid UTF-8 (Latin-1, Windows-1252, Shift-JIS source files) arrives as U+FFFD, and the patch written back holds the three bytes `ef bf bd` in its place.
- **Evidence (L1):** working file with a new line `caf` + byte `e9`. Stage on that line returned `ok: true`; the staged blob was `...636166efbfbd0a...` instead of `...636166e90a...`. The commit would contain a replacement character the user never typed, and the file still shows as modified. **(L2):** when the bad byte sits in a context line instead, the patch no longer matches and the stage fails with `error: patch failed: a.txt:1`.
- **Fix:** refuse line actions when the diff text holds U+FFFD (the conflict parser already treats that character as a lossy decode, `conflict-blocks.js:38`) and say that the file is not UTF-8. A complete fix builds the patch from Git's own bytes inside a shell alias instead of round-tripping through a JavaScript string.

### H3. Line actions fail on files stored with CRLF

- **Where:** `changes.js:497` (`filterPatch`: `.replace(/\r\n/g, "\n")` over the whole patch).
- **What happens:** the replace strips the CR from every context, removed and added line. The rebuilt patch no longer matches a blob whose lines end in CRLF.
- **Evidence (E1, E2):** repository with `core.autocrlf=false` and a committed CRLF file. Stage and Discard of changed lines both returned `git-error` with `error: patch failed: a.txt:1`. A control run showed that the untouched `git diff` output applies cleanly with `git apply --cached --check`.
- **Scope:** any repository that keeps CRLF in its blobs (common for Windows-only projects and for files marked `-text` or `eol=crlf` without normalization). Whole-file Stage is not affected.
- **Fix:** split on `\n` only and keep a trailing `\r` as part of the line. `parseDiffRows` (`ui/diff-rows.js:10`) does the same normalization for display and can keep doing so, as long as row indexes stay aligned (they do: the CR never adds a row).

### H4. The Changes diff obeys the user's diff configuration

- **Where:** `changes.js:787`. History and stash diffs already pass `--no-color --no-ext-diff --no-textconv` (`history.js:841`, `stashes.js:318`); the Changes diff passes none of them.
- **Evidence:**
  - **Colors (E5):** with `color.ui=always` the diff text holds ESC sequences (`"\u001b[1mdiff --git ..."`). The preview draws them as text, and Stage answers "No changed lines are selected." because no row starts with `+` or `-`.
  - **External diff (E6):** with `diff.external` set, `changeDiff` returns the tool's output verbatim as `kind: "text"`, with no unified diff at all.
  - **Textconv (E8):** with a `textconv` driver the preview shows the converted text, and a line Stage fails with `error: patch failed`, because the patch does not describe the stored blob.
  - `diff.suppressBlankEmpty` (E7) is harmless for staging but shifts line numbers, see L1.
- **Also affected:** the staged diff given to the message agent (`ui/message-agent.js:51`) passes `--no-ext-diff --no-textconv` but not `--no-color`, so the agent gets ESC sequences under `color.ui=always`.
- **Read paths checked (T5):** under `color.ui=always` and under `diff.noprefix`, `readChanges`, `historySnapshot`, `commitDetails`, `commitDiff`, `readBranches`, `listStashes`, `stashFiles` and `stashFileDiff` all returned clean results with the right paths and rows. Only the stash diff's header text loses its `a/` and `b/` prefixes under `diff.noprefix`, which changes nothing on screen. The problem is confined to the Changes diff and what is built from it.
- **Fix:** one shared constant with `--no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/` and `-c diff.suppressBlankEmpty=false`, used by every diff read (this also closes H1).

### H5. `log.showSignature=true` breaks History

- **Where:** `history.js:195`, `history.js:606` (the parsers), and every `git log`/`git show --format=...` read (History pages, details, search, file history, reflog, stash list).
- **What happens:** with `log.showSignature=true` Git prints the verification text on stdout before the first record, for signed commits and also "No signature" in some setups. No read passes `--no-show-signature`.
- **Evidence (P3):** signed commit with an SSH key. `git log -z -1 --format=%H%x00%s` printed `Good "git" signature for ...\n<hash>\0signed\0`. `historySnapshot` threw `Invalid commit identity` and `commitDetails` threw `Commit metadata doesn't match the requested commit`, both with and without an allowed-signers file. With the setting unset both calls worked.
- **Fix:** add `-c log.showSignature=false` to the `READ` flags in `git.js`, so every read gets it at once.

## Medium

### M1. Merges by SHA lose the branch name in the commit message

- **Where:** `changes.js:2172` (`["merge", "--no-edit", "--no-autostash", sha]`), `remote.js:532` (pull by merge, `... "--no-ff", tip`).
- **Evidence (P1):** `git merge --no-edit --no-autostash <sha>` wrote the subject `Merge commit 'c541abb5...'`; the same merge by name wrote `Merge branch 'feature'`.
- **Effect:** every merge started from the History row menu, and every Pull that merges, leaves an anonymous SHA in the history where Git normally names the branch or the remote-tracking branch.
- **Fix:** keep merging the reviewed SHA (that is the safe part), and pass the message Git would have written: `-m "Merge branch 'x'"` or `-m "Merge remote-tracking branch 'origin/x'"`, built from the reviewed ref name, plus ` into <branch>` when the current branch is not the default one.

### M2. Partial clones: the fetch URL is read as empty

- **Where:** `remote.js:27`, regex `/^(.+?)\t(.*?) \((fetch|push)\)$/`.
- **Evidence (P2):** in a `--filter=blob:none` clone, `git remote -v` prints `origin\t<url> (fetch) [blob:none]`. `readRemotes` returned `{ name: "origin", url: "", urls: [], pushUrl: "<url>", pushUrls: ["<url>"] }`.
- **Effect:** everything that shows or compares the fetch URL sees none, and the push URL looks different from the fetch URL.
- **Fix:** allow the suffix, `\((fetch|push)\)(?: \[[^\]]*\])?$`, or read URLs with `git remote get-url --all` / `git config --get-regexp`, which have no decoration.

### M3. Checkout blocked by untracked files is reported as a plain Git error

- **Where:** `branches.js:354` tests `/would be overwritten by checkout|Please commit your changes or stash them/` against `gitError()`, which keeps only the last six lines (`git.js:41-42`).
- **Evidence (P5):** with 3 colliding untracked files the switch returned `code: "blocked"`. With 4 or more it returned `code: "git-error"` and a message that starts in the middle of the file list (`"\tu3.txt\n\tu4.txt\n..."`), because the header line had been cut off.
- **Effect:** the checkout dialog shows a truncated raw message instead of "Local changes would be overwritten. Choose Stash and reapply or Discard." (`ui/branches.js:601`).
- **Fix:** test the full `stderr` for the classification, and make `gitError` keep the first `error:`/`fatal:` line together with the tail (see I3).

### M4. Undo talks to every remote inside the write queues

- **Where:** `undo.js:39-58` (`remoteTips` runs `git ls-remote` per fetch and push URL), called from `publication` at `undo.js:75`, inside `enqueueGit(key, ...)` and usually `enqueueGit(common, ...)` as well.
- **What happens:** when no remote-tracking ref contains the commits, Undo of a commit, amend, reset or rebase asks every remote. A failure is caught and answered as "Could not verify where these commits are published. Undo is unavailable."
- **Effect:** offline, behind a VPN or with a dead remote, Undo is refused even for a commit that was never pushed. While the lookups run (up to the 30 s default timeout per URL) every other write in that worktree, and stash or branch writes in sibling worktrees, wait behind them. AGENTS.md states the opposite rule for remote actions: release the queues before Git contacts the remote.
- **Fix:** read the remote tips before taking the queues and recheck the cheap local state inside; or treat an unreachable remote as "unknown" and let the user confirm an Undo with that warning.

### M5. Ordinary file content counts as conflict markers

- **Where:** `conflict-blocks.js:2` (`markerLike = /^([<|=>])\1{2,}(?:\s|$)/`), `conflicts.js:13` (the `git grep` pattern behind `conflictMarkers`, `conflicts.js:189`).
- **What happens:** any line that starts with three or more of `<`, `|`, `=` or `>` followed by whitespace or the line end is taken for a marker. That covers setext headings in Markdown and reStructuredText (`=====`), Python doctests (`>>> f()`), and nested Markdown quotes (`>>> text`).
- **Evidence (T3):** `buildMergeModel` returned a model for a conflicted file with a `-----` underline, and `null` for the same file with a `=====` underline and for one with a `>>> f()` line before the conflict. The `git grep` pattern from `conflicts.js:13` reported a resolved `Title\n=====` Markdown file and a `>>> f()` doctest file as holding markers (exit 0), and a `-----` file as clean (exit 1).
- **Effect:** the merge tool cannot show such a file (`buildMergeModel` returns null, `merge-model.js:129-138`), so only the whole-file buttons remain, and marking it resolved always raises the "markers remain" confirmation.
- **Fix:** accept only the exact seven-character forms Git writes (`<<<<<<< `, `|||||||`, `=======`, `>>>>>>> `) in both places, and count a stray `=======` outside a block as content, not as a broken file.

### M6. A leftover ignore lock blocks Ignore until it is deleted by hand

- **Where:** `changes.js:2501-2515` (`(set -C; : > "$lock") || return 1; trap 'rm -f "$lock"' EXIT`).
- **What happens:** the lock is removed by a shell trap. If the shell is killed (the host's 30 s timeout, a crash, a reboot) the file stays, and nothing ever treats it as stale.
- **Evidence (T4):** with an empty `.gitignore.gitstave-lock` in the root, Ignore on an untracked file returned `git-error` with the message `environment: line 1: .gitignore.gitstave-lock: cannot overwrite existing file`, wrote no `.gitignore`, and left the lock in place. The lock also shows in Changes as an untracked row. Without the lock the same call added `/junk.log` and succeeded.
- **Fix:** put the lock under `.git/` (for example `$(git rev-parse --git-path gitstave-ignore.lock)`) so it never appears in Changes, and remove a lock older than a minute before taking a new one. The same function calls `git()` without a `try`, so a host rejection leaves `writeChanges` as a throw and not as an `unknown` result.

### M7. Reftable repositories

- **Where:** `watch.js:36-39` (`REF`, `META`), `changes.js:642` (`detectOperation` reads `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD` as files), `conflicts.js:39` (`REBASE_HEAD`).
- **What happens (reasoned):** with `extensions.refStorage=reftable` (Git 2.45 and later) ref updates touch `reftable/tables.list` and `reftable/*.ref`, which match none of the watch classes, so History and the branch lists only catch up through other events. Pseudo-refs such as `CHERRY_PICK_HEAD` are stored in the reftable, not as files, so a cherry-pick or revert in progress would not be detected from the state files.
- **Status at audit time:** the local Git was 2.42 and could not create such a repository (P6: `unknown option ref-format=reftable`). After the fix Git was updated to 2.56.1 and the behavior confirmed in `test/reftable.test.mjs`.
- **Fix:** classify `reftable/` as refs and meta in `watch.js`, and resolve the pseudo-refs with `git rev-parse --verify -q CHERRY_PICK_HEAD` and friends in place of file reads. Worth a test once CI has a newer Git.

### M8. Cache entries of older roots stay in localStorage

- **Where:** `ui/cache.js:53` (`roots: []`), `ui/cache.js:131-141` (hydration fills `s.changes` and `s.worktrees` but not `s.roots`), `ui/cache.js:146-158` (`touch` evicts only from `s.roots`).
- **What happens:** `s.roots` starts empty on every app start, so the 12-root limit only counts roots touched in this run. `changes.*`, `changes-sel.*` and `worktrees.*` keys of roots opened in earlier runs are never removed; `sweepStorage` covers `history.*` and old versions only. A changes blob can be several hundred KB, against an 8 MB store.
- **Also:** `reposByCwd`, `reposByRoot` and `selections` have no bound and are rewritten whole on each change; past the 900 KB cap `lsSet` stops persisting them without a signal.
- **Fix:** persist the root order (or rebuild it from `reposByRoot` on hydrate), and let `sweepStorage` drop per-root keys whose root is not among the newest twelve.

## Low

**L1. Wrong line numbers under `diff.suppressBlankEmpty`.** `ui/diff-rows.js:23-27` and `history.js:700-704` only advance the counters for rows that start with a space, `+` or `-`. With that setting Git prints blank context lines as empty lines, which get kind `""`. Verified (T2): for a hunk whose true numbers are b=3, c=5, C=5, d=7, `parseDiffRows` gave 2, 3, 3, 4. Covered by the H4 fix.

**L2. EOL-only changes are invisible.** `parseDiffRows` (`ui/diff-rows.js:10`) drops every CR, so a line whose only change is CRLF versus LF shows as an identical `-`/`+` pair with nothing marked. A small "line endings differ" note would explain it. (Reasoned.)

**L3. External diff compares raw working files with unfiltered blobs.** `ui/outside.js:66-74` snapshots the index and HEAD sides with `git cat-file blob` and the working side with `cat`. With `core.autocrlf=true`, a clean/smudge filter or Git LFS, the left side is the stored form (LF text, an LFS pointer) and the right side the checked-out form. `git cat-file --filters --path=<path>` on the blob side gives both in the same form. (Reasoned.)

**L4. Commit-message agent output is parsed from wrapped terminal lines.** `ui/message-agent.js:146-152` reads the last 100 screen lines with `hc read` and trims each one. A subject wider than the terminal comes back as two lines, so its tail moves into the body, and indentation inside the body is lost. Not testable without the host. (Reasoned.)

**L5. Merge tool gives up on a reply after 15 s.** `ui/merge-tool.js:16,150`: writes pass `HOOK_TIMEOUT_MS` because `post-index-change` hooks may run, but the tool reports "Gitstave did not answer" after 15 s and accepts a new command while the first is still queued. The `gitstave.merge.<token>.reply` shared keys are also never cleared when a tool closes (`ui/conflict-workspace.js:489` clears only the command key). (Reasoned.)

**L6. Stash Apply and Drop skip the controller's write state.** `ui/app.js:5341-5422` set only `stashActionBusy`; they do not join `writeQueues`, raise `writing`, or call `syncSpace`, unlike every other write. The Git-layer queue keeps them safe, but a commit or stage can be queued behind them from the UI and then be refused as stale. (Reasoned.)

**L7. Watch classes for locks.** In the main Git directory `HEAD.lock` matches `REF` but not `META` (`watch.js:36-39`), while a sibling worktree's `head.lock` wakes both, with a comment saying the watcher may report only the lock name. If that holds for the main `HEAD` too, a branch switch made in a terminal refreshes refs but not the worktree list. `index.lock` alone wakes nothing either. (Reasoned.)

**L8. Fetch without a remote name.** `remote.js:392-399` runs plain `git fetch`, which contacts only the default remote, and reports "Fetch complete." In a repository with several remotes the header Fetch reads as if all were fetched. Either pass `--all` or name the remote in the message. (Reasoned.)

**L9. Reveal opens one Explorer window per folder.** `ui/outside.js:30-61`: on Windows a multi-selection is revealed by opening each distinct parent folder, each through its own PowerShell start, with no cap. Selecting files from 40 folders opens 40 windows. Cap it (for example at five) and say so. (Reasoned.)

**L10. Discard confirmation trusts the open diff.** `ui/app.js:4573-4578`: `confirmDiscard` passes the captured lines and patch, but `applyDiffLines` takes the entry from whatever diff is open at that moment, not from `ask.key`. `writeDiffLines` refuses a mismatch as stale, so nothing wrong is written; comparing `ask.key` with `d.key` first would give a clearer message. (Reasoned.)

**L11. Path validation is Windows-shaped on macOS.** `validPath` (`changes.js:1210-1214`) rejects any name matching `^[A-Za-z]:`, which is a legal file name on macOS (`a:b.txt`), and `changes.js:1311` rejects names holding a newline. Such files can be seen but not discarded or revealed. Branch on the platform for the drive-letter rule. (Reasoned.)

**L12. Project conventions the code does not follow yet.**
- AGENTS.md says every dialog card goes through `dialogCard`, but the line-discard confirmation (`ui/app.js:4648`) and the worktree dialog (`ui/app.js:6015`) build their own card, so they cannot scroll in a short pane.
- `font_family("Consolas")` is hardcoded in five places (`ui/app.js:5908`, `ui/app.js:5945`, `ui/ref-sections-view.js:19`, `ui/stashes-view.js:38,79`); the rest of the UI uses `settings().font_family`, and Consolas does not exist on macOS.
- The global rule asks for an ASCII-only codebase with escapes in user-facing strings. 313 source lines hold non-ASCII characters, 115 of them comment lines with an em or en dash (`ui/app.js` alone has 115 non-ASCII lines).

## Improvements

**I1. Index writes disable fsmonitor.** `READ` (with `-c core.fsmonitor=false`) is also passed to commands that write the index, such as `git apply --cached` (`changes.js:2625`) and `git stash apply` (`stashes.js:404`). For a user with `core.fsmonitor=true`, a write under that override drops the fsmonitor extension from the index, and their next `git status` in a terminal pays for a full scan. A separate flag set for writes, without the fsmonitor override, avoids that. (Reasoned.)

**I2. Sorting in `normalizeChanges`.** `ui/app.js:229` sorts every group with `localeCompare` on each applied read. On lists of tens of thousands of paths this is the slowest step of a refresh. A plain code-unit comparison, or one shared `Intl.Collator`, is several times faster, and `readChanges` could hand the groups over already sorted. (Reasoned.)

**I3. `gitError` keeps the wrong end of long messages.** `git.js:41-42` keeps the last six lines. Git puts the reason first and the advice last, so long errors lose the reason (see M3). Keep the first `error:` or `fatal:` line plus the last few.

**I4. One place for diff flags.** H1, H4 and L1 all come from diff reads that each list their own flags. A shared `DIFF_SAFE` constant in `git.js`, used by `changes.js`, `history.js`, `stashes.js` and `ui/message-agent.js`, keeps them in step.

**I5. A "hostile config" test suite.** None of the suites runs with unusual user config. One suite that repeats a stage, a line stage, a History read and a stash read under `diff.noprefix`, `diff.mnemonicPrefix`, `color.ui=always`, `diff.external`, a textconv driver, `log.showSignature`, `core.autocrlf` with CRLF blobs, and a non-UTF-8 file would have caught H1 to H5. The experiment scripts from this audit were a starting point.

**I6. Deploy keeps no user settings.** `deploy.ps1` overwrites the installed `mod.json`, so `settings.diffTool` and `settings.agent.task` are reset by every deploy (AGENTS.md says so). Merging the installed `settings` object into the new file would keep them.

**I7. Rows that cannot be acted on could say why.** Files hit by H2 or H3 show Stage and Discard pills that then fail with Git's raw "patch failed" text in red. Once the causes are detected up front, hide the pills and show one line of explanation, as the whitespace-ignored mode already does.

**I8. `fetch --all` or per-remote progress.** Related to L8: the Remotes section already offers per-remote Fetch; the header button could fetch all remotes in one run.

## Checked and found sound

These were suspected and then ruled out, so they need no work:

- Line staging with zero context: the UI only offers 3, 10 and 25 lines (`DIFF_CONTEXTS`).
- Line actions on truncated, binary, whitespace-ignored or side-by-side diffs: refused in `diffButtonAt`, `diffAction` and `applyDiffLines`.
- `filterPatch` position tracking across empty lines (E7: the staged content was correct).
- Stash selectors under `log.date` settings (P4: `%gd` stays `stash@{N}`).
- `searchBySha` against a ref of the same name, `listFolders` heading parsing, and watching a bare repository.
- `writeRemote`, `retryCommitPush` and `writeUndo` never reject: each wraps its whole body, so `remoteBusy` and `writing` cannot stick.
- The watch restarts after a failure (`ui/app.js:1053`), and the 20 s poll covers the gap.
- AGENTS.md and `test/README.md` list exactly the test files that exist.

## Experiment scripts

The scripts (E1 to E8, P1 to P6, T1 to T5, L1 and L2) lived in a session scratchpad, which is not kept. Their cases are kept as tests: `test/hostile-config.test.mjs` for H1 to H5 and L1, `test/reftable.test.mjs` for M7, and the suites of the changed modules for the rest.
