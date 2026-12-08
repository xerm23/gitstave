// Remote actions use the same result and worktree queue as Changes writes.
// A pull owns the queue through integration. Fetch and push check on the
// queue, then release it before running Git. Pushes send the reviewed OID to
// one ref. Publish sets tracking separately after rechecking the worktree.
import { git, gitError, gitInC, HOOK_TIMEOUT_MS, READ, resolveRepo, samePath } from "./git.js";
import { enqueueGit, gitQueueKey, mergeMessage, readChanges, staleReason, writeChanges } from "./changes.js";
import { beginUndoPush, observeUndoPush, recordHeadUndo, uncertainUndoPushes } from "./undo-record.js";

const HEADS = "refs/heads/";
const oid = (value) => typeof value === "string"
  && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value);
const reply = (code, message, changes = null, extra = {}) => ({ ok: code === "ok", code, message, changes, ...extra });
const cancelled = () => reply("cancelled", "The worktree is no longer selected.");
const stale = () => reply("stale", "The branch or remote destination changed. Review it again.");
const label = (target) => `${target.remote}/${target.ref.slice(HEADS.length)}`;

async function read(repo, args) {
  const result = await git(repo.root, [...READ, ...args]);
  if (result.code !== 0) throw new Error(gitError(result));
  return result.stdout;
}

export async function readRemotes(repo) {
  const stdout = await read(repo, ["remote", "-v"]);
  const remotes = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    // A partial clone appends its filter: "origin\t<url> (fetch) [blob:none]".
    const match = /^(.+?)\t(.*?) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(line);
    if (!match) continue;
    const [, name, url, kind] = match;
    if (!remotes.has(name)) remotes.set(name, { name, url: null, pushUrl: null, urls: [], pushUrls: [] });
    remotes.get(name)[kind === "fetch" ? "urls" : "pushUrls"].push(url);
  }
  for (const remote of remotes.values()) {
    remote.url = remote.urls[0] ?? "";
    remote.pushUrl = remote.pushUrls[0] === remote.url ? null : remote.pushUrls[0] ?? null;
  }
  return [...remotes.values()];
}

async function remoteConfig(repo) {
  const result = await git(repo.root, [...READ, "config", "--null", "--get-regexp", "^(branch|push|remote)\\.|^submodule\\.recurse$"]);
  if (result.code !== 0 && result.code !== 1) throw new Error(gitError(result));
  const config = new Map();
  for (const entry of result.stdout.split("\0").filter(Boolean)) {
    const i = entry.indexOf("\n");
    const key = i < 0 ? entry : entry.slice(0, i);
    const values = config.get(key) ?? [];
    values.push(i < 0 ? "true" : entry.slice(i + 1).replace(/\r$/, ""));
    config.set(key, values);
  }
  return config;
}

// Invert configured fetch refspecs to find the branch represented by a
// tracking ref. A destructive action needs a single unambiguous mapping.
export async function remoteTracking(repo, config) {
  config ??= await remoteConfig(repo);
  const remotes = [...config.keys()].filter((key) => /^remote\..+\.fetch$/.test(key));
  const match = (pattern, ref) => {
    if (pattern === ref) return "";
    const star = pattern.indexOf("*");
    if (star < 0) return null;
    const prefix = pattern.slice(0, star), suffix = pattern.slice(star + 1);
    return ref.startsWith(prefix) && ref.endsWith(suffix) && ref.length >= prefix.length + suffix.length
      ? ref.slice(prefix.length, ref.length - suffix.length) : null;
  };
  return (trackingRef) => {
    const targets = new Map();
    for (const key of remotes) {
      const remote = key.slice(7, -6), specs = config.get(key);
      for (const spec of specs) {
        const [from, to] = spec.replace(/^\+/, "").split(":");
        if (!from.startsWith(HEADS) || !to) continue;
        const glob = match(to, trackingRef);
        if (glob === null) continue;
        const ref = from.replace("*", glob);
        if (specs.some((negative) => negative.startsWith("^") && match(negative.slice(1), ref) !== null)) continue;
        targets.set(`${remote}\0${ref}`, { remote, ref });
      }
    }
    return targets.size === 1 ? targets.values().next().value : null;
  };
}

