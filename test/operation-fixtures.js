import { join } from "node:path";
import { commit, initRepo, sh, temp, write } from "./helpers.js";

export function runGit(dir, args, expected = 0, env = {}) {
  try {
    const out = sh(dir, args, { GIT_EDITOR: "false", ...env });
    if (expected === 0) return out;
  } catch (error) {
    if (error.status === expected) return error.stdout ?? "";
    throw error;
  }
  throw new Error(`Expected git ${args.join(" ")} to exit ${expected}.`);
}

export function divergent({ binary = false, steps = 1 } = {}) {
  const dir = initRepo(temp("gitstave-operation-"));
  const repo = { root: dir, gitDir: join(dir, ".git") };
  const binaryFiles = (value) => binary ? { "binary.dat": Buffer.from([0, value]) } : {};
  const files = (side, value) => ({ "one.txt": `${side}\n`, "two.txt": `${side}\n`, ...binaryFiles(value) });
  const base = commit(dir, "base", { files: files("base", 1) });
  runGit(dir, ["checkout", "-qb", "topic"]);
  const first = commit(dir, "topic one", { files: { "one.txt": "topic\n", ...binaryFiles(2) } });
  const topic = steps > 1 ? commit(dir, "topic two", { files: { "two.txt": "topic\n" } }) : first;
  runGit(dir, ["checkout", "-q", "main"]);
  const main = commit(dir, "main", { files: files("main", 3) });
  return { dir, repo, base, first, topic, main };
}

export function startOperation(fixture, kind) {
  const { dir, base, topic } = fixture;
  if (kind === "rebase" || kind === "rebase-apply") {
    runGit(dir, ["checkout", "-q", "topic"]);
    runGit(dir, ["rebase", kind === "rebase" ? "--merge" : "--apply", "main"], 1);
    return topic;
  }
  if (kind === "revert") {
    runGit(dir, ["checkout", "--detach", "-q", topic]);
    const head = commit(dir, "newer", { files: { "one.txt": "newer\n", "two.txt": "newer\n" } });
    runGit(dir, ["revert", "--no-edit", `${base}..topic`], 1);
    return head;
  }
  if (kind === "am") {
    const mail = temp("gitstave-mail-");
    write(mail, "topic.patch", runGit(dir, ["format-patch", "--stdout", `${base}..topic`]));
    runGit(dir, ["am", "-3", join(mail, "topic.patch")], 128);
  }
  else if (kind === "merge") runGit(dir, ["merge", "topic"], 1);
  else runGit(dir, ["cherry-pick", `${base}..topic`], 1);
  return fixture.main;
}
