// The Git layer alone: every read the controller issues, on real repositories,
// with the processes it starts. "raw:" rows are single git commands that a
// rewrite could use instead, timed next to the code they would replace.
import { rmSync } from "node:fs";
import { exec, measureTogether } from "./measure.mjs";
import { DIRTY, dirtyFixture, git, historyFixture } from "./fixtures.mjs";

const READ = ["--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const REFS = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)";
const LOG = "--format=%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s";
const STATUS = ["--literal-pathspecs", "status", "--porcelain=v2", "-z", "--branch", "--ahead-behind", "--untracked-files=all"];

export async function run({ quick }) {
  globalThis.__bench = { exec };
  const h = await import("../mods/gitstave/history.js");
  const c = await import("../mods/gitstave/changes.js");
  const g = await import("../mods/gitstave/git.js");
  const results = [];
  let cases = [];
  const add = (name, run) => { cases.push({ name, run }); };
  const flush = async (reps) => {
    results.push(...await measureTogether(cases, quick ? 4 : reps));
    process.stderr.write(".".repeat(cases.length));
    cases = [];
  };
  // Fails loudly: a raw command that errors at once would look like a fast one.
  const raw = (cwd, ...args) => async () => {
    const r = await exec("git", [...READ, ...args], { cwd });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
    return r;
  };

  for (const size of quick ? ["small", "medium"] : ["small", "medium", "large"]) {
    const dir = historyFixture(size);
    const n = (label) => `${size}/${label}`;
    add(n("git --version (process floor)"), raw(dir, "--version"));
    add(n("resolveRepo"), () => h.resolveRepo(dir));
    add(n("raw: one rev-parse for resolveRepo"), raw(dir, "rev-parse", "--path-format=absolute",
      "--is-bare-repository", "--show-toplevel", "--git-dir", "--git-common-dir", "HEAD", "--symbolic-full-name", "HEAD"));
    const repo = await h.resolveRepo(dir);
    add(n("listWorktrees"), () => g.listWorktrees(repo.root));
    const snap = await h.historySnapshot(repo, "all");
    add(n("historySnapshot all"), () => h.historySnapshot(repo, "all"));
    add(n("historySnapshot current"), () => h.historySnapshot(repo, "current"));
    add(n("history refresh (unchanged)"), () => h.historySnapshot(repo, "all", { known: snap.signature }));
    add(n("history refresh (changed)"), () => h.historySnapshot(repo, "all", { known: "", count: snap.commits.length }));
    const refsOnly = raw(dir, "for-each-ref", REFS, "refs/heads", "refs/tags", "refs/remotes");
    const headOnly = raw(dir, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD");
    add(n("raw: refs + HEAD only (the signature)"), () => Promise.all([refsOnly(), headOnly()]));
    const log = (...extra) => raw(dir, "log", "-z", LOG, "-n101", ...extra, ...snap.tips, "--");
    add(n("raw: log first page, --date-order (today)"), log("--date-order"));
    add(n("raw: log first page, default order"), log());
    // Git looks every 40-hex argument up as a possible ref name unless told not to.
    const quiet = ["-c", "core.warnAmbiguousRefs=false"];
    add(n("raw: log first page, warnAmbiguousRefs=false"), raw(dir, ...quiet, "log", "-z", LOG, "-n101", "--date-order", ...snap.tips, "--"));
    add(n("raw: log first page, --branches --tags --remotes"), raw(dir, "log", "-z", LOG, "-n101", "--date-order", "--branches", "--tags", "--remotes", "HEAD", "--"));
    // candidate: rows are rewrites under consideration.
    const unmerged = async () => (await raw(dir, "for-each-ref", "--no-merged=HEAD", "--format=%(objectname) %(*objectname)", "refs/heads", "refs/tags", "refs/remotes")())
      .stdout.split(String.fromCharCode(10)).filter(Boolean).map((line) => line.trim().split(" ")).map(([sha, peeled]) => peeled || sha);
    const snapshot = async () => {
      const [tips] = await Promise.all([unmerged(), refsOnly(), headOnly()]);
      return raw(dir, ...quiet, "log", "-z", LOG, "-n101", "--date-order", ...new Set([snap.head, ...tips]), "--")();
    };
    // Faster but different rows would be no candidate at all.
    if ((await snapshot()).stdout !== (await log("--date-order")()).stdout) throw new Error("the candidate snapshot lists other commits");
    add(n("candidate: snapshot from --no-merged tips"), snapshot);
    add(n("raw: for-each-ref --no-merged=HEAD"), unmerged);
    add(n("raw: log -n2001, warnAmbiguousRefs=false"), raw(dir, ...quiet, "log", "-z", LOG, "-n2001", "--date-order", ...snap.tips, "--"));
    if (size === "large") {
      const tips = [...new Set(snap.refs.map((r) => r.sha))].slice(0, 256);
      add(n("raw: merge-base --independent, 256 tips (one chunk)"), raw(dir, "merge-base", "--independent", ...tips));
      add(n("raw:   same, warnAmbiguousRefs=false"), raw(dir, ...quiet, "merge-base", "--independent", ...tips));
    }
    add(n("raw: log first page, --date-order -n5000"), raw(dir, "log", "-z", LOG, "--date-order", "-n5000", ...snap.tips, "--"));
    add(n("historyPage 2 (skip 100)"), () => h.historyPage(repo, snap, 100, snap.nextLanes));
    const deep = { small: 150, medium: 4_000, large: 40_000 }[size];
    add(n(`historyPage deep (skip ${deep})`), () => h.historyPage(repo, snap, deep, null));
    // The newest merge: on "large" the first page holds only branch tips.
    const [hash, ...parents] = git(dir, ["log", "--merges", "-n1", "--format=%H %P", "main"]).trim().split(" ");
    const merge = { hash, parents };
    const details = await h.commitDetails(repo, merge.hash, null);
    const file = details.files[0];
    add(n("commitDetails (merge)"), () => h.commitDetails(repo, merge.hash, null));
    add(n("raw: one diff --raw --numstat for its files"), raw(dir, "diff", "--no-ext-diff", "--no-textconv", "-M", "-z", "--raw", "--numstat", merge.parents[0], merge.hash, "--"));
    add(n("commitDiff"), () => h.commitDiff(repo, merge.hash, null, file));
    add(n("fileHistory"), () => h.fileHistory(repo, file.path));
    add(n("readChanges (clean tree)"), () => c.readChanges(repo));
    add(n("detectOperation"), () => c.detectOperation(repo));
    add(n("raw: git status alone"), raw(dir, ...STATUS));
    await flush(size === "large" ? 8 : 15);
    // The same log with a commit-graph and without, then back to the plain fixture.
    git(dir, ["commit-graph", "write", "--reachable"]);
    try {
      for (const on of [false, true]) {
        const graph = (...args) => raw(dir, "-c", `core.commitGraph=${on}`, ...args);
        add(n(`raw: log first page, commit-graph ${on ? "on" : "off"}`), graph("log", "-z", LOG, "-n101", "--date-order", ...snap.tips, "--"));
        add(n(`raw: log skip ${deep}, commit-graph ${on ? "on" : "off"}`), graph("log", "-z", LOG, "-n101", `--skip=${deep}`, "--date-order", ...snap.tips, "--"));
      }
      await flush(10);
    } finally {
      rmSync(`${dir}/.git/objects/info/commit-graph`, { force: true });
    }
  }

  for (const count of quick ? DIRTY.slice(0, 2) : DIRTY) {
    const dir = dirtyFixture(count);
    const repo = await h.resolveRepo(dir);
    const n = (label) => `dirty-${count}/${label}`;
    const changes = await c.readChanges(repo);
    add(n("readChanges"), () => c.readChanges(repo));
    add(n("raw: git status alone"), raw(dir, ...STATUS));
    add(n("raw: staged fingerprint diff"), raw(dir, "--literal-pathspecs", "diff", "--cached", "--raw", "-z", "--no-renames"));
    const pick = (f) => changes.entries.find(f);
    add(n("changeDiff staged"), () => c.changeDiff(repo, pick((e) => e.group === "staged")));
    add(n("changeDiff unstaged"), () => c.changeDiff(repo, pick((e) => e.group === "unstaged" && !e.untracked)));
    const one = pick((e) => e.group === "unstaged" && !e.untracked).path;
    add(n("candidate: one diff --numstat --patch, unstaged"), raw(dir, "--literal-pathspecs", "diff", "--find-renames", "--numstat", "--patch", "--", one));
    add(n("changeDiff untracked"), () => c.changeDiff(repo, pick((e) => e.untracked)));
    add(n("changeDiff untracked, 1800 lines"), () => c.changeDiff(repo, pick((e) => e.path === "big-diff.js")));
    await flush(15);
  }
  process.stderr.write("\n");
  return results;
}