const last = (config, key) => config.get(key)?.at(-1);
const upstream = (config, branch) => {
  const remote = last(config, `branch.${branch}.remote`);
  const refs = config.get(`branch.${branch}.merge`);
  return remote && refs?.length === 1 && refs[0].startsWith(HEADS) ? { remote, ref: refs[0] } : null;
};

function mappedRef(spec, branch, source, checkedOut, destPrefix = HEADS) {
  const [from, to] = spec.replace(/^\+/, "").split(":");
  if (from === source || from === branch || (checkedOut && from === "HEAD")) {
    return to ? (to.startsWith("refs/") ? to : destPrefix + to) : source;
  }
  const star = from.indexOf("*");
  if (star < 0 || !to?.includes("*")) return null;
  const [prefix, suffix] = from.split("*");
  const match = prefix.startsWith("refs/") ? source : branch;
  if (!match.startsWith(prefix) || !match.endsWith(suffix) || match.length < prefix.length + suffix.length) return null;
  const ref = to.replace("*", match.slice(prefix.length, match.length - suffix.length));
  return ref.startsWith("refs/") ? ref : destPrefix + ref;
}

/**
 * Resolves the configured push destination for one branch, or null when Git
 * cannot infer a single branch target. The result describes the destination
 * only. It grants no permission to push or to honor a force refspec.
 */
export async function resolvePushTarget(repo, branch = repo.branch, config) {
  if (!branch) return null;
  config ??= await remoteConfig(repo);
  const source = HEADS + branch;
  const track = upstream(config, branch);
  const configured = [...config.keys()].filter((key) => /^remote\..+\.(url|pushurl)$/.test(key));
  const remotes = [...new Set(configured.map((key) => key.slice(7, key.lastIndexOf("."))))];
  const remote = last(config, `branch.${branch}.pushremote`) ?? last(config, "remote.pushdefault")
    ?? last(config, `branch.${branch}.remote`) ?? (remotes.length === 1 ? remotes[0] : "origin");
  if (remote === "." || !remotes.includes(remote)) return null;
  const specs = config.get(`remote.${remote}.push`);
  let ref;
  if (specs?.length) {
    const matches = [...new Set(specs.map((spec) => mappedRef(spec, branch, source, branch === repo.branch)).filter(Boolean))];
    ref = matches.length === 1 ? matches[0] : null;
  } else {
    const mode = last(config, "push.default") ?? "simple";
    if (mode === "current" || (mode === "simple" && remote !== track?.remote)) ref = source;
    else if (mode === "upstream" && remote === track?.remote) ref = track.ref;
    else if (mode === "simple" && track?.ref === source) ref = source;
  }
  return ref?.startsWith(HEADS) ? { remote, ref } : null;
}

async function destination(repo, target) {
  const [urls] = await Promise.all([
    read(repo, ["remote", "get-url", "--push", "--all", "--", target.remote]),
    read(repo, ["check-ref-format", target.ref]),
  ]);
  return { ...target, urls: urls.trimEnd().split(/\r?\n/) };
}

const sameTarget = (a, b) => a && b && a.remote === b.remote && a.ref === b.ref;
const sameDestination = (a, b) => sameTarget(a, b) && JSON.stringify(a.urls) === JSON.stringify(b.urls);

// Read on opening Commit options or pressing Shift, and again inside the
// write queue. Ordinary Changes reads don't need to run git config.
export async function readCommitPush(repo, config) {
  config ??= await remoteConfig(repo);
  const remotes = [...new Set([...config.keys()].filter((key) => /^remote\..+\.(url|pushurl)$/.test(key))
    .map((key) => key.slice(7, key.lastIndexOf("."))))].sort();
  const push = await resolvePushTarget(repo, repo.branch, config);
  return {
    branch: repo.branch, upstream: upstream(config, repo.branch), push, remotes,
    tracking: [config.get(`branch.${repo.branch}.remote`), config.get(`branch.${repo.branch}.merge`)],
    destinations: Object.fromEntries(remotes.map((name) => [name, [
      config.get(`remote.${name}.url`), config.get(`remote.${name}.pushurl`), config.get(`remote.${name}.fetch`),
    ]])),
  };
}

