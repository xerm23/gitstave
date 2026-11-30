# Benchmarks

```sh
# Everything (about 10 minutes the first time; fixtures are kept in the temp folder)
node --import ./bench/hooks.mjs bench/run.mjs --json bench/results/baseline.json

# One suite, fewer repetitions, no large fixtures
node --import ./bench/hooks.mjs bench/run.mjs runtime --quick

# After a change: the "vs base" column is the difference in the median
node --import ./bench/hooks.mjs bench/run.mjs git controller --compare bench/results/baseline.json
```

Results are git-ignored: they only compare on the machine that made them. Run
on an idle machine: with other work running, identical code has differed by 40%
or more between runs. Nothing
here is deployed, and the real Herdr app home is never read or written.

- `runtime`: the mod's JavaScript inside Herdr's own runtime (QuickJS, no JIT),
  driven through `herdr-app check` on a patched copy of the sources. The
  runtime interrupts render after about 50 ms and init and tasks after about
  500 ms, and an interrupt skips `catch` and `finally`. "of budget" is the
  median against that limit; "in a real render" is whether one run survived
  inside an actual render. Node timings say nothing about this layer. "rows of"
  cases are the virtual lists' builders: a check never lays anything out, so
  layout's own budget is unknown and render's is assumed.
- `git`: every read in the Git layer on real repositories, with the processes
  it starts and its sequential rounds. "raw:" rows are single commands a
  rewrite could use instead. "candidate:" rows are the rewrites
  `performance-plan.md` proposes. A fixture's rows are timed round-robin, so compare
  rows within a fixture; across runs, check the process floor first.
- `controller`: the real controller, views and Git layer on the stub host of
  `test/stubs/ui`. What opening, polling, selecting, saving, staging and
  committing cost in time, Git processes and requested redraws. Process times
  come from Node's `execFile`, not from Herdr's `exec`.

Fixtures (`fixtures.mjs`): histories of 200, 5,000 and 50,000 commits, and dirty
worktrees of 30, 600 and 3,000 files, built with `git fast-import`. Bump
`VERSION` there when one changes, and delete `gitstave-bench-v*` from the temp
folder to reclaim the space.

A renamed internal breaks the `runtime` suite at `EXPORTS` in
`runtime.bench.mjs`, which lists the unexported functions it times.
