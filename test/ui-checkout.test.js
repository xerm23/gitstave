// The checkout dialog (phase 6): its entry points in the History graph,
// Branches, Remotes and the row menu, the local-changes choice and what the
// write carries. Branches.run is recorded instead of run; the real Git
// outcomes (blocked, conflict) are covered in ui-branches.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";
import { clickListRow } from "./stubs/ui/builder.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const load = (name) => import(pathToFileURL(path.join(MOD_ROOT, "ui", name)).href);
const Gitstave = (await load("app.js")).default;

const HOME = "D:/fixture/repo";
const sha = (c) => c.repeat(40);
const TIME = 1_700_000_000;
const local = (name, extra = {}) => ({ name, ref: `refs/heads/${name}`, sha: sha("b"), head: false, upstream: null,
  upstreamRemote: null, track: "", ahead: 0, behind: 0, gone: false, worktree: null, subject: `${name} work`, date: TIME, ...extra });
const remoteRef = (remote, branch, extra = {}) => ({ name: `${remote}/${branch}`, ref: `refs/remotes/${remote}/${branch}`,
  remote, branch, sha: sha("c"), subject: `${branch} on ${remote}`, date: TIME, ...extra });

async function open() {
  globalThis.__gcBackend = { total: 120, pageSize: 100, signatureVersion: 1, snapshotCalls: 0, pageCalls: [], changesCalls: 0 };
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench(HOME, { exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const host = new Host(bench);
  const client = new Gitstave();
  const refs = { reads: 0, next: null };
  client.init({ folder: HOME }, host.cx);
  client.refSections.reader = async () => { refs.reads++; return refs.next(); };
  assert.equal(await host.settle(), true);
  assert.equal(client.history.loaded, true);
  bench.virtualRange = { start: 0, end: 3 };
  const head = client.repo.head;
  // The list as Git would report it now: HEAD is the fixture's.
  refs.list = (extra = {}) => ({
    head, branch: "main", detached: false, unborn: false,
    locals: [
      local("main", { sha: head, head: true, upstream: "refs/remotes/origin/main", upstreamRemote: "origin" }),
      local("topic"),
    ],
    remoteBranches: [remoteRef("origin", "feature"), remoteRef("origin", "main"), remoteRef("upstream", "dev")],
    tags: [],
    remotes: [{ name: "origin", url: "https://example.test/o.git" }, { name: "upstream", url: "https://example.test/up.git" }],
    worktrees: [],
    ...extra,
  });
  refs.next = () => refs.list();
  return { client, host, bench, refs };
}

async function scenario(run) {
  const s = await open();
  try {
    await run(s);
    assert.deepEqual(s.bench.errors, []);
  } finally {
    s.host.shutdown();
  }
}

const find = (node, id) => {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
};
const text = (node) => typeof node === "string" ? node : (node?._children ?? []).map(text).join("");
const body = ({ client, host }) => client.body(client.colors, "mono", host.cx);
const dialog = ({ client, host }) => find(client.render(host.cx), "gbr-ask");
const click = (node, s) => node.attrs.on_click({}, s.host.cx);
const key = (s, name) => s.client.keyDown({ key: name, keystroke: name, modifiers: {} }, s.host.cx);
const recordRuns = (client) => {
  const runs = [];
  client.branches.run = (_cx, write, action, plan) => runs.push({ write: write.name, action, plan });
  return runs;
};

// A press on the commit list and the row click that follows, from `tree`
// (a frame drawn earlier) or a fresh one.
function graphClick(s, hash, count = 1, mods = {}, tree = body(s)) {
  const list = find(tree, s.client.ids.history);
  const container = (function parent(node) {
    for (const child of node?._children ?? []) {
      if (child === list) return node;
      const found = parent(child);
      if (found) return found;
    }
    return null;
  })(tree);
  container.attrs["on_mouse_down:left"]({ click_count: count, modifiers: mods });
  list.attrs.on_item_click(hash, s.host.cx);
}

// A row of the graph with these remote labels, and the list naming them at
// that commit.
function labelRow(s, index, names) {
  const commit = s.client.history.commits[index];
  commit.refs = names.map((name) => ({ kind: "remote", name, head: false }));
  return commit.hash;
}

test("a graph double-click opens the dialog for one remote label plus the commit, and a picker for two", () => scenario(async (s) => {
  const { client, refs } = s;
  const one = labelRow(s, 1, ["origin/feature"]);
  const two = labelRow(s, 2, ["origin/feature", "upstream/dev"]);
  const none = client.history.commits[3].hash;
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: one }), remoteRef("upstream", "dev")] });

  graphClick(s, one);
  assert.equal(client.history.selected, one, "a single click selects at once in the wide layout");
  assert.equal(await s.host.settle(), true);
  assert.equal(refs.reads, 0, "a single click reads nothing");
  graphClick(s, one, 2);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask?.kind, "checkout");
  const card = dialog(s);
  assert.match(text(find(card, "gbr-ask-title")), /Track origin\/feature/);
  assert.equal(client.branches.input.value(), "feature", "the name field is prefilled with the branch part");
  assert.ok(find(card, "gbr-pick-origin/feature"), "the label comes first in the picker");
  assert.ok(find(card, `gbr-pick-commit-${one.slice(0, 8)}`), "the commit comes last");
  assert.deepEqual(client.branches.ask.items.map((item) => item.group), ["remote", "commit"]);
  key(s, "escape");
  assert.equal(client.branches.ask, null);

  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: two }), remoteRef("upstream", "dev", { sha: two })] });
  graphClick(s, two);
  graphClick(s, two, 2);
  assert.equal(await s.host.settle(), true);
  const picker = dialog(s);
  assert.ok(find(picker, "gbr-pick-origin/feature"));
  assert.ok(find(picker, "gbr-pick-upstream/dev"));
  click(find(picker, "gbr-pick-upstream/dev"), s);
  assert.match(text(find(dialog(s), "gbr-ask-title")), /Track upstream\/dev/);
  assert.equal(client.branches.input.value(), "dev");
  const runs = recordRuns(client);
  client.branches.confirm(s.host.cx);
  assert.deepEqual(runs[0].plan, { head: client.repo.head, branch: "main", review: client.changes.review ?? null,
    mode: "track", name: "dev", start: "refs/remotes/upstream/dev", targetSha: two, local: "keep" });
  client.branches.ask = null;

  // A row without branch labels opens the dialog on the commit directly.
  refs.next = () => refs.list();
  graphClick(s, none);
  graphClick(s, none, 2);
  assert.equal(await s.host.settle(), true);
  assert.deepEqual(client.branches.ask?.items.map((item) => item.key), [`commit:${none}`]);
  assert.match(text(find(dialog(s), "gbr-ask-title")), new RegExp(`Checkout ${none.slice(0, 8)} \\(detached HEAD\\)`));
  client.branches.ask = null;

  // A label whose tracking branch is the one checked out here is left out;
  // the commit stays.
  const own = labelRow(s, 4, ["origin/main"]);
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "main", { sha: own })] });
  graphClick(s, own);
  graphClick(s, own, 2);
  assert.equal(await s.host.settle(), true);
  assert.deepEqual(client.branches.ask?.items.map((item) => item.group), ["commit"]);
  client.branches.ask = null;

  // A remote branch that moved off the row is left out, not checked out.
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: sha("d") })] });
  graphClick(s, one);
  graphClick(s, one, 2);
  assert.equal(await s.host.settle(), true);
  assert.deepEqual(client.branches.ask?.items.map((item) => item.group), ["commit"]);
  client.branches.ask = null;
}));