export function commitPushBlock(changes, info, { publish, amend, force } = {}) {
  if (!changes.branch) return "Checkout a branch before pushing.";
  if (!info || info.branch !== changes.branch) return "Checking the push destination\u2026";
  const { upstream: track, push, remotes } = info;
  if (publish) {
    if (track || changes.upstream) return "This branch already has an upstream.";
    if (!remotes.includes(publish)) return `Remote ${publish} is no longer configured.`;
    return null;
  }
  if (!track) return "Publish the branch first.";
  if (track.remote === "." || track.ref !== HEADS + changes.branch || !sameTarget(track, push)) {
    const tracking = track.remote === "." ? `local branch ${track.ref.slice(HEADS.length)}` : label(track);
    return `Upstream is ${tracking}. Push targets ${push ? label(push) : "no single remote branch"}.`;
  }
  if (!changes.upstreamKnown) return `Fetch ${track.remote} to compare with ${label(track)}.`;
  if (changes.behind) return "Pull first.";
  if (amend && changes.head && changes.ahead === 0 && !force) {
    return `HEAD is already on ${label(track)}. Amending requires a force push.`;
  }
  return null;
}

const sameConfig = (a, b, remote) => a.branch === b.branch
  && JSON.stringify([a.tracking, a.push, a.destinations[remote]]) === JSON.stringify([b.tracking, b.push, b.destinations[remote]]);

async function setPublishedUpstream(repo, info, target, current) {
  try {
    return await enqueueGit(gitQueueKey(repo), async () => {
      if (!current()) return cancelled();
      const config = await remoteConfig(repo);
      if (!sameConfig(info, await readCommitPush(repo, config), target.remote)
        || !sameDestination(target, await destination(repo, target))) return stale();
      const specs = info.destinations[target.remote][2] ?? [];
      const local = [...new Set(specs.map((rule) => mappedRef(rule, repo.branch, target.ref, false, "refs/remotes/")).filter(Boolean))];
      const tracks = local.length === 1 && sameTarget(target, (await remoteTracking(repo, config))(local[0]));
      if (!tracks) return reply("invalid", "The remote has no unambiguous fetch refspec for this branch.");
      const live = await resolveRepo(repo.root);
      if (live?.head !== repo.head || live?.branch !== repo.branch || !samePath(live.gitDir, repo.gitDir)) return stale();
      if (!current()) return cancelled();
      const set = await git(repo.root, ["branch", `--set-upstream-to=${local[0]}`, "--", repo.branch]);
      return set.code === 0 ? reply("ok", "") : reply("git-error", gitError(set));
    });
  } catch (error) {
    return reply("git-error", String(error?.message ?? error));
  }
}

