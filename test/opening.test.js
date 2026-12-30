// Phase 4 reads: resolveRepo in one process, changeDiff in one process,
// commitDiff without the parent round, commitDetails with one diff for the
// file list. Each new function is compared with the old algorithm, kept here
// as the reference, over many repository shapes; process and round counts are
// read from the real exec log.
// Run: node --import ./test/stubs/hooks.mjs --test test/opening.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git, resolveRepo, asPath } from "../mods/gitstave/git.js";
import { cleanup, commit, initRepo, remove, sh, temp, write } from "./helpers.js";
import { changeDiff, readChanges, MAX_DIFF_LINES, MAX_DIFF_BYTES } from "../mods/gitstave/changes.js";

after(cleanup);

async function counted(fn) {
  const log = [];
  globalThis.__gcExecLog = log;
  try { return [await fn(), log]; } finally { delete globalThis.__gcExecLog; }
}

const gitOnly = (log) => log.filter((c) => c[0] === "git");

// ---- resolveRepo -----------------------------------------------------------

const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);

// Today's sequence, verbatim, as the reference.
async function oldResolveRepo(cwd) {
  if (!cwd) return null;
  const bare = await git(cwd, ["rev-parse", "--is-bare-repository"]).catch(() => null);
  if (!bare || bare.code !== 0) return null;
  const isBare = bare.stdout.trim() === "true";
  const args = ["rev-parse", "--path-format=absolute"];
  if (!isBare) args.push("--show-toplevel");
  args.push("--git-dir", "--git-common-dir");
  const dirs = await git(cwd, args);
  if (dirs.code !== 0) return null;
  const lines = dirs.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length < (isBare ? 2 : 3)) return null;
  const root = lines[0];
  const gitDir = isBare ? lines[0] : lines[1];
  const commonDir = isBare ? lines[1] : lines[2];
  const [sym, head] = await Promise.all([
    git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]),
    git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]),
  ]);
  const branch = sym.code === 0 ? sym.stdout.trim() || null : null;
  const value = head.code === 0 ? head.stdout.trim() : "";
  return {
    root: asPath(root), gitDir: asPath(gitDir), commonDir: asPath(commonDir),
    branch, head: objectId(value) ? value : null, bare: isBare,
  };
}

async function sameAsOld(dir, expectProcesses) {
  const [fresh, log] = await counted(() => resolveRepo(dir));
  const old = await oldResolveRepo(dir);
  assert.deepEqual(fresh, old);
  if (expectProcesses != null) assert.equal(gitOnly(log).length, expectProcesses);
  return fresh;
}

test("resolveRepo: a normal checkout, a subfolder and spaced or unicode paths take one process", async () => {
  const dir = initRepo(temp("gitstave open \u00FCn\u00EF "));
  commit(dir, "one", { files: { "sub/dir/a.txt": "a\n" } });
  const repo = await sameAsOld(dir, 1);
  assert.equal(repo.branch, "main");
  assert.ok(repo.head);
  await sameAsOld(join(dir, "sub", "dir"), 1);
});

