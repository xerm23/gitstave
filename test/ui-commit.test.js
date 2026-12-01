import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { cleanup, temp } from "./helpers.js";
import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";

test.after(cleanup);

// Only the app host is simulated. Exercise the actual Git reads and writes.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../history.js" || specifier === "../changes.js") {
      return next(new URL(specifier, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../ui/app.js");

function run(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repo(root) {
  mkdirSync(root, { recursive: true });
  run(root, "init", "-qb", "main");
  run(root, "config", "user.name", "Commit Menu Test");
  run(root, "config", "user.email", "menu@example.com");
  run(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "base.txt"), "base\n");
  run(root, "add", "--", "base.txt");
  run(root, "commit", "-qm", "First subject", "-m", "First body");
  return root;
}

async function fixture(t) {
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const root = repo(temp("gitstave-commit-menu-"));
  const host = new Host(makeBench(root, {
    exec: (program, args, options) => new Promise((resolve, reject) => {
      execFile(program, args, { cwd: options?.cwd, encoding: "utf8", windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error);
          else resolve({ code: error?.code ?? 0, stdout, stderr });
        });
    }),
  }));
  const app = new Gitstave();
  t.after(async () => {
    await app.close();
    host.shutdown();
    await host.settle({ timeout: 45000 });
  });
  const settle = async () => {
    assert.equal(await host.settle({ timeout: 45000 }), true);
    assert.deepEqual(host.bench.errors, []);
  };
  app.init({ folder: root }, host.cx);
  await settle();
  app.setView("changes", host.cx);
  await settle();
  const render = () => app.render(host.cx);
  const find = (id) => lookup(render(), id);
  const click = (id) => {
    const element = find(id);
    assert.ok(element?.attrs.on_click, `No clickable element ${id}`);
    element.attrs.on_click({}, host.cx);
  };
  const refresh = async () => {
    await app.refreshChanges(host.cx, { refresh: true, dirty: true });
    await settle();
  };
  return { root, app, host, settle, find, click, refresh, render };
}

function lookup(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = lookup(child, id);
    if (found) return found;
  }
  return null;
}

function words(node) {
  if (typeof node === "string") return node;
  return (node?._children ?? []).map(words).join(" ");
}

test("the split menu opens with Commit disabled and Amend prefills an empty index", async (t) => {
  const { root, app, find, click, settle, refresh } = await fixture(t);
  const head = run(root, "rev-parse", "HEAD");
  run(root, "branch", "upstream");
  run(root, "branch", "--set-upstream-to=upstream", "main");
  await refresh();
  assert.equal(find("gcc-commit").attrs.opacity, 0.45);
  assert.equal(find("gcc-commit-arrow").attrs.w, 26);
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-all")), /No changes to commit/);
  assert.match(words(find("gcc-commit-amend")), /HEAD is already on upstream/);
  click("gcc-commit-amend");
  await settle();
  assert.equal(run(root, "rev-parse", "HEAD"), head);
  assert.equal(words(find("gcc-commit")), "Amend commit");
  assert.equal(app.commitSubject.value(), "First subject");
  assert.equal(app.commitBody.value(), "First body");
  assert.match(words(find("gcc-chip-amend")), /Amend ×/);
  app.commitSubject.set_value("Amended");
  click("gcc-commit");
  await settle();
  assert.equal(run(root, "log", "-1", "--format=%s"), "Amended");
  assert.equal(find("gcc-chip-amend"), null);
  assert.equal(app.commitSubject.value(), "");
  click("gcc-commit-arrow");
  assert.doesNotMatch(words(find("gcc-commit-amend")), /already on upstream/);
});

test("Commit all and Skip hooks have removable chips and reset after a commit", async (t) => {
  const { root, app, find, click, settle, refresh } = await fixture(t);
  writeFileSync(join(root, "new.txt"), "new\n");
  writeFileSync(join(root, "filtered.txt"), "outside the file search\n");
  await refresh();
  app.filesQuery = "new.txt";
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-all")), /Commit all changes \(1\).*Includes 1 untracked file/);
  click("gcc-commit-all");
  assert.equal(run(root, "status", "--porcelain"), "?? filtered.txt\n?? new.txt");
  assert.equal(words(find("gcc-commit")), "Commit all 1 file");
  click("gcc-chip-all");
  assert.equal(words(find("gcc-commit")), "Commit 0 files");
  click("gcc-commit-arrow");
  click("gcc-commit-skip-hooks");
  assert.match(words(find("gcc-chip-skip-hooks")), /Skip hooks ×/);
  click("gcc-chip-skip-hooks");
  assert.equal(find("gcc-chip-skip-hooks"), null);
  click("gcc-commit-arrow");
  click("gcc-commit-skip-hooks");
  click("gcc-commit-arrow");
  click("gcc-commit-signoff");
  click("gcc-commit-arrow");
  click("gcc-commit-all");
  app.commitSubject.set_value("Add file");
  click("gcc-commit");
  await settle();
  assert.equal(run(root, "show", "HEAD:new.txt"), "new");
  assert.equal(run(root, "status", "--porcelain"), "?? filtered.txt");
  assert.match(run(root, "log", "-1", "--format=%B"), /Signed-off-by: Commit Menu Test <menu@example.com>/);
  assert.equal(find("gcc-chip-all"), null);
  assert.equal(find("gcc-chip-skip-hooks"), null);
});

test("switching worktrees and repositories resets one-shot modes and remembers Sign off per repository", async (t) => {
  const { root, app, host, find, click, settle } = await fixture(t);
  const paths = temp("gitstave-commit-switch-");
  const sibling = join(paths, "sibling");
  run(root, "worktree", "add", "-qb", "sibling", sibling);
  const other = repo(join(paths, "other"));
  click("gcc-commit-arrow");
  click("gcc-commit-signoff");
  click("gcc-commit-arrow");
  click("gcc-commit-skip-hooks");
  click("gcc-commit-arrow");
  click("gcc-commit-amend");
  await settle();
  assert.ok(find("gcc-chip-amend"));
  app.selectWorktree(sibling, host.cx);
  await settle();
  assert.equal(find("gcc-chip-amend"), null);
  assert.equal(find("gcc-chip-skip-hooks"), null);
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-signoff")), /✓/);
  click("gcc-commit-amend");
  await settle();
  app.openPath(host.cx, other);
  await settle();
  assert.equal(find("gcc-chip-amend"), null);
  click("gcc-commit-arrow");
  assert.doesNotMatch(words(find("gcc-commit-signoff")), /✓/);
  app.openPath(host.cx, root);
  await settle();
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-signoff")), /✓/);
});

test("Recent messages fills an empty draft and asks before replacing typed text", async (t) => {
  const { app, find, click, settle } = await fixture(t);
  const openRecent = async () => {
    click("gcc-commit-arrow");
    click("gcc-commit-recent");
    await settle();
    assert.match(words(find("gcc-recent-0")), /First subject/);
  };
  await openRecent();
  click("gcc-recent-0");
  assert.equal(app.commitSubject.value(), "First subject");
  assert.equal(app.commitBody.value(), "First body");
  app.commitSubject.set_value("My draft");
  app.commitBody.set_value("My body");
  await openRecent();
  click("gcc-recent-0");
  assert.ok(find("gcc-recent-ask"));
  assert.equal(app.commitSubject.value(), "My draft");
  click("gcc-recent-cancel");
  assert.equal(app.commitBody.value(), "My body");
  await openRecent();
  click("gcc-recent-0");
  click("gcc-recent-replace");
  assert.equal(app.commitSubject.value(), "First subject");
  assert.equal(app.commitBody.value(), "First body");
});