/** Commit the reviewed index and reserve its exact OID for the push phase. */
export async function commitForPush(repo, review, entries, message, options, plan, isCurrent = () => true) {
  const current = () => isCurrent() !== false;
  const { info, publish, force } = plan;
  const target = publish ? { remote: publish, ref: HEADS + repo.branch } : info?.upstream;
  let prepared, attempt, endPush;
  try {
    const committed = await writeChanges(repo, review, "commit", entries, message, current, {
      ...options,
      push: {
        async check(before) {
          if (before.branch !== repo.branch || before.head !== repo.head) return stale();
          const live = await readCommitPush(repo);
          if (!info || !target || !sameConfig(info, live, target.remote)) return stale();
          const reason = commitPushBlock(before, live, { publish, amend: options.amend, force });
          if (reason) return reply("invalid", reason, before);
          prepared = await destination(repo, target);
          const [worktree, latest] = await Promise.all([resolveRepo(repo.root), readChanges(repo)]);
          if (!worktree || !samePath(worktree.root, repo.root) || !samePath(worktree.gitDir, repo.gitDir)
            || worktree.head !== before.head || worktree.branch !== before.branch
            || latest.branch !== before.branch || staleReason(repo, before.review, latest, [])) return stale();
          const moved = commitPushBlock(latest, live, { publish, amend: options.amend, force });
          if (moved) return reply("invalid", moved, latest);
        },
        reserve(output, changes) {
          // Git's summary contains the full OID with core.abbrev=no. Reject a
          // different HEAD even when a post-commit hook moved it successfully.
          if (changes?.branch !== repo.branch || !oid(changes.head)) return;
          const prefix = `[${repo.branch} `;
          const suffix = `${changes.head}]`;
          const written = output?.stdout.split(/\r?\n/).some((line) => {
            if (!line.startsWith(prefix)) return false;
            const summary = line.slice(prefix.length, line.indexOf("] ", prefix.length) + 1);
            return summary === suffix || (summary.startsWith("(") && summary.endsWith(") " + suffix));
          });
          if (!written) return;
          attempt = { repo: { ...repo, head: changes.head }, info, target: prepared, publish };
          if (!force) endPush = beginUndoPush(repo, prepared, changes.head);
        },
      },
    });
    if (!committed.ok) return committed;
    if (!attempt) {
      return reply("push-failed", "Committed. Push failed: The new commit could not be verified on the selected branch.", committed.changes);
    }
    if (force) return { ...committed, forceReview: attempt };
    let continuation;
    return { ...committed, continuePush: () => continuation ??= retryCommitPush(attempt, current, committed.changes, endPush) };
  } catch (error) {
    endPush?.();
    return reply("git-error", String(error?.message ?? error));
  }
}

export async function writeCommitAndPush(repo, review, entries, message, options, plan, isCurrent) {
  const result = await commitForPush(repo, review, entries, message, options, plan, isCurrent);
  return result.continuePush ? result.continuePush() : result;
}

/** Retry only the push. The saved OID and destination must still be current. */
export async function retryCommitPush(attempt, isCurrent = () => true, changes = null, reserved = null) {
  const { repo, info, target, publish } = attempt;
  const current = () => isCurrent() !== false;
  let retry = attempt;
  try {
    const checked = await enqueueGit(gitQueueKey(repo), async () => {
      if (!current()) return cancelled();
      const live = await resolveRepo(repo.root);
      if (!live || !samePath(live.root, repo.root) || !samePath(live.gitDir, repo.gitDir) || live.head !== repo.head || live.branch !== repo.branch) return stale();
      const config = await readCommitPush(repo);
      if (!sameConfig(info, config, target.remote) || !sameDestination(target, await destination(repo, target))) return stale();
      reserved ??= beginUndoPush(repo, target, repo.head);
      return null;
    });
    const action = publish ? "publish" : "push";
    const result = checked ?? await executePush(repo, action, {}, { target, publish, publishInfo: info, endPush: reserved }, current);
    const { code } = result;
    if (code === "unknown") {
      return reply("push-failed", `Committed. ${result.message}`, result.changes ?? changes);
    }
    if (result.ok) return reply("ok", `Committed. ${result.message}`, result.changes ?? changes);
    if (["stale", "cancelled"].includes(code)) retry = null;
    return reply("push-failed", `Committed. Push failed: ${result.message}`, result.changes ?? changes,
      { retry, rejected: code === "rejected" ? { target } : null });
  } catch (error) {
    return reply("push-failed", `Committed. Push failed: ${String(error?.message ?? error)}`, changes, { retry });
  } finally {
    reserved?.();
  }
}