test("Ctrl+click is unchanged and a click from an older frame is dropped", () => scenario(async (s) => {
  const { client, refs } = s;
  const one = labelRow(s, 1, ["origin/feature"]);
  const other = client.history.commits[2].hash;
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: one })] });
  graphClick(s, other);
  graphClick(s, one, 1, { control: true });
  graphClick(s, one, 2, { control: true });
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask, null, "Ctrl+click never opens the dialog");
  assert.equal(refs.reads, 0);
  assert.ok(client.history.marks instanceof Set);
  client.closeDetails();

  const old = body(s);
  graphClick(s, one, 1, {}, old);
  client.history.commits = [...client.history.commits];
  graphClick(s, one, 2, {}, old);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask, null, "the older frame's double-click does nothing");
  assert.equal(refs.reads, 0);
}));

test("narrow layouts select on the first click and open the dialog on the second", () => scenario(async (s) => {
  const { client, refs } = s;
  client.narrow = true;
  const one = labelRow(s, 1, ["origin/feature"]);
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: one })] });
  client.closeDetails?.();
  graphClick(s, one);
  assert.equal(client.history.selected, one, "nothing waits for a second click");
  graphClick(s, one, 2);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask?.kind, "checkout");
  client.branches.ask = null;
  // A row without labels selects at once too, and its double-click opens
  // the dialog on the commit.
  const plain = client.history.commits[3].hash;
  graphClick(s, plain);
  assert.equal(client.history.selected, plain);
  graphClick(s, plain, 2);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask?.items[0]?.group, "commit");
}));

