// Disposable Git fixtures for the history/git checks. Every helper runs the
// real git CLI in the machine's temp folder; tests compare against its output.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const created = [];

export function temp(prefix = "gitstave-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function cleanup() {
  // A test may cut a Git process off mid-hook (the host-timeout fixtures):
  // on Windows its handles can outlive the test by a second or two, so the
  // removal retries instead of failing the whole file's cleanup.
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

export function sh(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function initRepo(dir, { branch = "main" } = {}) {
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q", "-b", branch]);
  sh(dir, ["config", "user.name", "Fixture Author"]);
  sh(dir, ["config", "user.email", "fixture@example.com"]);
  sh(dir, ["config", "commit.gpgsign", "false"]);
  sh(dir, ["config", "core.autocrlf", "false"]);
  sh(dir, ["config", "core.safecrlf", "false"]);
  return dir;
}

export function write(dir, path, content) {
  const file = join(dir, ...path.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const date = (n) => `2024-01-${String(n).padStart(2, "0")}T12:00:00Z`;

export function commit(dir, message, { files = {}, day = 1 } = {}) {
  for (const [path, content] of Object.entries(files)) write(dir, path, content);
  sh(dir, ["add", "-A"]);
  const when = date(day);
  sh(dir, ["commit", "-q", "-m", message], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when });
  return sh(dir, ["rev-parse", "HEAD"]).trim();
}

export function remove(dir, path) {
  rmSync(join(dir, ...path.split("/")), { force: true });
}

// A history with a merge, a side branch that was never merged, a remote-only
// commit, a lightweight branch, an annotated tag and a remote HEAD symref.
export function historyRepo() {
  const dir = initRepo(temp("gitstave-history-"));
  const root = commit(dir, "root commit", { day: 1, files: { "a.txt": "one\n", "keep.txt": "keep\n" } });
  const main2 = commit(dir, "main two", { day: 2, files: { "a.txt": "two\n", "main.txt": "main\n" } });
  sh(dir, ["tag", "-a", "v1", "-m", "release one", main2], { GIT_COMMITTER_DATE: date(2) });
  sh(dir, ["branch", "feature", root]);
  commit(dir, "main three", { day: 5, files: { "main.txt": "main2\n" } });
  sh(dir, ["checkout", "-q", "feature"]);
  const feat1 = commit(dir, "feature one", { day: 3, files: { "feat.txt": "feat\n" } });
  const feat2 = commit(dir, "feature two", { day: 4, files: { "feat.txt": "feat2\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["merge", "--no-ff", "-m", "merge feature", "feature"], {
    GIT_AUTHOR_DATE: date(6), GIT_COMMITTER_DATE: date(6),
  });
  const merged = sh(dir, ["rev-parse", "HEAD"]).trim();
  // A branch that never reaches main.
  sh(dir, ["checkout", "-q", "-b", "orphan", root]);
  const orphan = commit(dir, "orphan work", { day: 7, files: { "orphan.txt": "orphan\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  // A commit only reachable through a remote-tracking ref.
  sh(dir, ["checkout", "-q", "-b", "topic", root]);
  const topic = commit(dir, "remote topic", { day: 8, files: { "topic.txt": "topic\n" } });
  sh(dir, ["update-ref", "refs/remotes/origin/topic", topic]);
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["branch", "-D", "topic"]);
  sh(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  sh(dir, ["update-ref", "refs/remotes/origin/main", main2]);
  return { dir, root, main2, feat1, feat2, orphan, topic, merge: merged };
}

// A linear history for the drawer: a root, a deletion, a binary file, an
// unusual path, an oversized change and a byte-truncated text change.
export function detailsRepo() {
  const dir = initRepo(temp("gitstave-details-"));
  const binary = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff]);
  const root = commit(dir, "root", {
    day: 1,
    files: {
      "keep.txt": "one\n",
      "gone.txt": "bye\n",
      "logo.png": binary,
      "small.txt": "small\n",
      "[draft] notes.txt": "draft one\n",
      "old name.txt": "line one\nline two\nline three\n",
    },
  });
  const second = commit(dir, "second", {
    day: 2,
    files: {
      "keep.txt": "two\n",
      "logo.png": Buffer.from([0x00, 0x04, 0x05]),
      "dir/na me \u00FC.txt": "unicode\n",
      "[draft] notes.txt": "draft two\n",
    },
  });
  remove(dir, "gone.txt");
  sh(dir, ["mv", "old name.txt", "renamed name.txt"]);
  write(dir, "renamed name.txt", "line one\nline TWO\nline three\n");
  const third = commit(dir, "third", { day: 3 });
  const big = Array.from({ length: 5001 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const fourth = commit(dir, "big change", { day: 4, files: { "big.txt": big } });
  const long = Array.from({ length: 3000 }, (_, i) => `${i} ${"x".repeat(220)}`).join("\n") + "\n";
  const fifth = commit(dir, "long lines", { day: 5, files: { "long.txt": long } });
  const sixth = commit(dir, "huge single line", { day: 6, files: { "huge.txt": "x".repeat(3 * 1024 * 1024) + "\n" } });
  return { dir, root, second, third, fourth, fifth, sixth };
}

export const normalized = (p) => String(p).replace(/\\/g, "/").replace(/\/+$/, "");