async function pushPlan(repo, action, plan, config) {
  const source = HEADS + repo.branch;
  const track = upstream(config, repo.branch);
  const publishing = !track || track.remote === "." || track.ref !== source;
  const remotes = (await read(repo, ["remote"])).trim().split(/\r?\n/).filter((name) => name && name !== ".");
  if (!remotes.length) return reply("invalid", "No Git remote is configured.");
  const other = track && track.remote !== "." && track.ref !== source && remotes.includes(track.remote) ? track : null;
  const push = await resolvePushTarget(repo, repo.branch, config);
  if (action === "push" && publishing && (remotes.length > 1 || other)) {
    return reply("choose-publish", "", null, {
      branch: repo.branch,
      destinations: await Promise.all(remotes.map((remote) => destination(repo, { remote, ref: source }))),
      other: other ? await destination(repo, other) : null,
    });
  }
  if (publishing && (action === "push" || action === "publish" || plan.publish)) {
    const remote = plan.remote ?? (remotes.length === 1 ? remotes[0] : null);
    if (!remotes.includes(remote)) return reply("invalid", "Choose a remote to publish this branch.");
    const target = await destination(repo, { remote, ref: source });
    if (plan.target && !sameDestination(plan.target, target)) return stale();
    return { target, publish: true };
  }
  if (action === "publish" || plan.publish) return stale();
  if (["push-target", "push-upstream"].includes(action) && !plan.target) return stale();
  const target = action === "push-upstream" ? other
    : plan.upstream ? (track?.remote !== "." && remotes.includes(track?.remote) ? track : null)
    : push;
  if (!target) return reply("invalid", "Git's configuration does not select a single branch to push.");
  const resolved = await destination(repo, target);
  if (plan.target && !sameDestination(plan.target, resolved)) return stale();
  if (action === "push" && resolved.ref !== source) {
    return reply("confirm-push", "", null, { target: resolved });
  }
  return { target: resolved, publish: false };
}

async function remoteTip(repo, url, ref) {
  const uncertain = uncertainUndoPushes(repo).filter((marker) =>
    marker.root === repo.root && marker.ref === ref && marker.urls.has(url));
  const stdout = await read(repo, ["ls-remote", "--refs", "--", url, ref]);
  const match = stdout.split(/\r?\n/).map((line) => line.split("\t")).find(([, name]) => name === ref);
  const tip = oid(match?.[0]) ? match[0] : null;
  if (tip) {
    for (const marker of uncertain) {
      if (tip === marker.source || (ref.startsWith(HEADS) && await ancestor(repo, marker.source, tip).catch(() => false))) {
        observeUndoPush(repo, marker, url);
      }
    }
  }
  return tip;
}

async function settleUndoPushes(repo) {
  const probes = new Map();
  for (const { urls, ref, root } of uncertainUndoPushes(repo)) {
    for (const url of urls) probes.set(JSON.stringify([root, url, ref]), { root, url, ref });
  }
  await Promise.allSettled([...probes.values()].map(({ root, url, ref }) => remoteTip({ ...repo, root }, url, ref)));
}

async function pushArgs(repo) {
  const config = await remoteConfig(repo);
  let check = ["check", "on-demand", "only"].includes(last(config, "push.recursesubmodules"));
  if (!check && config.has("submodule.recurse")) {
    check = (await read(repo, ["config", "--type=bool", "--get", "submodule.recurse"])).trim() === "true";
  }
  return ["push", "--porcelain", "--no-follow-tags", `--recurse-submodules=${check ? "check" : "no"}`];
}

async function reviewForce(repo, target, plan) {
  if (target.urls.length !== 1) return reply("invalid", "Force push requires a remote with one push URL.");
  const expected = await remoteTip(repo, target.urls[0], target.ref);
  if (!expected) return reply("invalid", "The destination branch no longer exists.");
  const log = await git(repo.root, [...READ, "log", "--format=%H%x00%s", `${repo.head}..${expected}`, "--"]);
  if (log.code !== 0) return reply("invalid", `Fetch ${target.remote} before reviewing the commits a force push would remove.`);
  const commits = log.stdout.trimEnd().split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash, subject] = line.split("\0");
    return { hash, subject };
  });
  if (!commits.length) return reply("invalid", "A regular push can update this destination.");
  return reply("confirm-force", "", null, {
    target, expected, commits, upstream: Boolean(plan.upstream), publish: Boolean(plan.publish), remote: target.remote,
  });
}