test("the dialog card is only as tall as what it holds", () => scenario(async (s) => {
  const { client } = s;
  const plain = client.history.commits[3].hash;
  graphClick(s, plain);
  graphClick(s, plain, 2);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask?.kind, "checkout");
  // An overflow_y_scrollbar area fills its max height whatever it holds, so
  // the card is a plain scroll area capped at the same height, with its
  // own bar beside it.
  const tree = dialog(s);
  const card = find(tree, "gbr-ask-card");
  assert.ok(card.calls.includes("overflow_y_scroll"));
  assert.ok(card.attrs.max_h <= 480);
  const scrollbars = (node) => (node?.calls?.includes("overflow_y_scrollbar") ? 1 : 0)
    + (node?._children ?? []).reduce((sum, child) => sum + scrollbars(child), 0);
  assert.equal(scrollbars(tree), 0);
  const frame = (function parent(node) {
    for (const child of node?._children ?? []) {
      if (child === card) return node;
      const found = parent(child);
      if (found) return found;
    }
    return null;
  })(tree);
  assert.ok(frame._children.some((child) => child !== card && child?.attrs?.id === "gbr-ask-card"), "the bar drives the card");
}));

test("the row menu's Checkout branch on a remote label opens the dialog", () => scenario(async (s) => {
  const { client, refs } = s;
  const one = labelRow(s, 1, ["origin/feature"]);
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: one })] });
  client.openHistoryRowMenu(one, {}, s.host.cx);
  const item = client.rowMenuItems().flat().find((entry) => entry?.label === "Checkout branch origin/feature");
  assert.ok(item);
  client.menuAction(item.id, s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask?.kind, "checkout");
  assert.equal(client.branches.open, false, "the popup stays closed");
}));

test("the row menu opens the dialog on a local label and leaves out the tracked remote label and the current branch", () => scenario(async (s) => {
  const { client, refs } = s;
  const row = client.history.commits[1];
  row.refs = [{ kind: "branch", name: "topic", head: false }, { kind: "remote", name: "origin/main", head: false },
    { kind: "remote", name: "origin/feature", head: false }];
  refs.next = () => {
    const list = refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: row.hash }), remoteRef("origin", "main", { sha: row.hash })] });
    list.locals[1].sha = row.hash;
    return list;
  };
  client.changes.branch = "main";
  client.changes.upstream = "origin/main";
  client.openHistoryRowMenu(row.hash, {}, s.host.cx);
  const labels = client.rowMenuItems().flat().map((entry) => entry?.label).filter(Boolean);
  assert.ok(labels.includes("Checkout branch topic"));
  assert.ok(labels.includes("Checkout branch origin/feature"));
  assert.ok(!labels.includes("Checkout branch origin/main"), "the current branch tracks it");
  const item = client.rowMenuItems().flat().find((entry) => entry?.label === "Checkout branch topic");
  client.menuAction(item.id, s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask?.kind, "checkout");
  assert.match(text(find(dialog(s), "gbr-ask-title")), /Checkout topic/);
  assert.equal(refs.reads, 1, "the label is resolved through a fresh list");

  // The current branch's own label is not offered.
  client.branches.ask = null;
  row.refs = [{ kind: "branch", name: "main", head: true }];
  client.openHistoryRowMenu(row.hash, {}, s.host.cx);
  assert.ok(!client.rowMenuItems().flat().some((entry) => /^Checkout branch/.test(entry?.label ?? "")));
}));

