# Future improvements

Ideas and known limits left out of `improvements-plan.md`. Nothing here is scheduled.

## Store each graph once

`putHistory` in `ui/cache.js` saves `state` with its `snapshot`. Both name the same `commits`, `rows` and `nextLanes`, which is free in memory, but JSON writes them twice, and a load after a restart builds two separate lists.

- Saving: leave `commits`, `rows` and `nextLanes` out of `snapshot`.
- Loading: point `snapshot` back at the state's own lists, so the rest of Gitstave keeps the shape it has.
- Careful: a first page longer than the saved one is trimmed before saving, and both views must get the same trimmed lists.
- Changing the saved shape needs a new storage version (`LS`) once v3 has been deployed.

Measured on a real store on 2026-12-01 (v2, before graphs were cleaned up): 115 graphs, 8.33 MB, of which 4.52 MB would remain. Graphs were 99.3% of the store. With the cleanup of v3 the store is expected at about 0.5 MB, and at about 0.3 MB with this change. Herdr caps a mod's store at 8 MB, so it is worth doing but not urgent.

## A helper program

Only if History is still slow in very large repositories, and after measuring where the time goes. A compiled helper, started on demand with no background process, could parse the log and lay out the lanes outside Herdr's script budget and return the finished graph as JSON. It would not speed up drawing or Git's own reads. It costs a binary per platform, installing, updating and signing. SQLite adds little: Git is the database, and the saved graphs fit in one file.

## Backlog of the plan

Phase 12 of `improvements-plan.md` lists ideas without a specification. None is implemented.

## Findings left by the last review

All minor, from the review of `39cb921`. Line numbers are of that commit.

- `changes.js:2180`: with `merge.autostash=true`, History's merge stashes the whole worktree without the stash guards. A tracked file replaced by a folder of ignored files loses them, and the result is ok. Pass `--no-autostash` to the merge, as Pull and Rebase do, and test it.
- `changes.js:1497` (`applyProblem`): Git's directory-rename detection can write a stash's new file to another folder, over an ignored file the check never looks at. Try `-c merge.directoryRenames=false` on the apply, or narrow the README's claim.
- `changes.js:1463` (`hiddenEditProblem`): reads the whole `ls-files -v` listing, and Herdr allows 8 MiB of output per command, which is roughly 80,000 to 140,000 files. Filter inside a shell alias so only marked paths come back, with an end marker as in `listFolders`. What Herdr does above the limit is unknown.
- `changes.js:1449` (`firstDifferent`): applying a stash over many identical ignored CRLF files runs one command per file, about 270 ms each. Hash a whole path group in one alias.
- `changes.js:1562` (`worktreeState`): on Windows, a deleted `tool` beside an untracked `tool.exe` cannot be fingerprinted, so its Discard refuses. Nothing is lost.