const freshChanges = (repo) => repo.bare ? null : readChanges(repo).catch(() => null);
const unknown = (action, changes) => reply("unknown", `Git may still be running. The ${action} result is unknown.`, changes);

// Without a remote name every configured remote is fetched (--all).
export async function fetchRemote(repo, current, { remote, prune } = {}) {
  if (!current()) return cancelled();
  let result;
  try {
    const args = ["fetch", ...(prune ? ["--prune"] : []), ...(remote ? ["--", remote] : ["--all"])];
    result = await git(repo.root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    return unknown(remote ? `fetch from ${remote}` : "fetch", await freshChanges(repo));
  }
  if (result.code === 0) await settleUndoPushes(repo);
  const changes = await freshChanges(repo);
  return result.code === 0 ? reply("ok", remote ? `Fetched ${remote}.` : "Fetched all remotes.", changes)
    : reply("git-error", gitError(result, "Fetch failed"), changes);
}

// Push a reviewed tag or remove exactly the branch/tag tip the user reviewed.
// As with branch pushes, the network command runs after releasing the queue.
export async function pushRemoteRef(repo, target, source, expected, current) {
  const { ref, remote, urls, endPush } = target;
  const deleting = source === null;
  if (deleting && !oid(expected)) return stale();
  const args = await pushArgs(repo);
  if (deleting) args.push(`--force-with-lease=${ref}:${expected}`);
  args.push("--", remote, `${source ?? ""}:${ref}`);
  const verb = deleting ? "delete" : "push";
  const success = (changes) => reply("ok", `${deleting ? "Deleted" : "Pushed"} ${ref} on ${remote}.`, changes);
  let result;
  if (!current()) return cancelled();
  try {
    result = await gitInC(repo.root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    endPush?.(true);
    const changes = await freshChanges(repo);
    try {
      const tips = await Promise.all(urls.map((url) => remoteTip(repo, url, ref)));
      if (tips.length && tips.every((tip) => tip === source)) return success(changes);
    } catch { /* The destination could not be verified. */ }
    return unknown(`${verb} on ${remote}`, changes);
  }
  if (result.code === 0) await settleUndoPushes(repo);
  const changes = await freshChanges(repo);
  if (result.code === 0) return success(changes);
  if (/^!\t[^\r\n]*\t\[rejected\] \(stale info\)/m.test(result.stdout)) {
    return reply("stale", `${ref} on ${remote} changed. Fetch and review it again.`, changes);
  }
  return reply("git-error", `${remote}: ${gitError(result, `Git ${verb} failed`)}`, changes);
}

async function executePush(repo, action, plan, prepared, current) {
  const { target, publish, publishInfo, endPush } = prepared;
  if (!current()) return cancelled();
  if (action === "review-force") return reviewForce(repo, target, plan);
  const force = action === "force-push";
  if (force && (!oid(plan.expected) || !plan.target || target.urls.length !== 1)) {
    return reply("invalid", "Review the remote commits before force pushing.");
  }
  const args = await pushArgs(repo);
  if (force) args.push(`--force-with-lease=${target.ref}:${plan.expected}`);
  args.push("--", target.remote, `${repo.head}:${target.ref}`);
  const verb = force ? "force push" : publish ? "publish" : "push";
  const success = async () => {
    const tracked = publish ? await setPublishedUpstream(repo, publishInfo, target, current) : null;
    const message = !publish ? `Pushed to ${label(target)}.` : tracked.ok ? `Published to ${label(target)}.`
      : `Pushed to ${label(target)}. Upstream setup failed: ${tracked.message}`;
    return reply("ok", message, await freshChanges(repo));
  };
  let result;
  if (!current()) return cancelled();
  try {
    result = await gitInC(repo.root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    endPush?.(true);
    try {
      await git(repo.root, ["fetch", "--", target.remote]);
      const tips = await Promise.all(target.urls.map((url) => remoteTip(repo, url, target.ref)));
      if (tips.length && tips.every((tip) => tip === repo.head)) return success();
    } catch { /* The landed update could not be verified. */ }
    return unknown(verb, await freshChanges(repo));
  }
  if (result.code === 0) {
    await settleUndoPushes(repo);
    return success();
  }
  const changes = await freshChanges(repo);
  const rejected = /^!\t[^\r\n]*\t\[rejected\] \((?:non-fast-forward|fetch first)\)/m.test(result.stdout);
  const brokenLease = force && /^!\t[^\r\n]*\t\[rejected\] \(stale info\)/m.test(result.stdout);
  if (brokenLease) return reply("stale", "The remote branch changed since the force push was reviewed.", changes);
  return reply(rejected && !force ? "rejected" : "git-error", gitError(result, "Push failed"), changes,
    rejected && !force ? { target, upstream: action === "push-upstream", publish, remote: target.remote } : {});
}

// The remote-tracking ref the upstream maps to, e.g. refs/remotes/origin/x.
async function upstreamRef(repo, track) {
  const result = await git(repo.root, [...READ, "rev-parse", "--symbolic-full-name", "@{upstream}"]);
  const ref = result.code === 0 ? result.stdout.trim() : "";
  return ref.startsWith("refs/remotes/") ? ref : "refs/remotes/" + label(track);
}

async function trackedTip(repo, track) {
  const rev = track.remote === "." ? track.ref : "@{upstream}";
  const result = await git(repo.root, [...READ, "rev-parse", "--verify", rev + "^{commit}"]);
  return result.code === 0 && oid(result.stdout.trim()) ? result.stdout.trim() : null;
}

async function ancestor(repo, older, newer) {
  if (older === newer) return true;
  const result = await git(repo.root, [...READ, "merge-base", "--is-ancestor", older, newer]);
  if (result.code !== 0 && result.code !== 1) throw new Error(gitError(result));
  return result.code === 0;
}

async function pull(repo, plan, config, current) {
  const before = await readChanges(repo);
  if (before.head !== repo.head || before.branch !== repo.branch) return stale();
  if (before.operation || before.conflictCount) return reply("operation", "Finish the current operation before pulling.", before);
  const track = upstream(config, repo.branch);
  if (!track) return reply("invalid", "This branch has no upstream to pull.", before);
  if (plan.strategy) {
    const reason = staleReason(repo, plan.review, before, []);
    if (reason) return reply("stale", reason, before);
    if (!sameTarget(track, plan.track) || !oid(plan.tip)) return stale();
  } else if (track.remote !== ".") {
    if (!current()) return cancelled();
    let fetched;
    try {
      // Let Git update the configured tracking ref, and integrate that exact
      // commit. The worktree queue stays held between fetch and integration.
      fetched = await git(repo.root, ["fetch", "--", track.remote, track.ref], { timeout: HOOK_TIMEOUT_MS });
    } catch {
      return unknown("pull", await freshChanges(repo));
    }
    if (fetched.code !== 0) return reply("git-error", gitError(fetched, "Fetch failed"), await freshChanges(repo));
    await settleUndoPushes(repo);
  }
  const tip = await trackedTip(repo, track);
  if (!tip) return reply("invalid", "The upstream commit could not be resolved.", await freshChanges(repo));
  if (plan.strategy && tip !== plan.tip) return stale();
  const [fastForward, upToDate] = await Promise.all([ancestor(repo, repo.head, tip), ancestor(repo, tip, repo.head)]);
  const rebase = plan.strategy === "rebase";
  const undoAction = rebase ? "rebase" : "merge";
  // Merge the reviewed commit, worded as a merge of the upstream ref. The
  // wording takes Git reads of its own, so it comes before the last check:
  // nothing is awaited between that check and the merge.
  const message = rebase || fastForward || upToDate || !plan.strategy ? null : await mergeMessage(repo.root,
    track.remote === "." ? track.ref : await upstreamRef(repo, track), repo.branch);
  const [fresh, latestConfig] = await Promise.all([readChanges(repo), remoteConfig(repo)]);
  const reason = staleReason(repo, before.review, fresh, []);
  if (reason || fresh.branch !== repo.branch || fresh.operation || fresh.conflictCount
      || !sameTarget(track, upstream(latestConfig, repo.branch))) return stale();
  if (!current()) return cancelled();
  if (upToDate) return reply("ok", "Already up to date.", fresh);
  if (!fastForward && !plan.strategy) {
    return reply("choose-pull", "", fresh, { track, tip, review: fresh.review });
  }
  const args = rebase
    ? ["rebase", "--no-autostash", "--no-autosquash", "--no-update-refs", "--no-fork-point", tip]
    : ["merge", "--no-edit", "--no-autostash", "--no-squash", fastForward ? "--ff-only" : "--no-ff",
      ...(message ? ["-m", message] : []), tip];
  let result;
  try {
    result = await git(repo.root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    const changes = await freshChanges(repo);
    if (changes?.branch === repo.branch && changes.head !== repo.head && !changes.operation && !changes.conflictCount
        && await ancestor(repo, tip, changes.head).catch(() => false)) {
      await recordHeadUndo(repo, undoAction, fresh, changes, true, rebase ? tip : null);
      return reply("ok", "Pull complete.", changes);
    }
    await recordHeadUndo(repo, undoAction, fresh, changes, false);
    return unknown("pull", changes);
  }
  const changes = await freshChanges(repo);
  await recordHeadUndo(repo, undoAction, fresh, changes, result.code === 0, rebase ? tip : null);
  if (result.code === 0) return reply("ok", "Pull complete.", changes);
  return reply(changes?.conflictCount ? "conflict" : "git-error", gitError(result, "Pull failed"), changes);
}

/** Writes against the worktree/branch/HEAD the caller reviewed. A choice
 * result carries the exact inputs for the subsequent, explicitly chosen write. */
export async function writeRemote(repo, action, plan = {}, isCurrent = () => true) {
  try {
    const current = () => isCurrent() !== false;
    if (!["fetch", "pull", "push", "publish", "push-upstream", "push-target", "review-force", "force-push"].includes(action)
        || (plan.strategy && !["merge", "rebase"].includes(plan.strategy))) {
      return reply("invalid", "Choose a Git remote action.");
    }
    const checked = await enqueueGit(gitQueueKey(repo), async () => {
      if (!current()) return cancelled();
      const live = await resolveRepo(repo.root);
      if (!live || !samePath(live.root, repo.root) || !samePath(live.gitDir, repo.gitDir)) return stale();
      if (action === "fetch") {
        if (!(await read(live, ["remote"])).trim()) return reply("invalid", "No Git remote is configured.");
        return { fetch: true };
      }
      if (!live.head || !live.branch || live.branch !== repo.branch || live.head !== repo.head) return stale();
      const config = await remoteConfig(live);
      if (action === "pull") {
        if (live.bare) return reply("invalid", "Pull needs a working tree.");
        return pull(live, plan, config, current);
      }
      const prepared = await pushPlan(live, action, plan, config);
      if (prepared.code) return prepared;
      const latest = await resolveRepo(repo.root);
      if (latest?.head !== repo.head || latest.branch !== repo.branch || !samePath(latest.gitDir, repo.gitDir)) return stale();
      if (prepared.publish) prepared.publishInfo = await readCommitPush(live, config);
      if (action !== "review-force") prepared.endPush = beginUndoPush(live, prepared.target, live.head);
      return prepared;
    });
    if (checked.code) return checked;
    if (!checked.fetch) {
      try {
        return await executePush(repo, action, plan, checked, current);
      } finally {
        checked.endPush?.();
      }
    }
    return await fetchRemote(repo, current);
  } catch (error) {
    return reply("git-error", String(error?.message ?? error));
  }
}
