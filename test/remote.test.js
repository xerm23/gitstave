import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveRepo } from "../mods/gitstave/git.js";
import { enqueueGit, gitQueueKey, readChanges, writeChanges } from "../mods/gitstave/changes.js";
import { commitForPush, fetchRemote, readCommitPush, readRemotes, resolvePushTarget, retryCommitPush, writeCommitAndPush, writeRemote } from "../mods/gitstave/remote.js";
import { undoPushPending, undoRecord } from "../mods/gitstave/undo-record.js";
import { writeUndo } from "../mods/gitstave/undo.js";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

after(cleanup);

function fixture({ tracked = true } = {}) {
  const origin = temp("gitstave-remote-bare-");
  sh(origin, ["init", "-qb", "main", "--bare"]);
  const source = initRepo(temp("gitstave-remote-source-"));
  const base = commit(source, "base", { files: { "shared.txt": "base\n" } });
  sh(source, ["remote", "add", "origin", origin]);
  sh(source, ["push", "-q", "origin", "main"]);
  const root = initRepo(temp("gitstave-remote-local-"));
  sh(root, ["remote", "add", "origin", origin]);
  sh(root, ["fetch", "-q", "origin"]);
  sh(root, ["reset", "-q", "--hard", "origin/main"]);
  if (tracked) sh(root, ["branch", "-q", "-u", "origin/main"]);
  return { origin, source, root, base };
}

const ref = (dir, name) => sh(dir, ["rev-parse", "--verify", name]).trim();

async function stageCommit(root) {
  write(root, "incoming.txt", "staged for Commit & push\n");
  sh(root, ["add", "incoming.txt"]);
  const repo = await resolveRepo(root), changes = await readChanges(repo), info = await readCommitPush(repo);
  return { repo, changes, info };
}

