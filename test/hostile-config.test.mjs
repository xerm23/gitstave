// Hostile user config (audit I5): the core reads and writes repeated under
// repo-local settings that change what Git prints - prefixes, color, external
// diff and textconv drivers, blank context, signatures, the log output
// encoding, CRLF blobs and a non-UTF-8 file. Guards the fixes for H1-H5 and
// L1. Other audit fixes have their tests in the suites of the modules they
// changed: merge messages in commit-actions.test.js, the partial-clone remote
// in remote.test.js, exact conflict markers in conflict-blocks.test.mjs.
// Run: node --import ./test/stubs/hooks.mjs --test test/hostile-config.test.mjs
import "./app-home.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, initRepo, sh, temp, write } from "./helpers.js";
import { commitDetails, commitDiff, historySnapshot, resolveRepo } from "../mods/gitstave/history.js";
import { changeDiff, headCommitMessage, readChanges, writeDiffLines } from "../mods/gitstave/changes.js";
import { listStashes, stashFileDiff, stashFiles } from "../mods/gitstave/stashes.js";
import { parseDiffRows } from "../mods/gitstave/ui/diff-rows.js";

after(cleanup);

const ESC = "\u001b";
const text = (...rows) => rows.join("\n") + "\n";
const SIX = text("one", "two", "three", "four", "five", "six");
const SIX_EDITED = text("one", "TWO", "three", "four", "five", "SIX");
const SIX_STAGED = text("one", "two", "three", "four", "five", "SIX");

function repoWith(config = {}) {
  const dir = initRepo(temp("gitstave-hostile-"));
  for (const [key, value] of Object.entries(config)) sh(dir, ["config", key, value]);
  return dir;
}

function commitAll(dir, message = "commit") {
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-q", "-m", message]);
}

const blob = (dir, path) => execFileSync("git", ["show", `:${path}`], { cwd: dir });
const file = (dir, path) => readFileSync(join(dir, ...path.split("/")));
function rowsOf(patch) {
  const all = String(patch).replace(/\n$/, "").split("\n");
  return all.slice(all.findIndex((line) => line.startsWith("@@")));
}

// Reads the file's unstaged diff and runs a line action on the displayed rows
// that `pick` selects (CR stripped before the test).
async function lineAction(dir, path, action, pick) {
  const repo = await resolveRepo(dir);
  const changes = await readChanges(repo);
  const entry = changes.entries.find((e) => e.key === `unstaged:${path}`);
  assert.ok(entry, `no unstaged row for ${path}`);
  const diff = await changeDiff(repo, entry);
  assert.equal(diff.kind, "text");
  const picked = rowsOf(diff.text)
    .map((row, i) => (pick(row.replace(/\r$/, "")) ? i : -1))
    .filter((i) => i >= 0);
  assert.ok(picked.length, `nothing picked in ${diff.text}`);
  return { diff, result: await writeDiffLines(repo, changes.review, entry, action, diff.text, picked) };
}
const sixPair = (row) => row === "-six" || row === "+SIX";
const twoPair = (row) => row === "-two" || row === "+TWO";

for (const key of ["diff.noprefix", "diff.mnemonicPrefix"]) {
  test(`${key}: line Stage and Discard touch only sub/a.txt beside an identical a.txt`, async () => {
    const dir = repoWith({ [key]: "true" });
    write(dir, "a.txt", SIX);
    write(dir, "sub/a.txt", SIX);
    commitAll(dir, "base");
    write(dir, "a.txt", SIX_EDITED);
    write(dir, "sub/a.txt", SIX_EDITED);

    const staged = await lineAction(dir, "sub/a.txt", "stage", sixPair);
    assert.equal(staged.result.code, "ok", staged.result.message);
    assert.equal(blob(dir, "sub/a.txt").toString(), SIX_STAGED);
    assert.equal(blob(dir, "a.txt").toString(), SIX);

    const discarded = await lineAction(dir, "sub/a.txt", "discard", twoPair);
    assert.equal(discarded.result.code, "ok", discarded.result.message);
    assert.equal(file(dir, "sub/a.txt").toString(), SIX_STAGED);
    assert.equal(file(dir, "a.txt").toString(), SIX_EDITED);
    assert.equal(blob(dir, "a.txt").toString(), SIX);
  });
}