test("the discard counts are distinct files, a file staged and unstaged counts once as staged", () => scenario(async (s) => {
  const { client, refs } = s;
  recordRuns(client);
  const list = refs.list();
  const topic = { key: "local:topic", group: "local", row: list.locals[1] };
  const entry = (path, group, extra = {}) => ({ path, group, key: `${group}:${path}`, ...extra });
  const groups = (staged, unstaged) => ({ staged, unstaged, conflicts: [] });
  const open = (g) => {
    client.branches.ask = null;
    Object.assign(client.changes, { head: list.head, branch: "main", review: { keys: ["k"] }, groups: g,
      stagedCount: g.staged.length, unstagedCount: g.unstaged.length, untrackedCount: 0, conflictCount: 0 });
    client.branches.openCheckout([topic], list, s.host.cx);
    client.branches.setLocal("discard", s.host.cx);
    return text(find(dialog(s), "gbr-discard-warning"));
  };
  assert.match(open(groups([entry("a.txt", "staged"), entry("b.txt", "staged")],
    [entry("a.txt", "unstaged"), entry("c.txt", "unstaged"), entry("d.txt", "unstaged"),
      entry("n1.txt", "unstaged", { untracked: true }), entry("n2.txt", "unstaged", { untracked: true })])),
  /^4 changed files \(2 staged\) and 2 untracked files are discarded\. This cannot be undone\.$/);
  assert.match(open(groups([entry("a.txt", "staged")], [entry("a.txt", "unstaged")])),
    /^1 changed file \(1 staged\) is discarded\./);
  assert.match(open(groups([], [entry("n.txt", "unstaged", { untracked: true })])), /^1 untracked file is discarded\./);
  assert.match(open(groups([], [entry("a.txt", "unstaged"), entry("b.txt", "unstaged")])), /^2 changed files are discarded\./);
  // A rename with a later edit, and a file removed from the index but still
  // on disk, are one file each.
  assert.match(open(groups([entry("new.txt", "staged", { origPath: "old.txt", rename: true }), entry("gone.txt", "staged")],
    [entry("new.txt", "unstaged"), entry("gone.txt", "unstaged", { untracked: true })])),
  /^2 changed files \(2 staged\) are discarded\./);
  // Without rows, the counts of the same read stand in.
  const empty = groups([], []);
  Object.assign(client.changes, { head: list.head, branch: "main", review: { keys: ["k"] }, groups: empty, entries: [],
    stagedCount: 2, unstagedCount: 1, untrackedCount: 1, conflictCount: 0 });
  client.branches.ask = null;
  client.branches.openCheckout([topic], list, s.host.cx);
  client.branches.setLocal("discard", s.host.cx);
  assert.match(text(find(dialog(s), "gbr-discard-warning")), /^3 changed files \(2 staged\) and 1 untracked file are discarded\./);
}));

test("the local-changes choice: default, remembered, Discard never remembered, and the plan carries it", () => scenario(async (s) => {
  const { client, refs } = s;
  const runs = recordRuns(client);
  const list = refs.list();
  const topic = { key: "local:topic", group: "local", row: list.locals[1] };
  const review = { keys: ["u:a.txt"] };
  Object.assign(client.changes, { head: list.head, branch: "main", review,
    stagedCount: 3, unstagedCount: 5, untrackedCount: 2, conflictCount: 0 });
  client.branches.openCheckout([topic], list, s.host.cx);
  let card = dialog(s);
  assert.match(text(find(card, "gbr-ask-title")), /Checkout topic/);
  assert.equal(find(card, "gbr-ask-input"), null, "a local branch has no name field");
  assert.equal(find(card, "gbr-local-keep").attrs.checked, true, "Don't change is the default");
  assert.equal(find(card, "gbr-local-keep").attrs.disabled, false);
  assert.match(text(find(card, "gbr-ask-ok")), /^Checkout$/);
  find(card, "gbr-local-stash").attrs.on_change(true, s.host.cx);
  assert.match(text(find(dialog(s), "gbr-ask-ok")), /Stash and checkout/);
  client.branches.confirm(s.host.cx);
  assert.deepEqual(runs.at(-1).plan, { head: list.head, branch: "main", review, mode: "switch", name: "topic",
    targetSha: sha("b"), local: "stash" });

  client.branches.ask = null;
  client.branches.openCheckout([topic], list, s.host.cx);
  assert.equal(client.branches.ask.local, "stash", "the last choice is remembered");
  key(s, "down");
  assert.equal(client.branches.ask.local, "discard", "Down walks the choices");
  card = dialog(s);
  assert.match(text(find(card, "gbr-discard-warning")),
    /8 changed files \(3 staged\) and 2 untracked files are discarded\. This cannot be undone\./);
  assert.match(text(find(card, "gbr-ask-ok")), /Discard and checkout/);
  key(s, "enter");
  assert.equal(runs.at(-1).plan.local, "discard");

  client.branches.ask = null;
  client.branches.openCheckout([topic], list, s.host.cx);
  assert.equal(client.branches.ask.local, "stash", "Discard is never remembered");

  // With no local changes the group is disabled and the write keeps them.
  client.branches.ask = null;
  Object.assign(client.changes, { stagedCount: 0, unstagedCount: 0, untrackedCount: 0 });
  client.branches.openCheckout([topic], list, s.host.cx);
  card = dialog(s);
  assert.equal(find(card, "gbr-local-stash").attrs.disabled, true);
  assert.equal(find(card, "gbr-local-keep").attrs.checked, true);
  client.branches.confirm(s.host.cx);
  assert.equal(runs.at(-1).plan.local, "keep");
}));