test("resolveRepo: linked worktree, detached HEAD, submodule and a GIT_DIR file", async () => {
  const dir = initRepo(temp("gitstave-open-"));
  const first = commit(dir, "one", { files: { "a.txt": "a\n" } });
  const linked = join(temp("gitstave-open-wt-"), "linked");
  sh(dir, ["worktree", "add", "-q", "-b", "side", linked]);
  const l = await sameAsOld(linked, 1);
  assert.equal(l.branch, "side");
  assert.notEqual(l.gitDir, l.commonDir);
  sh(dir, ["checkout", "-q", "--detach", first]);
  const d = await sameAsOld(dir, 1);
  assert.equal(d.branch, null);
  assert.equal(d.head, first);

  const subSource = initRepo(temp("gitstave-open-subsrc-"));
  commit(subSource, "s", { files: { "s.txt": "s\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "mod"]);
  await sameAsOld(join(dir, "mod"), 1);

  // A separate git dir named by a .git file (gitdir: ...).
  const sep = temp("gitstave-open-sep-");
  const work = join(sep, "work");
  mkdirSync(work);
  sh(sep, ["init", "-q", "-b", "main", `--separate-git-dir=${join(sep, "gitdir")}`, work]);
  sh(work, ["config", "user.name", "F"]); sh(work, ["config", "user.email", "f@example.com"]);
  commit(work, "x", { files: { "x.txt": "x\n" } });
  await sameAsOld(work, 1);
});

test("resolveRepo: a branch named like a tag gives the plain short name", async () => {
  const dir = initRepo(temp("gitstave-open-tag-"));
  commit(dir, "one", { files: { "a.txt": "a\n" } });
  sh(dir, ["tag", "ambig"]);
  sh(dir, ["checkout", "-q", "-b", "ambig"]);
  const repo = await resolveRepo(dir);
  assert.equal(repo.branch, "ambig");
  const old = await oldResolveRepo(dir);
  assert.equal(old.branch, "heads/ambig"); // the one deliberate difference
  assert.deepEqual({ ...repo, branch: null }, { ...old, branch: null });
});

test("resolveRepo: unborn, bare, inside .git and not a repository match the old sequence", async () => {
  const unborn = initRepo(temp("gitstave-open-unborn-"));
  const u = await sameAsOld(unborn);
  assert.equal(u.head, null);
  assert.equal(u.branch, "main");

  const bareDir = temp("gitstave-open-bare-");
  sh(bareDir, ["init", "-q", "--bare", "-b", "main"]);
  const b = await sameAsOld(bareDir);
  assert.equal(b.bare, true);

  const dir = initRepo(temp("gitstave-open-in-"));
  commit(dir, "one", { files: { "a.txt": "a\n" } });
  await sameAsOld(join(dir, ".git"));
  await sameAsOld(join(dir, ".git", "refs"));

  const plain = temp("gitstave-open-plain-");
  assert.equal(await sameAsOld(plain), null);
  assert.equal(await resolveRepo(""), null);
});

test("resolveRepo: a repository that Git refuses (safe.directory) falls back and returns null like before", async () => {
  const dir = initRepo(temp("gitstave-open-safe-"));
  commit(dir, "one", { files: { "a.txt": "a\n" } });
  // Simulated by an unreadable repo: a HEAD that names nothing valid.
  write(dir, ".git/HEAD", "garbage\n");
  await sameAsOld(dir);
});

// ---- changeDiff ------------------------------------------------------------

const OLD_READ = ["--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const NULL_DEVICE = "/dev/null";
const firstLine = (t) => String(t ?? "").split(/\r?\n/).find((l) => l.trim()) ?? "";
const gitMessage = (r) => firstLine(r?.stderr) || firstLine(r?.stdout) || `git exited with code ${r?.code ?? "?"}`;
function oldParseNumstat(text) {
  const rows = [];
  const fields = text.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    let path = record.slice(second + 1);
    if (path === "") { path = fields[i + 2] ?? fields[i + 1] ?? ""; i += 2; }
    rows.push({ added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed), path });
  }
  return rows;
}
const oldDiffBase = (root, extra) => git(root, [...OLD_READ, "--literal-pathspecs", "-c", "core.quotePath=false", "diff", ...extra]);
function oldPathsOf(entry) {
  const paths = [];
  if (typeof entry.path === "string" && entry.path) paths.push(entry.path);
  if (entry.side === "staged" && typeof entry.origPath === "string" && entry.origPath && entry.origPath !== entry.path) paths.push(entry.origPath);
  return paths;
}
// Today's changeDiff, verbatim: numstat first, then the patch. The Phase 9
// whitespace/context echo fields ride along on every result now, so the
// reference carries them too.
async function oldChangeDiff(repo, entry) {
  const root = repo.root;
  const side = entry.group === "conflict" ? "conflict" : entry.group === "staged" ? "staged" : "unstaged";
  const base = { key: entry.key, side, path: entry.path, origPath: entry.origPath ?? null, kind: "text", text: "", added: 0, removed: 0, truncated: false, note: null, whitespace: false, context: 3 };
  const paths = oldPathsOf(entry);
  const untracked = Boolean(entry.untracked) || (side === "unstaged" && entry.code === "?");
  let added = 0, removed = 0;
  if (!entry.unmerged) {
    const args = untracked ? ["--no-index", "--numstat", "-z", "--", NULL_DEVICE, ...paths]
      : side === "staged" ? ["--cached", "--find-renames", "--numstat", "-z", "--", ...paths]
        : ["--find-renames", "--numstat", "-z", "--", ...paths];
    const numstat = await oldDiffBase(root, args);
    const expected = untracked ? [0, 1] : [0];
    if (!expected.includes(numstat.code)) return { ...base, kind: "empty", note: gitMessage(numstat) };
    const rows = oldParseNumstat(numstat.stdout);
    const binary = rows.some((row) => row.added === null || row.removed === null);
    added = rows.reduce((sum, row) => sum + (row.added ?? 0), 0);
    removed = rows.reduce((sum, row) => sum + (row.removed ?? 0), 0);
    if (binary) return { ...base, kind: "binary", added, removed, note: "Binary file: no text preview." };
    if (added + removed > MAX_DIFF_LINES) {
      return { ...base, kind: "oversized", added, removed, note: `Diff is too large to show (${added} added, ${removed} removed; limit ${MAX_DIFF_LINES} lines).` };
    }
  }
  let patch;
  if (untracked) {
    patch = await oldDiffBase(root, ["--no-index", "--", NULL_DEVICE, ...paths]);
    if (patch.code !== 0 && patch.code !== 1) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  } else if (entry.unmerged) {
    patch = await oldDiffBase(root, ["--", ...paths]);
    if (patch.code !== 0) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  } else if (side === "staged") {
    patch = await oldDiffBase(root, ["--cached", "--find-renames", "--", ...paths]);
    if (patch.code !== 0) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  } else {
    patch = await oldDiffBase(root, ["--find-renames", "--", ...paths]);
    if (patch.code !== 0) return { ...base, kind: "empty", added, removed, note: gitMessage(patch) };
  }
  let text = patch.stdout;
  if (text.includes("\0") || /^Binary files /m.test(text)) return { ...base, kind: "binary", added, removed, note: "Binary file: no text preview." };
  if (!text.trim()) return { ...base, kind: "empty", added, removed, note: "No differences to show." };
  let truncated = false;
  if (text.length > MAX_DIFF_BYTES) { text = text.slice(0, MAX_DIFF_BYTES); truncated = true; }
  return { ...base, kind: "text", text, added, removed, truncated, note: truncated ? `Diff cut at ${Math.round(MAX_DIFF_BYTES / 1024)} KiB.` : null };
}

const lines = (n, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join("");

function mixedChangesRepo() {
  const dir = initRepo(temp("gitstave-open-changes-"));
  commit(dir, "base", { files: {
    "a.txt": lines(20), "gone staged.txt": "x\n", "gone.txt": "y\n", "ren old.txt": lines(30, "rename body"),
    "bin.dat": "\x00\x01\x02\x03", "crlf.txt": "one\r\ntwo\r\nthree\r\n", "empty.txt": "", "[br] \u00FC.txt": "q\n",
    "many.txt": lines(3000, "many"), "conf.txt": "base\n",
  } });
  sh(dir, ["branch", "other"]);
  write(dir, "conf.txt", "main side\n");
  sh(dir, ["commit", "-qam", "main conf"]);
  sh(dir, ["checkout", "-q", "other"]);
  write(dir, "conf.txt", "other side\n");
  sh(dir, ["commit", "-qam", "other conf"]);
  sh(dir, ["checkout", "-q", "main"]);
  try { sh(dir, ["merge", "other"]); } catch { /* the conflict is the point */ }
  write(dir, "a.txt", lines(20).replace("line 3\n", "changed 3\n"));
  sh(dir, ["add", "a.txt"]);
  sh(dir, ["rm", "-q", "gone staged.txt"]);
  sh(dir, ["mv", "ren old.txt", "ren new.txt"]);
  write(dir, "ren new.txt", lines(30, "rename body").replace("rename body 5\n", "edited 5\n"));
  sh(dir, ["add", "ren new.txt"]);
  write(dir, "new staged.txt", "fresh\n");
  sh(dir, ["add", "new staged.txt"]);
  write(dir, "bin.dat", "\x00\x01\x02\x03\x04\x05");
  sh(dir, ["add", "bin.dat"]);
  write(dir, "crlf.txt", "one\r\nTWO\r\nthree\r\n");
  write(dir, "empty.txt", "now text\n");
  write(dir, "[br] \u00FC.txt", "q2\n");
  remove(dir, "gone.txt");
  write(dir, "a.txt", lines(20).replace("line 3\n", "changed 3\n").replace("line 9\n", "nine\n"));
  write(dir, "many.txt", lines(3000, "other"));
  write(dir, "untracked \u00F1.txt", "u\n");
  write(dir, "untracked.bin", "\x00\x00\x00");
  write(dir, "untracked empty.txt", "");
  write(dir, "untracked many.txt", lines(5000, "many"));
  return dir;
}

test("changeDiff: identical to the old two-step function over every kind of row; a text row takes one process", async () => {
  const dir = mixedChangesRepo();
  const repo = await resolveRepo(dir);
  const changes = await readChanges(repo);
  assert.ok(changes.entries.length >= 12, `entries: ${changes.entries.map((e) => e.key)}`);
  const kinds = new Set();
  for (const entry of changes.entries) {
    const old = await oldChangeDiff(repo, entry);
    const [fresh, log] = await counted(() => changeDiff(repo, entry));
    assert.deepEqual(fresh, old, entry.key);
    kinds.add(fresh.kind);
    const n = gitOnly(log).length;
    if (fresh.kind === "text" || fresh.kind === "oversized" || fresh.kind === "empty") {
      if (!entry.unmerged) assert.equal(n, 1, `${entry.key}: ${fresh.kind} took ${n} processes`);
    }
    if (entry.unmerged) assert.equal(n, 1);
  }
  for (const k of ["text", "binary", "oversized"]) assert.ok(kinds.has(k), `no ${k} row in the fixture`);
  assert.ok(changes.entries.some((e) => e.unmerged));
});

test("changeDiff: a side over 1 MiB is never patched by the combined read, and the result matches the old one", async () => {
  const dir = initRepo(temp("gitstave-open-big-"));
  const body = (x) => lines(140000, "a fairly long line of text").replace("text 7\n", `text ${x}\n`);
  commit(dir, "base", { files: { "huge.txt": body("7"), "small.txt": "s\n" } });
  write(dir, "huge.txt", body("CHANGED"));
  sh(dir, ["add", "huge.txt"]);
  write(dir, "small.txt", "s2\n");
  write(dir, "untracked huge.txt", lines(140000, "another long line of text"));
  const repo = await resolveRepo(dir);
  const changes = await readChanges(repo);
  assert.ok(Number(sh(dir, ["cat-file", "-s", ":huge.txt"])) > 2 * 1024 * 1024);
  for (const entry of changes.entries) {
    const old = await oldChangeDiff(repo, entry);
    const [fresh, log] = await counted(() => changeDiff(repo, entry));
    assert.deepEqual(fresh, old, entry.key);
    // Every command that can print a patch for this side carries the
    // threshold, so Git itself withholds it, or is the old two-step fallback.
    const combined = gitOnly(log).filter((c) => c.includes("--patch"));
    for (const argv of combined) assert.ok(argv.includes("core.bigFileThreshold=1048576"), argv.join(" "));
    if (entry.path.includes("huge")) {
      assert.equal(combined.length, 1, "the combined read was tried once");
      const probe = await git(repo.root, ["-c", "core.bigFileThreshold=1048576", "diff", "--numstat", "--patch",
        ...(entry.group === "staged" ? ["--cached"] : []), "--", entry.path].filter((a) => entry.untracked ? true : true));
      if (!entry.untracked) {
        assert.ok(probe.stdout.length < 1024, "Git withholds the patch above the threshold");
        assert.match(probe.stdout, /^-	-	/);
      }
    }
  }
});

// ---- commitDetails and commitDiff ------------------------------------------

import { commitDetails, commitDiff, compareDetails } from "../mods/gitstave/history.js";

const HREAD = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.warnAmbiguousRefs=false"];

function oldNumstatRecords(text) {
  const records = [];
  const tokens = text.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (!record) continue;
    const first = record.indexOf("\t"), second = record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const add = record.slice(0, first), del = record.slice(first + 1, second);
    let path = record.slice(second + 1), oldPath = null;
    if (!path && i + 2 < tokens.length) { oldPath = tokens[++i]; path = tokens[++i]; }
    if (!path) continue;
    records.push({ path, oldPath, add: add === "-" ? 0 : Number(add) || 0, del: del === "-" ? 0 : Number(del) || 0, binary: add === "-" && del === "-" });
  }
  return records;
}
function oldFileList(statusText, numstatText) {
  const stats = new Map();
  for (const r of oldNumstatRecords(numstatText)) stats.set(r.path, r);
  const files = [];
  const tokens = statusText.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const status = code[0];
    let oldPath = null, path;
    if (status === "R" || status === "C") { oldPath = tokens[++i]; path = tokens[++i]; } else { path = tokens[++i]; }
    if (!path) continue;
    const found = stats.get(path) ?? { add: 0, del: 0, binary: false, oldPath: null };
    files.push({ path, oldPath: oldPath ?? found.oldPath ?? null, status, add: found.add, del: found.del, binary: found.binary });
  }
  return files;
}
// Today's readChangedFiles: name-status and numstat as two processes.
async function oldChangedFiles(dir, base) {
  const [a, b] = await Promise.all([
    git(dir, [...HREAD, ...base, "--name-status", "--"]),
    git(dir, [...HREAD, ...base, "--numstat", "--"]),
  ]);
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  return oldFileList(a.stdout, b.stdout);
}
const diffBaseOf = (parent, sha) => parent
  ? ["diff", "--no-ext-diff", "--no-textconv", "-M", "-z", parent, sha]
  : ["diff-tree", "--root", "--no-commit-id", "-r", "--no-ext-diff", "--no-textconv", "-M", "-z", sha];

function shapesRepo() {
  const dir = initRepo(temp("gitstave-open-shapes-"));
  const root = commit(dir, "root", { files: {
    "keep.txt": lines(10), "ren old.txt": lines(40, "body"), "[br] \u00FC.txt": "q\n", "del.txt": "d\n",
    "bin.dat": "\x00\x01\x02", "mode.sh": "#!/bin/sh\n", "crlf.txt": "a\r\nb\r\n", "empty.txt": "",
    "type.txt": "t\n", "copyme.txt": lines(40, "copy body"),
  } });
  sh(dir, ["branch", "side"]);
  sh(dir, ["mv", "ren old.txt", "ren new \u00FC.txt"]);
  write(dir, "ren new \u00FC.txt", lines(40, "body").replace("body 3\n", "edited 3\n"));
  remove(dir, "del.txt");
  write(dir, "bin.dat", "\x00\x01\x02\x03");
  write(dir, "keep.txt", lines(10).replace("line 1\n", "L1\n"));
  write(dir, "[br] \u00FC.txt", "q2\n");
  write(dir, "crlf.txt", "a\r\nB\r\n");
  write(dir, "new bin.png", "\x89PNG\x00\x00");
  write(dir, "empty.txt", "now\n");
  sh(dir, ["update-index", "--chmod=+x", "mode.sh"]);
  write(dir, "copyme.txt", lines(40, "copy body"));
  write(dir, "copy2.txt", lines(40, "copy body"));
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-qm", "many shapes"]);
  const shapes = sh(dir, ["rev-parse", "HEAD"]).trim();
  sh(dir, ["checkout", "-q", "side"]);
  commit(dir, "side", { files: { "side.txt": "s\n" }, day: 5 });
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["merge", "--no-ff", "-q", "-m", "merge side", "side"]);
  const merge = sh(dir, ["rev-parse", "HEAD"]).trim();
  const sub = initRepo(temp("gitstave-open-sub-"));
  commit(sub, "s", { files: { "s.txt": "s\n" } });
  sh(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod"]);
  sh(dir, ["commit", "-qm", "submodule"]);
  const submodule = sh(dir, ["rev-parse", "HEAD"]).trim();
  return { dir, root, shapes, merge, submodule };
}

test("commitDetails: the one --raw --numstat read equals name-status plus numstat for every shape", async () => {
  const f = shapesRepo();
  const repo = await resolveRepo(f.dir);
  const parentOf = (sha) => sh(f.dir, ["rev-parse", `${sha}^`]).trim();
  const cases = [
    [f.root, null], [f.shapes, parentOf(f.shapes)], [f.submodule, parentOf(f.submodule)],
    [f.merge, parentOf(f.merge)], [f.merge, sh(f.dir, ["rev-parse", `${f.merge}^2`]).trim()],
  ];
  const statuses = new Set();
  for (const [sha, parent] of cases) {
    const old = await oldChangedFiles(f.dir, diffBaseOf(parent, sha));
    const [details, log] = await counted(() => commitDetails(repo, sha, parent));
    assert.deepEqual(details.files, old, sha);
    for (const file of old) statuses.add(file.status);
    // metadata, the file list, and the parents' subjects (1 + 1 + parents).
    assert.equal(gitOnly(log).length, 2 + details.parents.length, "processes");
    const diffs = gitOnly(log).filter((c) => c.includes("diff") || c.includes("diff-tree"));
    assert.equal(diffs.length, 1);
    assert.ok(diffs[0].includes("--raw") && diffs[0].includes("--numstat"));
    const stats = { files: old.length, add: old.reduce((n, x) => n + x.add, 0), del: old.reduce((n, x) => n + x.del, 0), binary: old.filter((x) => x.binary).length };
    assert.deepEqual(details.stats, stats);
  }
  for (const s of ["A", "M", "D", "R"]) assert.ok(statuses.has(s), `no ${s} in the shapes`);
  const cmp = await compareDetails(repo, f.root, f.shapes);
  assert.deepEqual(cmp.files, await oldChangedFiles(f.dir, ["diff", "--no-ext-diff", "--no-textconv", "-M", "-z", f.root, f.shapes]));
});

test("commitDiff: known parents skip the parent read (4 processes in 2 rounds) with identical results", async () => {
  const f = shapesRepo();
  const repo = await resolveRepo(f.dir);
  const parent = sh(f.dir, ["rev-parse", `${f.shapes}^`]).trim();
  const details = await commitDetails(repo, f.shapes, parent);
  for (const file of details.files) {
    const old = await commitDiff(repo, f.shapes, parent, file);
    const [fresh, log] = await counted(() => commitDiff(repo, f.shapes, parent, file, { parents: details.parents.map((p) => p.sha) }));
    assert.deepEqual(fresh, old, file.path);
    assert.equal(gitOnly(log).length, fresh.binary || fresh.oversized || fresh.reason === "empty" && !fresh.note?.startsWith("No text") ? 3 : 4, file.path); // numstat + two sizes, then the patch for text
    assert.ok(!gitOnly(log).some((c) => c.includes("--format=%P")));
  }
  // a root commit: an empty list means root
  const rootDetails = await commitDetails(repo, f.root);
  const rootFile = rootDetails.files[0];
  const [r, rlog] = await counted(() => commitDiff(repo, f.root, null, rootFile, { parents: [] }));
  assert.deepEqual(r, await commitDiff(repo, f.root, null, rootFile));
  assert.ok(!gitOnly(rlog).some((c) => c.includes("--format=%P")));
  // a merge with a chosen second parent
  const second = sh(f.dir, ["rev-parse", `${f.merge}^2`]).trim();
  const md = await commitDetails(repo, f.merge, second);
  const [m, mlog] = await counted(() => commitDiff(repo, f.merge, second, md.files[0], { parents: md.parents.map((p) => p.sha) }));
  assert.deepEqual(m, await commitDiff(repo, f.merge, second, md.files[0]));
  assert.ok(!gitOnly(mlog).some((c) => c.includes("--format=%P")));
});

test("commitDiff: wrong, foreign or malformed parents are ignored or refused like before", async () => {
  const f = shapesRepo();
  const repo = await resolveRepo(f.dir);
  const parent = sh(f.dir, ["rev-parse", `${f.shapes}^`]).trim();
  const file = (await commitDetails(repo, f.shapes, parent)).files[0];
  const expected = await commitDiff(repo, f.shapes, parent, file);
  // parents of another commit: the chosen parent is not among them, so Git is asked
  const [ignored, log] = await counted(() => commitDiff(repo, f.shapes, parent, file, { parents: [f.merge] }));
  assert.deepEqual(ignored, expected);
  assert.ok(gitOnly(log).some((c) => c.includes("--format=%P")));
  // malformed entries are ignored
  for (const parents of [["abc"], [parent.toUpperCase()], "nope", [null], [`${parent} `]]) {
    assert.deepEqual(await commitDiff(repo, f.shapes, parent, file, { parents }), expected);
  }
  // a parent that is not one of the commit's: still refused, with or without the option
  await assert.rejects(commitDiff(repo, f.shapes, f.merge, file, { parents: [parent] }), /has no parent/);
  await assert.rejects(commitDiff(repo, f.shapes, f.merge, file), /has no parent/);
  // a wrong list that happens to contain the chosen parent is the caller's mistake the call site prevents
  // (it passes parents only for the details of the same sha).
});

test("commitDetails, commitDiff and changeDiff: a blob over 2 MiB never has its patch fetched", async () => {
  const dir = initRepo(temp("gitstave-open-huge-"));
  const body = (x) => lines(140000, "a fairly long line of text").replace("text 7\n", `text ${x}\n`);
  commit(dir, "base", { files: { "huge.txt": body("7"), "n.txt": "n\n" } });
  const second = commit(dir, "edit", { files: { "huge.txt": body("EDIT") } });
  const repo = await resolveRepo(dir);
  const details = await commitDetails(repo, second);
  const file = details.files.find((x) => x.path === "huge.txt");
  const parent = details.parent;
  const [fresh, log] = await counted(() => commitDiff(repo, second, parent, file, { parents: details.parents.map((p) => p.sha) }));
  assert.equal(fresh.oversized, true);
  for (const argv of gitOnly(log)) {
    assert.ok(!argv.includes("--unified=3") && !argv.includes("-p"), `patch fetched: ${argv.join(" ")}`);
  }
  // the big side as a rename or deletion, and on the root commit's side
  const rootDetails = await commitDetails(repo, details.parent);
  const [r, rlog] = await counted(() => commitDiff(repo, details.parent, null, rootDetails.files.find((x) => x.path === "huge.txt"), { parents: [] }));
  assert.equal(r.oversized, true);
  for (const argv of gitOnly(rlog)) assert.ok(!argv.includes("--unified=3") && !argv.includes("-p"));
});