test("color.ui=always: diffs, line Stage, History and stash reads carry no escapes", async () => {
  const dir = repoWith({ "color.ui": "always" });
  write(dir, "p.txt", SIX);
  commitAll(dir, "base");
  write(dir, "p.txt", SIX_EDITED);
  const staged = await lineAction(dir, "p.txt", "stage", sixPair);
  assert.ok(!staged.diff.text.includes(ESC));
  assert.equal(staged.result.code, "ok", staged.result.message);
  assert.equal(blob(dir, "p.txt").toString(), SIX_STAGED);
  commitAll(dir, "edit");

  const repo = await resolveRepo(dir);
  const snapshot = await historySnapshot(repo, "current");
  assert.ok(!JSON.stringify(snapshot).includes(ESC));
  const head = sh(dir, ["rev-parse", "HEAD"]).trim();
  const details = await commitDetails(repo, head);
  assert.ok(!JSON.stringify(details).includes(ESC));
  assert.deepEqual(details.files.map((f) => f.path), ["p.txt"]);
  const diff = await commitDiff(repo, head, null, details.files[0]);
  assert.ok(!JSON.stringify(diff).includes(ESC));
  assert.ok(diff.rows.some((row) => row.kind === "+" && row.text === "TWO"));

  write(dir, "p.txt", "stashed\n");
  sh(dir, ["stash", "push", "-q", "-m", "colored"]);
  const { list } = await listStashes(repo);
  assert.equal(list.length, 1);
  assert.match(list[0].message, /colored/);
  assert.ok(!JSON.stringify(list).includes(ESC));
  const files = await stashFiles(repo, list[0].oid);
  const stashDiff = await stashFileDiff(repo, list[0].oid, files[0]);
  assert.equal(stashDiff.kind, "text");
  assert.ok(!stashDiff.text.includes(ESC));
  assert.match(stashDiff.text, /\+stashed/);
});

test("diff.external: changeDiff stays a unified diff and line Stage works", async () => {
  const dir = repoWith({ "diff.external": "echo EXTERNAL" });
  write(dir, "p.txt", SIX);
  commitAll(dir, "base");
  write(dir, "p.txt", SIX_EDITED);
  const staged = await lineAction(dir, "p.txt", "stage", sixPair);
  assert.doesNotMatch(staged.diff.text, /EXTERNAL/);
  assert.match(staged.diff.text, /^@@ /m);
  assert.equal(staged.result.code, "ok", staged.result.message);
  assert.equal(blob(dir, "p.txt").toString(), SIX_STAGED);
});

test("textconv driver: line Stage applies to the stored blob", async () => {
  const dir = repoWith({ "diff.shout.textconv": "sed s/^/CONV-/" });
  write(dir, ".gitattributes", "*.txt diff=shout\n");
  write(dir, "p.txt", SIX);
  commitAll(dir, "base");
  write(dir, "p.txt", SIX_EDITED);
  const staged = await lineAction(dir, "p.txt", "stage", sixPair);
  assert.doesNotMatch(staged.diff.text, /CONV-/);
  assert.equal(staged.result.code, "ok", staged.result.message);
  assert.equal(blob(dir, "p.txt").toString(), SIX_STAGED);
});

test("diff.suppressBlankEmpty: blank context rows keep their line numbers", async () => {
  const dir = repoWith({ "diff.suppressBlankEmpty": "true" });
  write(dir, "p.txt", "one\n\nthree\nfour\n");
  commitAll(dir, "base");
  write(dir, "p.txt", "one\n\nthree\nFOUR\n");
  const repo = await resolveRepo(dir);
  const changes = await readChanges(repo);
  const diff = await changeDiff(repo, changes.entries.find((e) => e.key === "unstaged:p.txt"));
  const rows = parseDiffRows(diff.text).filter((row) => row.kind !== "@");
  assert.deepEqual(rows.map((row) => [row.kind, row.number]), [[" ", 1], [" ", 2], [" ", 3], ["-", 4], ["+", 4]]);
});