test("the counts are the review's, taken when the dialog opens, and the arrows never wrap onto Discard", () => scenario(async (s) => {
  const { client, refs } = s;
  const runs = recordRuns(client);
  const list = refs.list();
  const topic = { key: "local:topic", group: "local", row: list.locals[1] };
  const review = { keys: ["u:a.txt"] };
  Object.assign(client.changes, { head: list.head, branch: "main", review,
    stagedCount: 1, unstagedCount: 0, untrackedCount: 1, conflictCount: 0 });
  client.branches.openCheckout([topic], list, s.host.cx);
  assert.equal(client.branches.ask.local, "keep");
  key(s, "up");
  assert.equal(client.branches.ask.local, "keep", "Up from Don't change stays there");
  key(s, "down");
  key(s, "down");
  key(s, "down");
  assert.equal(client.branches.ask.local, "discard", "Down stops at Discard");
  // A Changes refresh while the dialog shows replaces neither the review nor
  // the counts the warning names.
  Object.assign(client.changes, { review: { keys: ["u:a.txt", "u:b.txt"] }, untrackedCount: 7 });
  assert.match(text(find(dialog(s), "gbr-discard-warning")), /1 changed file \(1 staged\) and 1 untracked file are discarded/);
  key(s, "enter");
  assert.equal(runs.at(-1).plan.review, review);
  assert.equal(runs.at(-1).plan.local, "discard");

  // Without a review that matches HEAD and the branch there are no counts:
  // the group is disabled and the write keeps local changes.
  client.branches.ask = null;
  Object.assign(client.changes, { head: sha("f") });
  client.branches.openCheckout([topic], list, s.host.cx);
  const card = dialog(s);
  assert.equal(find(card, "gbr-local-discard").attrs.disabled, true);
  assert.match(text(card), /Local changes: not read yet/);
  client.branches.setLocal("discard", s.host.cx);
  client.branches.confirm(s.host.cx);
  assert.equal(runs.at(-1).plan.local, "keep");
  assert.equal(runs.at(-1).plan.review, null);
}));

test("a tracking local switches to it, a taken name asks for another and a held branch offers its worktree", () => scenario(async (s) => {
  const { client, refs } = s;
  const runs = recordRuns(client);
  const tracked = refs.list({ locals: [...refs.list().locals, local("feat", { upstream: "refs/remotes/origin/feature", sha: sha("e") })] });
  const feature = (list) => ({ key: "remote:origin/feature", group: "remote", row: list.remoteBranches[0] });
  client.branches.openCheckout([feature(tracked)], tracked, s.host.cx);
  let card = dialog(s);
  assert.match(text(find(card, "gbr-checkout-existing")), /Switches to feat, which tracks it\./);
  assert.equal(find(card, "gbr-ask-input"), null);
  client.branches.confirm(s.host.cx);
  assert.deepEqual(runs.at(-1).plan, { head: tracked.head, branch: "main", review: client.changes.review ?? null,
    mode: "switch", name: "feat", targetSha: sha("e"), local: "keep" });

  client.branches.ask = null;
  const taken = refs.list({ locals: [...refs.list().locals, local("feature", { upstream: "refs/remotes/upstream/dev" })] });
  client.branches.openCheckout([feature(taken)], taken, s.host.cx);
  card = dialog(s);
  assert.match(text(find(card, "gbr-checkout-clash")), /already exists and tracks upstream\/dev/);
  const count = runs.length;
  client.branches.confirm(s.host.cx);
  assert.equal(runs.length, count, "the taken name is refused");
  assert.match(client.branches.ask.error, /Enter another name/);
  client.branches.input.set_value("feature-2");
  client.branches.confirm(s.host.cx);
  assert.equal(runs.at(-1).plan.name, "feature-2");
  assert.equal(runs.at(-1).plan.mode, "track");

  client.branches.ask = null;
  const held = refs.list({ locals: [...refs.list().locals, local("feat", { upstream: "refs/remotes/origin/feature", worktree: "D:/fixture/other" })] });
  client.branches.openCheckout([feature(held)], held, s.host.cx);
  assert.equal(client.branches.ask.kind, "checked-out");
  assert.match(text(find(dialog(s), "gbr-ask-ok")), /Open that worktree/);
}));

