import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveRepo } from "../git.js";
import { enqueueGit, gitQueueKey, readChanges, writeChanges } from "../changes.js";
import { resolvePushTarget, writeRemote } from "../remote.js";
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
    const push = globalThis.__gcExecCalls.find((call) => call.args[0] === "push");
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
