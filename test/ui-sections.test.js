// The History subheader: Branches, Remotes, Stashes, Commits and Reflog as
// sections of the History tab. The main header keeps History and Changes; the
// History tab and the 1 key return to the last section used, [ and ]
// step through the sections, and the held graph keeps the subheader drawn above it.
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

async function open() {
  globalThis.__gcBackend = { total: 120, pageSize: 100, signatureVersion: 1, snapshotCalls: 0, pageCalls: [], changesCalls: 0 };
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench(HOME, { exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const host = new Host(bench);
  const client = new Gitstave();
  // Branches and Remotes read through a stand-in for readBranches: `reads`
  // counts the calls, and a test may hand out its own lists or hold one.
  const refs = { reads: 0, next: () => LIST() };
  client.init({ folder: HOME }, host.cx);
  client.refSections.reader = async () => { refs.reads++; return refs.next(); };
  assert.equal(await host.settle(), true);
  assert.equal(client.history.loaded, true);
  bench.virtualRange = { start: 0, end: 3 };
  return { client, host, bench, refs };
}

const sha = (c) => c.repeat(40);
const TIME = 1_700_000_000;
const local = (name, extra = {}) => ({ name, ref: `refs/heads/${name}`, sha: sha("b"), head: false, upstream: null,
  upstreamRemote: null, track: "", ahead: 0, behind: 0, gone: false, worktree: null, subject: `${name} work`, date: TIME, ...extra });
const remoteRef = (remote, branch, extra = {}) => ({ name: `${remote}/${branch}`, ref: `refs/remotes/${remote}/${branch}`,
  remote, branch, sha: sha("c"), subject: `${branch} on ${remote}`, date: TIME, ...extra });
function LIST(extra = {}) {
  return {
    head: sha("a"), branch: "main", detached: false, unborn: false,
    locals: [
      local("main", { sha: sha("a"), head: true, upstream: "refs/remotes/origin/main", upstreamRemote: "origin",
        track: "[ahead 1]", ahead: 1 }),
      local("topic"),
    ],
    remoteBranches: [remoteRef("origin", "feature"), remoteRef("origin", "main"), remoteRef("upstream", "dev")],
    tags: [],
    remotes: [{ name: "upstream", url: "https://example.test/up.git" }, { name: "origin", url: "https://example.test/o.git" }],
    worktrees: [],
    ...extra,
  };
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
const ids = (node, out = []) => {
  if (node?.attrs?.id) out.push(node.attrs.id);
  for (const child of node?._children ?? []) ids(child, out);
  return out;
};
const text = (node) => (node?._children ?? []).map((c) => typeof c === "string" ? c : text(c)).join("");
const body = ({ client, host }) => client.body(client.colors, "mono", host.cx);
const header = ({ client, host }) => client.header(client.colors, host.cx);
const click = (node, s) => node.attrs.on_click({}, s.host.cx);
const press = (s, keystroke) => s.client.keyDown({ key: keystroke.slice(-1), keystroke, modifiers: {} }, s.host.cx);
const SEGMENTS = ["gc-section-branches", "gc-section-remotes", "gc-section-stashes", "gc-section-history", "gc-section-reflog"];

test("the header has History and Changes only, wide and narrow", () => scenario(async (s) => {

  for (const narrow of [false, true]) {
    s.client.narrow = narrow;
    const tabs = ids(header(s)).filter((id) => id.startsWith("gc-tab-"));
    assert.deepEqual(tabs, ["gc-tab-history", "gc-tab-changes"]);
  }
}));

test("the subheader draws the five sections in order, Stashes with its count", () => scenario(async (s) => {

  const view = body(s);
  const sections = find(view, "gc-sections");
  assert.ok(sections);
  assert.equal(find(sections, "gch-area"), null, "drawn outside the graph's area");
  assert.ok(find(view, "gch-area"));
  assert.deepEqual(ids(sections).filter((id) => id.startsWith("gc-section-")), SEGMENTS);
  assert.equal(text(find(sections, "gc-section-history")), "Commits");
  assert.equal(text(find(sections, "gc-section-stashes")), "Stashes");
  assert.equal(text(find(sections, "gc-section-reflog")), "Reflog", "Reflog shows no count");
  s.client.stashes.loaded = true;
  s.client.stashes.list = [{ oid: "a" }, { oid: "b" }];
  assert.equal(text(find(body(s), "gc-section-stashes")), "Stashes2");
  s.client.narrow = true;
  assert.deepEqual(ids(find(body(s), "gc-sections")).filter((id) => id.startsWith("gc-section-")), SEGMENTS);
}));

test("the subheader and the scope toggle are plain tabs split by dividers, no frames", () => scenario(async (s) => {
  const t = s.client.colors;
  const all = (node, out = []) => {
    out.push(node);
    for (const child of node?._children ?? []) if (child && typeof child === "object") all(child, out);
    return out;
  };
  const view = body(s);
  const sections = find(view, "gc-sections");
  const scope = find(view, "gch-all");
  const scopeRow = all(view).find((n) => (n._children ?? []).includes(scope));
  for (const [row, n] of [[sections, 5], [scopeRow, 2]]) {
    const nodes = all(row);
    assert.equal(nodes.filter((x) => (x.calls ?? []).some((c) => c.startsWith("border"))).length, 0, "no borders");
    assert.equal(nodes.filter((x) => x.attrs?.w === 1).length, n - 1, "a divider between each pair");
  }
  const active = find(sections, "gc-section-history");
  assert.equal(active.attrs.background, t.accent + "1f");
  assert.equal(active.attrs.color, t.accent);
  assert.equal(find(sections, "gc-section-reflog").attrs.background, undefined, "inactive tabs have no background");
  assert.equal(find(view, s.client.scope === "all" ? "gch-all" : "gch-current").attrs.color, t.accent);
}));

test("sections switch from the subheader and the History tab returns to the last one", () => scenario(async (s) => {

  const { client } = s;
  assert.equal(client.view, "history");
  click(find(body(s), "gc-section-branches"), s);
  assert.equal(client.view, "branches");
  assert.equal(client.historySection, "branches");
  let view = body(s);
  assert.ok(find(view, "gc-sections"), "the subheader stays");
  assert.equal(find(view, "gch-area"), null);
  assert.ok(find(header(s), "gc-tab-history"));
  click(find(view, "gc-section-remotes"), s);
  assert.equal(client.view, "remotes");
  click(find(header(s), "gc-tab-changes"), s);
  assert.equal(client.view, "changes");
  assert.equal(find(body(s), "gc-sections"), null, "Changes has no subheader");
  click(find(header(s), "gc-tab-history"), s);
  assert.equal(client.view, "remotes");
  click(find(body(s), "gc-section-stashes"), s);
  assert.equal(client.view, "stashes");
  assert.ok(find(body(s), "gc-sections"));
  click(find(body(s), "gc-section-history"), s);
  assert.equal(client.view, "history");
  click(find(body(s), "gc-section-reflog"), s);
  assert.equal(client.view, "reflog");
  assert.equal(client.historySection, "reflog");
  assert.ok(find(body(s), "gc-sections"), "Reflog keeps the subheader");
  assert.ok(find(header(s), "gc-tab-history"));
  click(find(header(s), "gc-tab-changes"), s);
  click(find(header(s), "gc-tab-history"), s);
  assert.equal(client.view, "reflog", "the History tab returns to Reflog");
  click(find(body(s), "gc-section-history"), s);
  assert.equal(client.view, "history");
  assert.equal(await s.host.settle(), true);
}));

test("1 opens the last History section, 2 Changes, and [ and ] step through the sections", () => scenario(async (s) => {

  const { client } = s;
  client.inputFocused = false;
  press(s, "1");
  assert.equal(client.view, "history");
  // Herdr's Ctrl+digits and the dropped 3 and 4 switch nothing.
  for (const k of ["ctrl-2", "3", "4"]) {
    press(s, k);
    assert.equal(client.view, "history", k + " switches nothing");
  }
  press(s, "[");
  assert.equal(client.view, "stashes");
  press(s, "2");
  assert.equal(client.view, "changes");
  press(s, "]");
  assert.equal(client.view, "changes", "[ and ] only act in History");
  press(s, "1");
  assert.equal(client.view, "stashes");
  press(s, "ctrl-shift-c");
  assert.equal(client.view, "changes");
  press(s, "ctrl-shift-h");
  assert.equal(client.view, "stashes");
  const walked = [];
  for (let i = 0; i < 5; i++) { press(s, "]"); walked.push(client.view); }
  assert.deepEqual(walked, ["history", "reflog", "branches", "remotes", "stashes"], "] wraps after Reflog");
  press(s, "[");
  press(s, "[");
  press(s, "[");
  assert.equal(client.view, "reflog", "[ wraps before Branches");
  assert.equal(client.historySection, "reflog");
  assert.ok(find(find(body(s), "gc-sections"), "gc-section-reflog"), "the subheader follows");
  // A layout that types [ with AltGr: the typed character counts.
  s.client.keyDown({ key: "f", keystroke: "ctrl-alt-f", key_char: "[", modifiers: { control: true, alt: true } }, s.host.cx);
  assert.equal(client.view, "history");
  // Cmd+[ is the narrow pane's Back, not a section step.
  s.client.keyDown({ key: "[", keystroke: "cmd-[", modifiers: { platform: true } }, s.host.cx);
  assert.equal(client.view, "history");
  press(s, "2");
  press(s, "1");
  assert.equal(client.view, "history");
  // A focused field keeps its keys.
  client.inputFocused = true;
  for (const k of ["2", "]"]) {
    press(s, k);
    assert.equal(client.view, "history", k + " typed into a field switches nothing");
  }
  client.inputFocused = false;
  assert.equal(await s.host.settle(), true);
}));

test("the held graph keeps the subheader drawn", () => scenario(async (s) => {

  s.client.holdHistory();
  s.client.history = { ...s.client.history, commits: [], rows: [], loaded: false };
  assert.ok(s.client.heldHistory);
  const view = body(s);
  assert.ok(find(view, "gc-sections"));
  assert.ok(find(view, "gch-area"));
  assert.ok(find(view, s.client.ids.history));
}));

test("a switch keeps the subheader drawn over every History section", () => scenario(async (s) => {

  const { client, host } = s;
  for (const section of ["history", "branches", "remotes", "stashes", "reflog"]) {
    client.setView(section, host.cx);
    assert.equal(await host.settle(), true);
    globalThis.__gcBackend.resolveDelay = 50;
    client.openPath(host.cx, `D:/fixture/other-${section}`);
    assert.ok(client.switchingTo);
    const view = body(s);
    assert.ok(find(view, "gc-sections"), `${section} keeps the subheader`);
    assert.equal(find(find(view, "gc-sections"), `gc-section-${section}`) !== null, true);
    globalThis.__gcBackend.resolveDelay = 0;
    assert.equal(await host.settle(), true);
    assert.equal(client.switchingTo, null);
    assert.equal(client.view, section);
    if (section === "stashes") assert.equal(client.stashes.loaded, true, "the new stack is read");
  }
}));

test("Reflog still reads only when entered", () => scenario(async (s) => {
  const { client, host, bench } = s;
  const calls = [];
  bench.exec = async (_cmd, args) => { calls.push(args ?? []); return { code: 0, stdout: "", stderr: "" }; };
  const reflogReads = () => calls.filter((args) => args.includes("reflog")).length;
  for (const section of ["branches", "remotes", "stashes", "history"]) {
    client.setView(section, host.cx);
    assert.equal(await host.settle(), true);
  }
  client.refreshAll(host.cx);
  assert.equal(await host.settle(), true);
  assert.equal(reflogReads(), 0, "no other section reads the reflog");
  click(find(body(s), "gc-section-reflog"), s);
  assert.equal(await host.settle(), true);
  assert.ok(reflogReads() > 0, "entering Reflog reads it");
}));

// ---- Branches and Remotes --------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rowIds = (s, section) => ids(find(body(s), s.client.ids[section === "branches" ? "refBranches" : "refRemotes"]))
  .filter((id) => id.startsWith("grs-row-"));
const clickRow = (s, key, count = 1) => {
  s.client.refSections.pressed({ click_count: count, modifiers: {} });
  clickListRow(body(s), `grs-row-${key}`, s.host.cx);
};
const typeFilter = (s, section, value) => {
  const field = s.client.refSections.fields[section];
  field.set_value(value);
  for (const handle of field._events.change ?? []) handle({}, s.host.cx);
};
const key = (s, name) => s.client.keyDown({ key: name, keystroke: name, modifiers: {} }, s.host.cx);
async function enter(s, section) {
  s.bench.virtualRange = { start: 0, end: 50 };
  s.client.setView(section, s.host.cx);
  assert.equal(await s.host.settle(), true);
}
async function watching(s) {
  for (let i = 0; i < 100 && !(s.client.validated && s.client.watch.started); i++) await sleep(20);
  assert.equal(await s.host.settle(), true);
  return (paths) => s.bench.watches.filter((w) => w.dir === s.bench.repo).at(-1).emit(paths);
}
const recordRuns = (client) => {
  const runs = [];
  client.branches.run = (_cx, write, action, plan) => runs.push({ write: write.name, action, plan });
  return runs;
};

test("Branches and Remotes read nothing before a section is entered", () => scenario(async (s) => {
  const { client, refs } = s;
  const emit = await watching(s);
  emit([`${s.bench.repo}/.git/refs/heads/x`]);
  assert.equal(await s.host.settle({ timeout: 10000 }), true);
  assert.equal(refs.reads, 0);
  assert.equal(client.sectionCount("branches"), null, "no count before the list loaded");
  assert.equal(text(find(body(s), "gc-section-branches")), "Branches");
  await enter(s, "branches");
  assert.equal(refs.reads, 1);
  assert.equal(client.sectionCount("branches"), 2);
  assert.equal(client.sectionCount("remotes"), 3);
  assert.equal(text(find(body(s), "gc-section-branches")), "Branches2");
  assert.deepEqual(rowIds(s, "branches"), ["grs-row-local:main", "grs-row-local:topic"]);
  const main = find(body(s), "grs-row-local:main");
  assert.match(text(main), /main/);
  assert.match(text(main), /origin\/main/);
  assert.match(text(main), /\u21911/, "ahead is drawn");
  await enter(s, "remotes");
  assert.equal(refs.reads, 2, "entering reads again");
  assert.deepEqual(rowIds(s, "remotes"), ["grs-row-remotehost:origin", "grs-row-remote:origin/feature",
    "grs-row-remote:origin/main", "grs-row-remotehost:upstream", "grs-row-remote:upstream/dev"], "origin first, grouped");
  assert.match(text(find(body(s), "grs-row-remote:origin/main")), /tracked by main/);
  assert.doesNotMatch(text(find(body(s), "grs-row-remote:origin/feature")), /tracked by/);
}));

test("the old rows stay drawn through a refresh, and a failed one adds its error", () => scenario(async (s) => {
  const { client, refs } = s;
  await enter(s, "branches");
  let release;
  refs.next = () => new Promise((resolve) => { release = resolve; });
  client.refSections.load(s.host.cx);
  await sleep(10);
  assert.equal(client.refSections.loading, true);
  assert.deepEqual(rowIds(s, "branches"), ["grs-row-local:main", "grs-row-local:topic"], "the old rows stay");
  assert.match(text(body(s)), /Reading/);
  release(LIST({ locals: [...LIST().locals, local("zeta")] }));
  assert.equal(await s.host.settle(), true);
  assert.deepEqual(rowIds(s, "branches"), ["grs-row-local:main", "grs-row-local:topic", "grs-row-local:zeta"]);
  const before = client.refSections.list;
  refs.next = () => LIST({ locals: [...LIST().locals, local("zeta")] });
  client.refSections.load(s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(client.refSections.list, before, "an unchanged list keeps its object");
  refs.next = async () => { throw new Error("for-each-ref broke"); };
  client.refSections.load(s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.match(text(find(body(s), "grs-error-branches")), /for-each-ref broke/);
  assert.equal(rowIds(s, "branches").length, 3, "the rows stay under the error");
}));

test("a refs event reloads a shown section and only marks a hidden one stale", () => scenario(async (s) => {
  const { client, refs } = s;
  const emit = await watching(s);
  await enter(s, "branches");
  assert.equal(refs.reads, 1);
  emit([`${s.bench.repo}/.git/refs/heads/topic`]);
  assert.equal(await s.host.settle({ timeout: 10000 }), true);
  assert.equal(refs.reads, 2, "shown: the event reads again");
  client.setView("history", s.host.cx);
  assert.equal(await s.host.settle(), true);
  emit([`${s.bench.repo}/.git/refs/heads/topic`]);
  assert.equal(await s.host.settle({ timeout: 10000 }), true);
  assert.equal(refs.reads, 2, "hidden: nothing is read");
  assert.equal(client.refSections.stale, true);
  await enter(s, "remotes");
  assert.equal(refs.reads, 3, "entering reads the stale list");
  assert.equal(client.refSections.stale, false);
}));

test("a read from an older generation is dropped", () => scenario(async (s) => {
  const { client, refs } = s;
  await enter(s, "branches");
  let release;
  refs.next = () => new Promise((resolve) => { release = resolve; });
  client.refSections.load(s.host.cx);
  await sleep(10);
  client.gen++;
  release(LIST({ locals: [local("other")] }));
  await sleep(20);
  assert.deepEqual(client.refSections.list.locals.map((row) => row.name), ["main", "topic"]);
  // A reopen of the same repository bumps the generation without a reset:
  // the dropped read must not leave the next one queued behind it.
  refs.next = () => new Promise((resolve) => { release = resolve; });
  client.refSections.load(s.host.cx);
  await sleep(10);
  client.gen++;
  client.resetLoads();
  assert.equal(client.refSections.loading, false, "the dropped read shows no Reading hint");
  refs.next = () => LIST({ locals: [...LIST().locals, local("zeta")] });
  const reads = refs.reads;
  client.refSections.load(s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(refs.reads, reads + 1, "the next read runs at once");
  assert.equal(client.refSections.list.locals.length, 3);
  release(LIST({ locals: [local("late")] }));
  await sleep(20);
  assert.equal(client.refSections.list.locals.length, 3, "the dropped read stays dropped");
}));

test("the filter narrows the rows, and its field takes `/` and Escape", () => scenario(async (s) => {
  const { client } = s;
  await enter(s, "remotes");
  typeFilter(s, "remotes", "dev");
  assert.deepEqual(rowIds(s, "remotes"), ["grs-row-remotehost:upstream", "grs-row-remote:upstream/dev"]);
  typeFilter(s, "remotes", "origin");
  assert.equal(rowIds(s, "remotes").length, 3, "a remote's name keeps its branches");
  typeFilter(s, "remotes", "nothing-matches");
  assert.deepEqual(rowIds(s, "remotes"), []);
  assert.match(text(body(s)), /No remote branches match the filter/);
  await enter(s, "branches");
  assert.equal(rowIds(s, "branches").length, 2, "the Branches filter is its own");
  client.inputFocused = false;
  // The stub field fires no focus events of its own.
  const field = client.refSections.fields.branches;
  const fire = (name) => { for (const handle of field._events[name] ?? []) handle({}, s.host.cx); };
  field.focus = () => fire("focus");
  field.blur = () => fire("blur");
  key(s, "/");
  assert.equal(client.refSections.focused, "branches");
  assert.equal(client.inputFocused, true);
  typeFilter(s, "branches", "top");
  assert.deepEqual(rowIds(s, "branches"), ["grs-row-local:topic"]);
  key(s, "escape");
  assert.equal(client.refSections.query("branches"), "");
  assert.equal(rowIds(s, "branches").length, 2);
  key(s, "escape");
  assert.equal(client.refSections.focused, null);
}));

test("selecting a row shows the action bar, and its actions go through Branches.run", () => scenario(async (s) => {
  const { client } = s;
  const runs = recordRuns(client);
  await enter(s, "branches");
  assert.equal(find(body(s), "grs-actions-branches"), null);
  clickRow(s, "local:topic");
  const bar = find(body(s), "grs-actions-branches");
  assert.ok(find(bar, "grs-checkout"));
  assert.ok(find(bar, "grs-delete"));
  click(find(bar, "grs-checkout"), s);
  assert.equal(client.branches.ask.kind, "checkout", "Checkout opens the checkout dialog");
  client.branches.confirm(s.host.cx);
  const review = client.changes.review ?? null;
  assert.deepEqual(runs.at(-1), { write: "writeSwitch", action: null,
    plan: { head: sha("a"), branch: "main", review, mode: "switch", name: "topic", targetSha: sha("b"), local: "keep" } });
  client.branches.ask = null;
  // The row's ask carries the row and its list.
  click(find(body(s), "grs-delete"), s);
  assert.equal(client.branches.ask.kind, "delete");
  assert.equal(client.branches.ask.row.name, "topic");
  assert.equal(client.branches.ask.list, client.refSections.list);
  client.branches.confirm(s.host.cx);
  assert.equal(runs.at(-1).write, "writeBranch");
  assert.equal(runs.at(-1).action, "delete");
  assert.equal(runs.at(-1).plan.name, "topic");
  client.branches.ask = null;
  // Remotes: the popup's remote set, and Fetch on a remote's header.
  await enter(s, "remotes");
  clickRow(s, "remote:upstream/dev");
  const remoteBar = find(body(s), "grs-actions-remotes");
  for (const id of ["grs-checkout", "grs-new-from-row", "grs-rebase", "grs-delete-remote-branch"]) assert.ok(find(remoteBar, id), id);
  click(find(remoteBar, "grs-checkout"), s);
  client.branches.confirm(s.host.cx);
  assert.deepEqual(runs.at(-1).plan, { head: sha("a"), branch: "main", review,
    mode: "track", name: "dev", start: "refs/remotes/upstream/dev", targetSha: sha("c"), local: "keep" });
  client.branches.ask = null;
  clickRow(s, "remotehost:origin");
  click(find(find(body(s), "grs-actions-remotes"), "grs-fetch"), s);
  assert.equal(runs.at(-1).write, "writeRemote");
  assert.equal(runs.at(-1).action, "fetch");
  assert.equal(runs.at(-1).plan.name, "origin");
}));

test("a double-click or Enter opens the checkout dialog; the current branch has nothing to check out", () => scenario(async (s) => {
  const { client } = s;
  const runs = recordRuns(client);
  await enter(s, "branches");
  clickRow(s, "local:topic");
  assert.equal(client.branches.ask, null, "a single click only selects");
  clickRow(s, "local:topic", 2);
  assert.equal(client.branches.ask?.kind, "checkout");
  key(s, "enter");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].plan.name, "topic");
  client.branches.ask = null;
  clickRow(s, "local:main");
  clickRow(s, "local:main", 2);
  assert.equal(client.branches.ask, null, "the current branch is not switched to");
  clickRow(s, "local:main");
  clickRow(s, "local:topic", 2);
  assert.equal(client.branches.ask, null, "a second press on another row is no double-click");
  client.inputFocused = false;
  key(s, "up");
  assert.equal(client.refSections.selected.branches, "local:main");
  key(s, "down");
  assert.equal(client.refSections.selected.branches, "local:topic");
  key(s, "enter");
  assert.equal(client.branches.ask?.kind, "checkout");
  key(s, "escape");
  assert.equal(client.branches.ask, null, "Escape cancels the dialog");
  assert.equal(runs.length, 1);
  key(s, "escape");
  assert.equal(client.refSections.selected.branches, null);
}));

test("a click from an older list or a section no longer shown is dropped", () => scenario(async (s) => {
  const { client, refs } = s;
  const runs = recordRuns(client);
  await enter(s, "branches");
  const old = body(s);
  refs.next = () => LIST({ locals: [...LIST().locals, local("zeta")] });
  client.refSections.load(s.host.cx);
  assert.equal(await s.host.settle(), true);
  client.refSections.pressed({ click_count: 1 });
  clickListRow(old, "grs-row-local:topic", s.host.cx);
  assert.equal(client.refSections.selected.branches, null, "the older list's click does nothing");
  clickRow(s, "local:topic");
  const checkout = find(find(body(s), "grs-actions-branches"), "grs-checkout");
  client.setView("history", s.host.cx);
  click(checkout, s);
  assert.equal(runs.length, 0, "a button of a section no longer shown does nothing");
  assert.equal(await s.host.settle(), true);
}));