test("Escape cancels the dialog and a repository switch dismisses it", () => scenario(async (s) => {
  const { client, refs } = s;
  const list = refs.list();
  const topic = { key: "local:topic", group: "local", row: list.locals[1] };
  client.branches.openCheckout([topic], list, s.host.cx);
  assert.ok(dialog(s));
  key(s, "escape");
  assert.equal(client.branches.ask, null);
  assert.equal(dialog(s), null);
  client.branches.openCheckout([topic], list, s.host.cx);
  client.resetLoads();
  assert.equal(client.branches.ask, null, "the dialog ends with the generation");
  // A graph read in flight for the dialog is dropped as well.
  const one = labelRow(s, 1, ["origin/feature"]);
  refs.next = () => refs.list({ remoteBranches: [remoteRef("origin", "feature", { sha: one })] });
  graphClick(s, one);
  graphClick(s, one, 2);
  client.gen++;
  client.resetLoads();
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask, null);
}));

test("Remotes opens the dialog on double-click; a branch tracked here has nothing to check out", () => scenario(async (s) => {
  const { client } = s;
  s.bench.virtualRange = { start: 0, end: 50 };
  client.setView("remotes", s.host.cx);
  assert.equal(await s.host.settle(), true);
  const row = (key, count) => {
    client.refSections.pressed({ click_count: count, modifiers: {} });
    clickListRow(body(s), `grs-row-${key}`, s.host.cx);
  };
  row("remote:origin/main", 1);
  row("remote:origin/main", 2);
  assert.equal(client.branches.ask, null);
  row("remote:upstream/dev", 1);
  row("remote:upstream/dev", 2);
  assert.equal(client.branches.ask?.kind, "checkout");
  assert.equal(client.branches.input.value(), "dev");
}));

// ---- commit checkout (phase 11) ----------------------------------------------

test("the row menu's Checkout commit opens the dialog on the commit and confirm sends a detach", () => scenario(async (s) => {
  const { client } = s;
  const row = client.history.commits[2];
  client.openHistoryRowMenu(row.hash, {}, s.host.cx);
  const item = client.rowMenuItems().flat().find((entry) => entry?.id === "checkout");
  assert.ok(item && !item.disabled);
  client.menuAction(item.id, s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.rowAsk, null, "the row menu's own dialog is gone");
  const ask = client.branches.ask;
  assert.equal(ask?.kind, "checkout");
  assert.deepEqual(ask.items.map((entry) => entry.key), [`commit:${row.hash}`]);
  const card = dialog(s);
  assert.match(text(find(card, "gbr-ask-title")), new RegExp(`Checkout ${row.hash.slice(0, 8)} \\(detached HEAD\\)`));
  assert.ok(find(card, "gbr-checkout-commit"), "the subject is shown");
  assert.match(text(card), /detached HEAD mode/);
  assert.ok(find(card, "gbr-local"), "the local-changes choice is offered");
  const runs = recordRuns(client);
  client.branches.confirm(s.host.cx);
  assert.deepEqual(runs[0].plan, { head: client.repo.head, branch: "main", review: client.changes.review ?? null,
    mode: "detach", targetSha: row.hash, local: "keep" });
  assert.equal(runs[0].write, "writeSwitch");
}));