test("log.showSignature: History and commit details read a signed commit", async (t) => {
  const dir = repoWith({ "log.showSignature": "true" });
  write(dir, "p.txt", "one\n");
  commitAll(dir, "base");
  write(dir, "p.txt", "two\n");
  sh(dir, ["add", "-A"]);
  let signed = false;
  try {
    const key = join(temp("gitstave-key-"), "id");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "ignore" });
    sh(dir, ["config", "gpg.format", "ssh"]);
    sh(dir, ["config", "user.signingkey", key]);
    sh(dir, ["commit", "-q", "-S", "-m", "signed"]);
    signed = true;
  } catch {}
  // An unsigned commit prints no signature text, so it would pass without
  // the fix.
  if (!signed) return t.skip("no ssh-keygen or no SSH signing in this Git");
  const repo = await resolveRepo(dir);
  const snapshot = await historySnapshot(repo, "current");
  const head = sh(dir, ["rev-parse", "HEAD"]).trim();
  assert.ok(JSON.stringify(snapshot).includes(head));
  assert.doesNotMatch(JSON.stringify(snapshot), /Good "git"|principal|gpg\./i);
  const details = await commitDetails(repo, head);
  assert.deepEqual(details.files.map((f) => f.path), ["p.txt"]);
  assert.doesNotMatch(JSON.stringify(details), /Good "git"|principal|gpg\./i);
});

test("i18n.logOutputEncoding=ISO-8859-1: details and the amend prefill keep a UTF-8 message", async () => {
  const dir = repoWith();
  write(dir, "p.txt", "one\n");
  const message = "Caf\u00e9 \u00fcber na\u00efve";
  commitAll(dir, message);
  sh(dir, ["config", "i18n.logOutputEncoding", "ISO-8859-1"]);
  const repo = await resolveRepo(dir);
  const head = sh(dir, ["rev-parse", "HEAD"]).trim();
  const details = await commitDetails(repo, head);
  assert.ok(!JSON.stringify(details).includes("\ufffd"));
  assert.ok(JSON.stringify(details).includes(message));
  assert.equal(await headCommitMessage(repo, { raw: true }), message);
});

test("core.autocrlf=false with a CRLF blob: line Stage and Discard keep CRLF", async () => {
  const dir = repoWith();
  const crlf = (value) => value.replace(/\n/g, "\r\n");
  write(dir, "p.txt", crlf(SIX));
  commitAll(dir, "base");
  write(dir, "p.txt", crlf(SIX_EDITED));

  const staged = await lineAction(dir, "p.txt", "stage", sixPair);
  assert.equal(staged.result.code, "ok", staged.result.message);
  assert.equal(blob(dir, "p.txt").toString(), crlf(SIX_STAGED));

  const discarded = await lineAction(dir, "p.txt", "discard", twoPair);
  assert.equal(discarded.result.code, "ok", discarded.result.message);
  assert.equal(file(dir, "p.txt").toString(), crlf(SIX_STAGED));
});

test("Latin-1 file: line Stage is refused as unsupported and the index is unchanged", async () => {
  const dir = repoWith();
  write(dir, "l.txt", Buffer.from("caf\xe9\nline\n", "latin1"));
  commitAll(dir, "base");
  write(dir, "l.txt", Buffer.from("caf\xe9\nLINE\n", "latin1"));
  const before = blob(dir, "l.txt");
  const { result } = await lineAction(dir, "l.txt", "stage", (row) => row === "+LINE");
  assert.equal(result.code, "unsupported");
  assert.deepEqual(blob(dir, "l.txt"), before);
});