function hook(root, name, body) {
  const path = join(root, ".git", "hooks", name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

test("commit and amend refuse a branch switch at the same HEAD", async () => {
  const { root, base } = fixture();
  const { repo, changes } = await stageCommit(root);
  sh(root, ["switch", "-c", "other"]);
  for (const amend of [false, true]) {
    const result = await writeChanges(repo, changes.review, "commit", [], "wrong branch", null, { amend });
    assert.equal(result.code, "stale", result.message);
  }
  assert.equal(ref(root, "other"), base);
});

test("Publish sends the reviewed OID across a checkout and reports upstream setup failure", async () => {
  const { root, origin, base } = fixture({ tracked: false });
  sh(root, ["branch", "other", base]);
  const tip = commit(root, "publish me", { files: { local: "local\n" } });
  const repo = await resolveRepo(root);
  let checks = 0;
  const result = await writeRemote(repo, "publish", { remote: "origin" }, () => {
    if (++checks === 2) sh(root, ["switch", "other"]);
    return true;
  });
  assert.equal(result.code, "ok", result.message);
  assert.equal(ref(origin, "main"), tip);
  assert.equal(ref(root, "HEAD"), base);
  assert.match(result.message, /Upstream setup failed/);
  assert.throws(() => ref(root, "main@{upstream}"));
});

test("push, force push and Commit & push check configured submodules without pushing them or tags", async () => {
  const { root, origin, source, base } = fixture();
  const subOrigin = temp();
  sh(subOrigin, ["init", "-qb", "main", "--bare"]);
  const sub = initRepo(join(root, "deps"));
  commit(sub, "submodule base", { files: { "sub.txt": "base\n" } });
  sh(sub, ["remote", "add", "origin", subOrigin]);
  sh(sub, ["push", "-u", "origin", "main"]);
  const missing = commit(sub, "local submodule", { files: { "sub.txt": "local\n" } });
  sh(root, ["config", "-f", ".gitmodules", "submodule.deps.path", "deps"]);
  sh(root, ["config", "-f", ".gitmodules", "submodule.deps.url", subOrigin]);
  sh(root, ["add", ".gitmodules"]);
  sh(root, ["update-index", "--add", "--cacheinfo", `160000,${missing},deps`]);
  sh(root, ["commit", "-m", "gitlink"]);
  const repo = await resolveRepo(root);
  for (const mode of ["check", "on-demand", "only", "true"]) {
    if (mode === "true") {
      sh(root, ["config", "--unset", "push.recurseSubmodules"]);
      sh(root, ["config", "submodule.recurse", "true"]);
    } else sh(root, ["config", "push.recurseSubmodules", mode]);
    const pushed = await writeRemote(repo, "push");
    assert.equal(pushed.code, "git-error", pushed.message);
    assert.match(pushed.message, /submodule/i);
    assert.equal(ref(origin, "main"), base);
    assert.notEqual(ref(subOrigin, "main"), missing);
  }
  const remoteTip = commit(source, "remote only", { files: { remote: "remote\n" } });
  sh(source, ["push", "origin", "main"]);
  sh(root, ["fetch", "origin"]);
  const review = await writeRemote(repo, "review-force");
  assert.equal(review.code, "confirm-force", review.message);
  const forced = await writeRemote(repo, "force-push", review);
  assert.equal(forced.code, "git-error", forced.message);
  assert.match(forced.message, /submodule/i);
  assert.equal(ref(origin, "main"), remoteTip);
  sh(origin, ["update-ref", "refs/heads/main", base]);
  sh(root, ["fetch", "origin"]);
  const staged = await stageCommit(root);
  const result = await writeCommitAndPush(staged.repo, staged.changes.review, [], "keep local", {}, { info: staged.info });
  assert.equal(result.code, "push-failed", result.message);
  assert.match(result.message, /submodule/i);
  assert.equal(ref(origin, "main"), base);
  sh(root, ["config", "submodule.recurse", "false"]);
  sh(root, ["config", "push.followTags", "true"]);
  sh(root, ["tag", "-am", "local tag", "local-tag"]);
  const pushed = await writeRemote(await resolveRepo(root), "push");
  assert.equal(pushed.code, "ok", pushed.message);
  assert.throws(() => ref(origin, "refs/tags/local-tag"));
});

test("a later fetch settles an unknown push only when its exact update is visible", async () => {
  const { root, origin, base } = fixture();
  const { repo, changes } = await stageCommit(root);
  const committed = await writeChanges(repo, changes.review, "commit", [], "uncertain");
  assert.equal(committed.ok, true, committed.message);
  const live = await resolveRepo(root);
  hook(root, "pre-push", "sleep 4; exit 1");
  globalThis.__gcExecTimeoutCap = 1500;
  let result;
  try { result = await writeRemote(live, "push"); }
  finally { delete globalThis.__gcExecTimeoutCap; }
  assert.equal(result.code, "unknown", result.message);
  assert.ok(undoPushPending(live));
  assert.equal((await writeRemote(live, "fetch")).code, "ok");
  assert.ok(undoPushPending(live));
  const refused = await writeUndo(live, undoRecord(live));
  assert.equal(refused.code, "remote");
  assert.match(refused.message, /unknown result\. Fetch or push again/);
  sh(origin, ["fetch", root, `${live.head}:refs/heads/main`]);
  assert.equal((await writeRemote(live, "fetch")).code, "ok");
  assert.equal(undoPushPending(live), false);
  sh(origin, ["update-ref", "refs/heads/main", base]);
  sh(root, ["fetch", "origin"]);
  assert.equal((await writeUndo(live, undoRecord(live))).code, "published");
});

test("push uses a stable locale for Git's porcelain rejection reason", async () => {
  const { root } = fixture();
  const locale = process.env.LC_ALL;
  process.env.LC_ALL = "C.UTF-8";
  try {
    hook(root, "pre-push", 'test "$LC_ALL" = C');
    commit(root, "stable locale", { files: { local: "local\n" } });
    const result = await writeRemote(await resolveRepo(root), "push");
    assert.equal(result.code, "ok", result.message);
  } finally {
    if (locale === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = locale;
  }
});

test("Commit & push sends the new OID, runs pre-push hooks and releases the queue for staging", async () => {
  const { root, origin, base } = fixture();
  hook(root, "pre-commit", "exit 1");
  hook(root, "pre-push", [
    'touch "$PWD/push-hook-ran"', "n=0",
    'while test "$n" -lt 400; do',
    '  test ! -e "$PWD/push-hook-wait" || exit 0',
    "  sleep 0.05", "  n=$((n + 1))", "done", "exit 1",
  ].join("\n"));
  const { repo, changes, info } = await stageCommit(root);
  let done = false;
  const pushing = writeCommitAndPush(repo, changes.review, [], "send it", { skipHooks: true }, { info }, () => true)
    .finally(() => { done = true; });
  try {
    const deadline = Date.now() + 30000;
    while (!done && !existsSync(join(root, "push-hook-ran")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(existsSync(join(root, "push-hook-ran")));
    assert.ok(undoPushPending(repo));
    write(root, "later.txt", "later\n");
    const current = await readChanges(repo);
    const later = current.entries.find((entry) => entry.path === "later.txt");
    const staged = await writeChanges(repo, current.review, "stage", [later]);
    assert.equal(staged.code, "ok", staged.message);
    assert.equal(ref(origin, "main"), base);
  } finally {
    write(root, "push-hook-wait", "");
    await pushing;
  }
  const result = await pushing;
  assert.equal(result.code, "ok", result.message);
  assert.equal(ref(origin, "main"), ref(root, "HEAD"));
  assert.ok(existsSync(join(root, "push-hook-ran")));
  assert.equal(undoPushPending(repo), false);
});

test("a rejected push keeps the commit and Retry push sends it without another commit", async () => {
  const { root, origin, base } = fixture();
  hook(root, "pre-push", "exit 1");
  const { repo, changes, info } = await stageCommit(root);
  const result = await writeCommitAndPush(repo, changes.review, [], "keep this", {}, { info }, () => true);
  assert.equal(result.code, "push-failed", result.message);
  assert.match(result.message, /^Committed\. Push failed:/);
  assert.equal(ref(origin, "main"), base);
  const head = ref(root, "HEAD");
  assert.notEqual(head, base);
  assert.equal(result.retry.repo.head, head);
  hook(root, "pre-push", "exit 0");
  const retry = await retryCommitPush(result.retry, () => true);
  assert.equal(retry.code, "ok", retry.message);
  assert.equal(ref(origin, "main"), head);
  assert.equal(ref(root, "HEAD"), head);
});

test("a non-fast-forward rejection keeps the commit and exposes the force-review destination", async () => {
  const { root, origin, source } = fixture();
  const ahead = commit(source, "remote work", { files: { "remote.txt": "remote\n" } });
  sh(source, ["push", "origin", "main"]);
  const { repo, changes, info } = await stageCommit(root);
  const result = await writeCommitAndPush(repo, changes.review, [], "local work", {}, { info }, () => true);
  assert.equal(result.code, "push-failed", result.message);
  assert.equal(result.rejected?.target.ref, "refs/heads/main");
  assert.equal(result.rejected?.target.remote, "origin");
  assert.equal(result.retry?.repo.head, ref(root, "HEAD"));
  assert.equal(ref(origin, "main"), ahead);
});

test("Commit & push refuses another-named upstreams and changed push remotes before committing", async () => {
  const { root, origin, base } = fixture();
  const other = temp();
  sh(other, ["init", "-qb", "main", "--bare"]);
  sh(root, ["remote", "add", "alternate", other]);
  const { repo, changes, info } = await stageCommit(root);
  sh(root, ["config", "branch.main.pushRemote", "alternate"]);
  const refused = await writeCommitAndPush(repo, changes.review, [], "do not commit", {}, { info }, () => true);
  assert.equal(refused.code, "stale", refused.message);
  const switched = await readCommitPush(repo);
  assert.equal((await writeCommitAndPush(repo, changes.review, [], "do not commit", {}, { info: switched }, () => true)).code, "invalid");
  sh(root, ["config", "--unset", "branch.main.pushRemote"]);
  sh(root, ["config", "remote.pushDefault", "alternate"]);
  const defaulted = await readCommitPush(repo);
  assert.equal((await writeCommitAndPush(repo, changes.review, [], "do not commit", {}, { info: defaulted }, () => true)).code, "invalid");
  sh(root, ["config", "--unset", "remote.pushDefault"]);
  sh(root, ["switch", "-qc", "other-name", "--track", "origin/main"]);
  const newRepo = await resolveRepo(root);
  const wrong = await writeCommitAndPush(newRepo, changes.review, [], "do not commit", {},
    { info: await readCommitPush(newRepo) }, () => true);
  assert.equal(wrong.code, "invalid", wrong.message);
  assert.match(wrong.message, /Upstream is origin\/main.*Push targets/);
  assert.equal(ref(root, "HEAD"), base);
  assert.equal(ref(origin, "main"), base);
});

test("a same-tip branch switch or moved HEAD refuses before Commit & push", async () => {
  const { root, origin, base } = fixture();
  const { repo, changes, info } = await stageCommit(root);
  sh(root, ["switch", "-qc", "sibling"]);
  const push = () => writeCommitAndPush(repo, changes.review, [], "do not commit", {}, { info }, () => true);
  assert.equal((await push()).code, "stale");
  sh(root, ["switch", "main"]);
  sh(root, ["commit", "-qm", "made elsewhere"]);
  assert.equal((await push()).code, "stale");
  assert.equal(ref(origin, "main"), base);
});

test("a post-commit hook that changes HEAD or switches branches cannot select the outgoing commit", async () => {
  for (const command of ["git update-ref HEAD HEAD^", "git switch -q sibling"]) {
    const { root, origin, base } = fixture();
    sh(root, ["branch", "sibling"]);
    hook(root, "post-commit", command);
    const { repo, changes, info } = await stageCommit(root);
    const result = await writeCommitAndPush(repo, changes.review, [], "local commit", {}, { info }, () => true);
    assert.equal(result.code, "push-failed", result.message);
    assert.equal(result.retry, undefined);
    assert.equal(ref(origin, "main"), base);
  }
});

test("a branch move between commit and push closes the reservation and sends nothing", async () => {
  const { root, origin, base } = fixture();
  const { repo, changes, info } = await stageCommit(root);
  const result = await commitForPush(repo, changes.review, [], "local commit", {}, { info }, () => true);
  assert.equal(result.code, "ok", result.message);
  assert.ok(undoPushPending(repo));
  sh(root, ["switch", "-qc", "elsewhere"]);
  const pushed = await result.continuePush();
  assert.equal(pushed.code, "push-failed", pushed.message);
  assert.equal(pushed.retry, null);
  assert.equal(ref(origin, "main"), base);
  assert.equal(undoPushPending(repo), false);
});

test("a write lock acquired between commit and push keeps the commit local", async () => {
  const { root, origin, base } = fixture();
  const { repo, changes, info } = await stageCommit(root);
  let writable = true;
  const result = await commitForPush(repo, changes.review, [], "local commit", {}, { info }, () => writable);
  assert.equal(result.code, "ok", result.message);
  writable = false;
  assert.equal((await result.continuePush()).code, "push-failed");
  assert.notEqual(ref(root, "HEAD"), base);
  assert.equal(ref(origin, "main"), base);
  assert.equal(undoPushPending(repo), false);
});

test("Commit & publish sends the exact commit to the chosen remote and establishes tracking", async () => {
  const { root, origin, base } = fixture({ tracked: false });
  const other = temp();
  sh(other, ["init", "-qb", "main", "--bare"]);
  sh(root, ["remote", "add", "alternate", other]);
  const { repo, changes, info } = await stageCommit(root);
  const result = await writeCommitAndPush(repo, changes.review, [], "publish it", {}, { info, publish: "alternate" }, () => true);
  assert.equal(result.code, "ok", result.message);
  assert.equal(ref(other, "main"), ref(root, "HEAD"));
  assert.equal(ref(origin, "main"), base);
  assert.equal(result.changes.upstream, "alternate/main");
});

test("publish establishes tracking on a branch with no upstream", async () => {
  const { root, origin } = fixture({ tracked: false });
  sh(root, ["switch", "-qc", "feature/slash"]);
  const head = commit(root, "local", { files: { "local.txt": "local\n" } });
  const result = await writeRemote(await resolveRepo(root), "push");
  assert.equal(result.code, "ok", result.message);
  assert.equal(ref(origin, "refs/heads/feature/slash"), head);
  assert.equal(result.changes.upstream, "origin/feature/slash");
});

test("two remotes require a choice and publishing refuses a branch that moved", async () => {
  const { root, origin } = fixture({ tracked: false });
  const other = temp();
  sh(other, ["init", "-qb", "main", "--bare"]);
  sh(root, ["remote", "add", "other", other]);
  const repo = await resolveRepo(root);
  const options = await writeRemote(repo, "push");
  assert.equal(options.code, "choose-publish", options.message);
  assert.deepEqual(options.destinations.map((target) => target.remote), ["origin", "other"]);
  const target = options.destinations[1];
  sh(root, ["switch", "-qc", "new"]);
  assert.equal((await writeRemote(repo, "publish", { remote: "other", target })).code, "stale");
  assert.throws(() => ref(other, "main"));
  sh(root, ["switch", "-q", "main"]);
  assert.equal((await writeRemote(repo, "publish", { remote: "other", target })).code, "ok");
  assert.equal(ref(other, "main"), ref(origin, "main"));
  assert.equal((await readChanges(repo)).upstream, "other/main");
});

test("another-named and local upstreams publish to a branch of their own name", async () => {
  const { root, origin, base } = fixture();
  sh(root, ["switch", "-qc", "topic", "--track", "origin/main"]);
  sh(root, ["config", "push.default", "upstream"]);
  const head = commit(root, "topic", { files: { "topic.txt": "topic\n" } });
  const repo = await resolveRepo(root);
  const options = await writeRemote(repo, "push");
  assert.equal(options.code, "choose-publish");
  assert.equal(options.other.ref, "refs/heads/main");
  assert.equal((await writeRemote(repo, "publish", { remote: "origin", target: options.destinations[0] })).code, "ok");
  assert.equal(ref(origin, "main"), base);
  assert.equal(ref(origin, "topic"), head);
  assert.equal((await readChanges(repo)).upstream, "origin/topic");

  sh(root, ["switch", "-qc", "local", "--track", "main"]);
  assert.equal(sh(root, ["config", "branch.local.remote"]).trim(), ".");
  const local = await writeRemote(await resolveRepo(root), "push");
  assert.equal(local.code, "ok", local.message);
  assert.equal(local.changes.upstream, "origin/local");
  assert.equal(ref(origin, "main"), base);
  assert.equal(ref(origin, "local"), base);
});

test("push target honors per-branch and default remotes and configured refspecs", async () => {
  const { root, origin } = fixture();
  const repo = await resolveRepo(root);
  const alternate = temp();
  sh(alternate, ["init", "-qb", "main", "--bare"]);
  sh(root, ["remote", "add", "alternate", alternate]);
  sh(root, ["config", "remote.pushDefault", "alternate"]);
  sh(root, ["config", "remote.alternate.push", "+refs/heads/*:refs/heads/team/*"]);
  const expected = { remote: "alternate", ref: "refs/heads/team/main" };
  assert.deepEqual(await resolvePushTarget(repo), expected);
  const ask = await writeRemote(repo, "push");
  assert.equal(ask.code, "confirm-push");
  const result = await writeRemote(repo, "push-target", ask);
  assert.equal(result.code, "ok", result.message);
  assert.equal(ref(alternate, expected.ref), repo.head);
  sh(root, ["config", "branch.main.pushRemote", "origin"]);
  sh(root, ["config", "remote.origin.push", "main:explicit"]);
  assert.deepEqual(await resolvePushTarget(repo), { remote: "origin", ref: "refs/heads/explicit" });
  assert.equal(ref(origin, "main"), repo.head);
});

test("a reviewed force lease survives a background fetch and refuses someone else's push", async () => {
  const { root, source, origin } = fixture();
  const local = commit(root, "local", { files: { "local.txt": "local\n" } });
  const reviewed = commit(source, "remote to remove", { files: { "first.txt": "first\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  sh(root, ["fetch", "-q", "origin"]);
  const repo = await resolveRepo(root);
  const rejected = await writeRemote(repo, "push");
  assert.equal(rejected.code, "rejected", rejected.message);
  const ask = await writeRemote(repo, "review-force", { target: rejected.target });
  assert.equal(ask.code, "confirm-force", ask.message);
  assert.equal(ask.expected, reviewed);
  assert.deepEqual(ask.commits, [{ hash: reviewed, subject: "remote to remove" }]);
  const someone = commit(source, "someone else", { files: { "second.txt": "second\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  sh(root, ["fetch", "-q", "origin"]);
  globalThis.__gcExecCalls = [];
  try {
    const stale = await writeRemote(repo, "force-push", ask);
    assert.equal(stale.code, "stale", stale.message);
    const push = globalThis.__gcExecCalls.find((call) => call.args.includes("--porcelain") && call.args.includes("push"));
    assert.ok(push?.args.includes(`--force-with-lease=refs/heads/main:${reviewed}`));
  } finally {
    globalThis.__gcExecCalls = null;
  }
  assert.equal(ref(origin, "main"), someone);
  const updated = await writeRemote(repo, "review-force");
  assert.equal(updated.expected, someone);
  assert.deepEqual(updated.commits.map(({ hash }) => hash), [someone, reviewed]);
  assert.equal((await writeRemote(repo, "force-push", updated)).code, "ok");
  assert.equal(ref(origin, "main"), local);
});

test("staging runs while a real pre-push hook is waiting", async () => {
  const { root, origin } = fixture();
  const head = commit(root, "outgoing", { files: { "new.txt": "new\n" } });
  const repo = await resolveRepo(root);
  const gate = Promise.withResolvers();
  const held = enqueueGit(gitQueueKey(repo), () => gate.promise);
  const abandoned = writeRemote(repo, "push", {}, () => false);
  gate.resolve();
  await held;
  const refused = await abandoned;
  assert.equal(refused.code, "cancelled", refused.message);
  assert.notEqual(ref(origin, "main"), head);

  const path = join(root, ".git", "hooks", "pre-push");
  writeFileSync(path, [
    "#!/bin/sh", 'touch "$PWD/hook-started"', "n=0",
    'while test "$n" -lt 400; do',
    '  test ! -e "$PWD/hook-release" || exit 0',
    "  sleep 0.05", "  n=$((n + 1))", "done", "exit 1", "",
  ].join("\n"));
  chmodSync(path, 0o755);
  write(root, "stage-me.txt", "stage\n");
  const preview = await readChanges(repo);
  const staged = preview.entries.find((entry) => entry.path === "stage-me.txt");
  const pushing = writeRemote(repo, "push");
  try {
    const deadline = Date.now() + 25000;
    while (!existsSync(join(root, "hook-started")) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.ok(existsSync(join(root, "hook-started")), "the real hook started");
    const result = await writeChanges(repo, preview.review, "stage", [staged]);
    assert.equal(result.code, "ok", result.message);
    assert.equal(sh(root, ["diff", "--cached", "--name-only"]).trim(), "stage-me.txt");
    assert.notEqual(ref(origin, "main"), head, "the hook has yet to finish");
  } finally {
    write(root, "hook-release", "");
    await pushing;
  }
  assert.equal((await pushing).code, "ok");
  assert.equal(ref(origin, "main"), head);
});

test("a divergent pull offers a choice, then reports merge and rebase conflicts", async () => {
  for (const strategy of ["merge", "rebase"]) {
    const { root, source } = fixture();
    const local = commit(root, "local", { files: { "shared.txt": "local\n" } });
    const incoming = commit(source, "incoming", { files: { "shared.txt": "remote\n" } });
    sh(source, ["push", "-q", "origin", "main"]);
    const repo = await resolveRepo(root);
    const ask = await writeRemote(repo, "pull");
    assert.equal(ask.code, "choose-pull", ask.message);
    assert.equal(ask.tip, incoming);
    assert.equal(ref(root, "HEAD"), local);
    assert.equal(ask.changes.conflictCount, 0);
    const result = await writeRemote(repo, "pull", { ...ask, strategy });
    assert.equal(result.code, "conflict", result.message);
    assert.equal(result.changes.operation.name, strategy);
    assert.equal(result.changes.conflictCount, 1);
  }
});

test("fetch reports the commits origin moved ahead as behind", async () => {
  const { root, source } = fixture();
  for (let i = 0; i < 5; i++) commit(source, `incoming ${i}`, { files: { [`in${i}.txt`]: `${i}\n` } });
  sh(source, ["push", "-q", "origin", "main"]);
  const repo = await resolveRepo(root);
  assert.equal((await readChanges(repo)).behind, 0);
  const result = await fetchRemote(repo, () => true);
  assert.equal(result.code, "ok", result.message);
  assert.equal(result.changes.upstreamKnown, true);
  assert.equal(result.changes.behind, 5);
  assert.equal(result.changes.ahead, 0);
});

test("readRemotes reads the fetch URL of a partial clone", async () => {
  const origin = temp("gitstave-remote-bare-");
  sh(origin, ["init", "-qb", "main", "--bare"]);
  const source = initRepo(temp("gitstave-remote-source-"));
  commit(source, "base", { files: { "a.txt": "a\n" } });
  sh(source, ["push", "-q", origin, "main"]);
  sh(origin, ["config", "uploadpack.allowFilter", "true"]);
  const root = temp("gitstave-remote-partial-");
  sh(root, ["clone", "-q", "--filter=blob:none", "file://" + origin.replace(/\\/g, "/"), "."]);
  assert.match(sh(root, ["remote", "-v"]), /\(fetch\) \[blob:none\]/, "Git decorates the fetch line");
  const [remote] = await readRemotes(await resolveRepo(root));
  assert.equal(remote.name, "origin");
  assert.match(remote.url, /^file:\/\//);
  assert.deepEqual(remote.urls, [remote.url]);
  assert.equal(remote.pushUrl, null, "the push URL equals the fetch URL");
});

test("the header Fetch fetches every remote and reports a failing one", async () => {
  const { root, source } = fixture();
  const other = temp("gitstave-remote-other-");
  sh(other, ["init", "-qb", "main", "--bare"]);
  const tip = commit(source, "other only", { files: { "o.txt": "o\n" } });
  sh(source, ["push", "-q", other, "main"]);
  sh(root, ["remote", "add", "upstream", other]);
  const repo = await resolveRepo(root);
  const result = await writeRemote(repo, "fetch");
  assert.equal(result.code, "ok", result.message);
  assert.equal(result.message, "Fetched all remotes.");
  assert.equal(ref(root, "refs/remotes/upstream/main"), tip);

  sh(root, ["remote", "add", "broken", join(temp(), "missing")]);
  const failed = await writeRemote(repo, "fetch");
  assert.equal(failed.code, "git-error");
  assert.match(failed.message, /broken/);
});

test("a pull that merges names the remote-tracking branch", async () => {
  const { root, source } = fixture();
  commit(root, "local", { files: { "local.txt": "local\n" } });
  commit(source, "incoming", { files: { "incoming.txt": "remote\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  const repo = await resolveRepo(root);
  const ask = await writeRemote(repo, "pull");
  assert.equal(ask.code, "choose-pull", ask.message);
  const result = await writeRemote(repo, "pull", { ...ask, strategy: "merge" });
  assert.equal(result.code, "ok", result.message);
  assert.equal(sh(root, ["log", "-1", "--format=%s"]).trim(), "Merge remote-tracking branch 'origin/main'");
  sh(root, ["checkout", "-q", "-b", "work", "--track", "origin/main"]);
  commit(root, "work", { files: { "work.txt": "work\n" } });
  commit(source, "more", { files: { "more.txt": "more\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  const work = await resolveRepo(root);
  const again = await writeRemote(work, "pull");
  assert.equal(again.code, "choose-pull", again.message);
  const merged = await writeRemote(work, "pull", { ...again, strategy: "merge" });
  assert.equal(merged.code, "ok", merged.message);
  assert.equal(sh(root, ["log", "-1", "--format=%s"]).trim(), "Merge remote-tracking branch 'origin/main' into work");
});

test("a pull that merges checks isCurrent after its last Git read, right before the merge", async () => {
  const { root, source } = fixture();
  commit(root, "local", { files: { "local.txt": "local\n" } });
  commit(source, "incoming", { files: { "incoming.txt": "remote\n" } });
  sh(source, ["push", "-q", "origin", "main"]);
  const repo = await resolveRepo(root);
  const ask = await writeRemote(repo, "pull");
  assert.equal(ask.code, "choose-pull", ask.message);
  const log = [];
  globalThis.__gcExecLog = log;
  let result;
  try {
    result = await writeRemote(repo, "pull", { ...ask, strategy: "merge" }, () => { log.push(["isCurrent"]); return true; });
  } finally {
    globalThis.__gcExecLog = null;
  }
  assert.equal(result.code, "ok", result.message);
  const merge = log.findIndex((entry) => entry.includes("merge") && entry.includes("--no-edit"));
  assert.ok(merge > 0, "the merge ran");
  assert.deepEqual(log[merge - 1], ["isCurrent"], "nothing ran between the last check and the merge");
});
