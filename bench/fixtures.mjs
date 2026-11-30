// Synthetic repositories for the benchmarks, built once with `git fast-import`
// and kept in the system temp folder. Deterministic: same names, same ids.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const VERSION = 4; // bump when a fixture's content changes
export const FIXTURES = join(tmpdir(), `gitstave-bench-v${VERSION}`);
const READY = ".git/gitstave-bench-ready";

export const SIZES = {
  small: { commits: 200, files: 60, branches: 4, tags: 5 },
  medium: { commits: 5_000, files: 1_500, branches: 40, tags: 150 },
  // More than 256 unmerged tips, so independentTips() has to reduce them.
  large: { commits: 50_000, files: 8_000, branches: 300, tags: 1_000 },
};

// Dirty worktrees: a third staged, a third unstaged, a third untracked.
export const DIRTY = [30, 600, 3000];

export function git(cwd, args, input) {
  return execFileSync("git", args, {
    cwd, input, encoding: "utf8", maxBuffer: 1 << 29, stdio: ["pipe", "pipe", "pipe"],
  });
}

const DIRS = ["src/ui/components", "src/ui/views", "src/core", "src/core/io", "lib/net", "test/unit", "docs/guide"];
const EXT = ["js", "ts", "css", "md", "rs", "json"];
export const fileName = (i) => `${DIRS[i % DIRS.length]}/mod${Math.floor(i / 40)}/file-${i}.${EXT[i % EXT.length]}`;

export function fileText(i, rev = 0, lines = 30) {
  const out = [];
  for (let n = 0; n < lines; n++) {
    const r = n % 11 === rev % 11 ? rev : 0;
    out.push(`export const value_${i}_${n} = compute("item ${n}", ${n * 7 + r}); // note ${r}`);
  }
  return out.join("\n") + "\n";
}

const IDENT = "Bench Author <bench@example.com>";
const START = 1_600_000_000;

function configure(dir) {
  for (const [k, v] of [["user.name", "Bench Author"], ["user.email", "bench@example.com"], ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"], ["core.safecrlf", "false"], ["gc.auto", "0"], ["core.fsmonitor", "false"],
    ["fetch.writeCommitGraph", "false"], ["gc.writeCommitGraph", "false"]]) git(dir, ["config", k, v]);
}

// A main line with a three-commit side branch merged every so often, plus
// unmerged branches and annotated tags spread along it.
function importHistory(dir, { commits, files, branches, tags }) {
  const out = [];
  let mark = 0, time = START;
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const commit = (ref, message, parents, changes) => {
    mark++; time += 600;
    out.push(`commit ${ref}\nmark :${mark}\ncommitter ${IDENT} ${time} +0000\n${data(message)}`);
    if (parents[0]) out.push(`from :${parents[0]}\n`);
    for (const p of parents.slice(1)) out.push(`merge :${p}\n`);
    for (const [path, text] of changes) out.push(`M 100644 inline ${path}\n${data(text)}`);
    out.push("\n");
    return mark;
  };
  const edit = (n) => [0, 1].map((k) => { const i = (n * 13 + k * 101) % files; return [fileName(i), fileText(i, n + 1)]; });
  const all = [];
  for (let i = 0; i < files; i++) all.push([fileName(i), fileText(i)]);
  let head = commit("refs/heads/main", "Initial import", [], all);
  const spine = [head];
  let step = 0;
  while (mark < commits) {
    if (++step % 8 === 0) {
      let side = head;
      const feature = mark;
      for (let k = 0; k < 3; k++) side = commit("refs/bench/side", `feature ${feature}: step ${k}`, [side], edit(mark));
      head = commit("refs/heads/main", `Change ${mark}: main moves on`, [head], edit(mark));
      head = commit("refs/heads/main", `Merge feature ${feature}`, [head, side], edit(mark + 7777));
    } else head = commit("refs/heads/main", `Change ${mark}: adjust values and notes`, [head], edit(mark));
    spine.push(head);
  }
  for (let b = 0; b < branches; b++) {
    // Branches cluster near the tip, as unmerged work does.
    const from = spine[spine.length - 1 - (b * 3) % Math.max(1, Math.min(spine.length, branches * 3))];
    const tip = commit(`refs/heads/topic/branch-${b}`, `topic ${b}: start`, [from], edit(b));
    commit(`refs/heads/topic/branch-${b}`, `topic ${b}: more`, [tip], edit(b + 1));
  }
  for (let t = 0; t < tags; t++) {
    const at = spine[Math.floor((t / tags) * spine.length)];
    out.push(`tag v0.${t}\nfrom :${at}\ntagger ${IDENT} ${time} +0000\n${data(`release ${t}`)}`);
  }
  out.push("done\n");
  git(dir, ["fast-import", "--quiet", "--force", "--done"], out.join(""));
  git(dir, ["update-ref", "-d", "refs/bench/side"]);
}

function build(name, make) {
  const dir = join(FIXTURES, name);
  if (existsSync(join(dir, READY))) return dir;
  process.stderr.write(`building fixture ${name}...\n`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  configure(dir);
  make(dir);
  git(dir, ["repack", "-adq"]);
  // An index written in the same second as its files is "racy": every status
  // would reread those files, which no real repository does for long.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  git(dir, ["status", "--porcelain"]);
  writeFileSync(join(dir, READY), "");
  return dir;
}

export function historyFixture(size) {
  return build(`history-${size}`, (dir) => {
    importHistory(dir, SIZES[size]);
    git(dir, ["reset", "-q", "--hard", "main"]);
    git(dir, ["pack-refs", "--all"]);
  });
}

const put = (dir, path, text) => {
  const file = join(dir, ...path.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

export function dirtyFixture(count) {
  return build(`dirty-${count}`, (dir) => {
    const each = Math.floor(count / 3);
    importHistory(dir, { commits: 50, files: Math.max(200, count), branches: 2, tags: 2 });
    git(dir, ["reset", "-q", "--hard", "main"]);
    for (let i = 0; i < each; i++) put(dir, fileName(i), fileText(i, 5000 + i));
    git(dir, ["add", "-A"]);
    for (let i = each; i < each * 2; i++) put(dir, fileName(i), fileText(i, 5000 + i));
    for (let i = 0; i < each; i++) put(dir, `new/area${i % 9}/fresh-${i}.js`, fileText(i, 1, 10));
    // One big text diff, for the preview paths.
    put(dir, "big-diff.js", fileText(1, 0, 1800));
  });
}

/** A throwaway copy for scenarios that write. The caller removes it. */
export function scratchCopy(dir, name) {
  const to = join(FIXTURES, `scratch-${name}-${process.pid}`);
  rmSync(to, { recursive: true, force: true });
  cpSync(dir, to, { recursive: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  git(to, ["status", "--porcelain"]); // refresh the copied index's stat data
  return to;
}

export const discard = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