test("a labeled row's picker lists local, then remote, then the commit, and starts on the first", () => scenario(async (s) => {
  const { client, refs } = s;
  const row = client.history.commits[1];
  row.refs = [{ kind: "remote", name: "origin/feature", head: false }, { kind: "branch", name: "topic", head: false }];
  refs.next = () => refs.list({
    locals: [local("main", { sha: client.repo.head, head: true }), local("topic", { sha: row.hash })],
    remoteBranches: [remoteRef("origin", "feature", { sha: row.hash })],
  });
  graphClick(s, row.hash);
  graphClick(s, row.hash, 2);
  assert.equal(await s.host.settle(), true);
  const ask = client.branches.ask;
  assert.deepEqual(ask.items.map((entry) => entry.key), ["local:topic", "remote:origin/feature", `commit:${row.hash}`]);
  assert.equal(ask.pick, 0);
  const card = dialog(s);
  assert.match(text(find(card, "gbr-ask-title")), /Checkout topic/);
  assert.ok(find(card, "gbr-pick-topic"));
  click(find(card, `gbr-pick-commit-${row.hash.slice(0, 8)}`), s);
  assert.match(text(find(dialog(s), "gbr-ask-title")), /detached HEAD/);
  const runs = recordRuns(client);
  client.branches.confirm(s.host.cx);
  assert.equal(runs[0].plan.mode, "detach");
  assert.equal(runs[0].plan.targetSha, row.hash);
}));

test("the HEAD row leaves the commit out and only selects when nothing is left", () => scenario(async (s) => {
  const { client, refs } = s;
  // HEAD on a drawn row: main there, tracking origin/main.
  const head = client.history.commits[1];
  client.repo.head = head.hash;
  head.refs = [{ kind: "branch", name: "main", head: true }, { kind: "remote", name: "origin/main", head: false }];
  refs.next = () => refs.list({
    head: head.hash,
    locals: [local("main", { sha: head.hash, head: true, upstream: "refs/remotes/origin/main", upstreamRemote: "origin" })],
    remoteBranches: [remoteRef("origin", "main", { sha: head.hash })],
  });
  client.selectCommit(client.history.commits.find((c) => c.hash !== head.hash).hash, s.host.cx);
  graphClick(s, head.hash);
  graphClick(s, head.hash, 2);
  assert.equal(await s.host.settle(), true);
  assert.equal(refs.reads, 1, "the labels were resolved");
  assert.equal(client.branches.ask, null);
  assert.equal(client.history.selected, head.hash);
}));

test("the row menu's Checkout commit on HEAD's commit detaches from a branch, and is disabled when detached there", () => scenario(async (s) => {
  const { client, refs } = s;
  const row = client.history.commits[1];
  client.repo.head = row.hash;
  row.refs = [{ kind: "branch", name: "main", head: true }];
  refs.next = () => refs.list({ head: row.hash, locals: [local("main", { sha: row.hash, head: true })] });

  // On a branch at the commit: the dialog opens on the commit, to detach.
  client.openHistoryRowMenu(row.hash, {}, s.host.cx);
  const item = client.rowMenuItems().flat().find((entry) => entry?.id === "checkout");
  assert.ok(item && !item.disabled, "HEAD on a branch can still detach");
  client.menuAction(item.id, s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.deepEqual(client.branches.ask?.items.map((entry) => entry.key), [`commit:${row.hash}`]);
  assert.match(text(find(dialog(s), "gbr-ask-title")), new RegExp(`Checkout ${row.short} \\(detached HEAD\\)`));
  assert.match(text(dialog(s)), /HEAD moves off main/);
  const runs = recordRuns(client);
  client.branches.confirm(s.host.cx);
  assert.equal(runs[0].plan.mode, "detach");
  assert.equal(runs[0].plan.branch, "main");
  client.branches.ask = null;

  // Detached at the commit: the item is disabled and says why.
  client.repo.branch = null;
  row.refs = [{ kind: "detached", name: "HEAD", head: true }];
  client.openHistoryRowMenu(row.hash, {}, s.host.cx);
  const detached = client.rowMenuItems().flat().find((entry) => entry?.id === "checkout");
  assert.equal(detached.disabled, true);
  assert.equal(detached.hint, "HEAD is here");
  // HEAD detached there by the time the list is read: a message, no dialog.
  const menu = client.rowMenu;
  client.rowMenu = null;
  refs.next = () => refs.list({ head: row.hash, branch: null, detached: true, locals: [local("main", { sha: sha("e") })] });
  client.branches.commitCheckout(menu, s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.branches.ask, null);
  assert.equal(client.lastMessage, `HEAD is already detached at ${row.short}.`);
}));
