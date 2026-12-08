// History search for the Gitstave: a paged commit search over message,
// author, sha, path and content. No Herdr UI imports, so node fixtures drive
// it through git.js exactly like history.js.
//
// ---- Contract -------------------------------------------------------------
//
//   searchCommits(repo, query, options?) -> Promise<page>
//     query = {
//       mode: "message" | "author" | "sha" | "path" | "content",
//       text: string,                   // what to look for; the path itself
//                                       // in "path" mode
//       pick: "s" | "g",                // content only: -S (a literal string
//                                       //   whose occurrence count changed)
//                                       //   or -G (a regex the added or
//                                       //   removed lines match)
//       refs: string[],                 // branch names to search; empty means
//                                       //   HEAD, whatever it points at
//     }
//     options.pageSize (default 100, max 1000), options.offset (default 0).
//
//     page = { commits, hasMore, nextOffset, resolved }
//     commits share history.js's commit shape: { hash, short, parents, author,
//     email, time, subject, refs, head }. `refs` come from each commit's own
//     %D decorations, so a result carries the branches and tags pointing at
//     it without another read. `resolved` is true only in "sha" mode when the
//     text named one commit outright (a full id, or an unambiguous
//     abbreviation): the page is that commit alone and hasMore is false.
//
//     The search text is joined to its option (--grep=<text>, --author=<text>,
//     -S<text>, -G<text>) so it can never be read as an option of its own; a
//     path is a literal pathspec after `--`. Every read passes the READ flags.
//     The host's default 30 s timeout applies. A SHA scan shares that budget
//     across its commands. The caller reports the timeout.
//
//     Errors are thrown Error objects carrying Git's own message. An
//     unrecognized mode, an empty text, an invalid branch name and a non-hex
//     sha are refused before any process runs.
// ---------------------------------------------------------------------------

import { READ, git, gitError } from "./git.js";
import { parseRefs, sortRefs, refName } from "./history.js";

const PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;
// The "sha" scan reads candidates in chunks of this many; each round is one
// process, and the scan stops as soon as a page is filled.
const CHUNK = 500;
// %H %h %P %an %ae %at %D %s - eight NUL-separated fields per commit.
const FORMAT = "%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%D%x00%s";
// Commands given full object ids carry this, the way history.js does.
const FULL_IDS = ["-c", "core.warnAmbiguousRefs=false"];
const MODES = new Set(["message", "author", "sha", "path", "content"]);

const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);

function parseResults(text) {
  if (!text) return [];
  const fields = text.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 8 !== 0) throw new Error("Invalid search framing");
  const commits = [];
  for (let i = 0; i < fields.length; i += 8) {
    const [hash, short, parents, author, email, time, decorations, subject] = fields.slice(i, i + 8);
    if (!objectId(hash)) throw new Error("Invalid commit identity");
    if (!/^\d+$/.test(time)) throw new Error("Invalid commit time");
    const refs = sortRefs(parseRefs(decorations));
    commits.push({
      hash, short, parents: parents ? parents.split(" ").filter(Boolean) : [],
      author, email, time: Number(time), subject,
      refs, head: refs.some((ref) => ref.head),
    });
  }
  return commits;
}

// The starting points the log walks: the picked branches by full name, or
// plain HEAD when nothing was picked. Names come from the snapshot's refs,
// and are checked the way history.js checks them, so a name can never widen
// into an option.
function scopeArgs(names) {
  const list = [...new Set((Array.isArray(names) ? names : []).map(String))];
  for (const name of list) {
    if (!refName(name)) throw new Error(`"${name}" is not a valid branch name.`);
  }
  return list.length ? list.map((name) => `refs/heads/${name}`) : ["HEAD"];
}

function pageOf(commits, offset, pageSize) {
  const hasMore = commits.length > pageSize;
  const kept = hasMore ? commits.slice(0, pageSize) : commits;
  return { commits: kept, hasMore, nextOffset: offset + kept.length, resolved: false };
}

/** One page of commits matching `query`. See the contract at the top. */
export async function searchCommits(repo, query, options = {}) {
  const root = repo?.root;
  if (!root) throw new Error("searchCommits needs a resolved repository");
  const mode = query?.mode;
  if (!MODES.has(mode)) throw new Error("Unknown search mode.");
  const text = String(query?.text ?? "");
  if (!(mode === "content" || mode === "path" ? text : text.trim())) throw new Error("Enter something to search for.");
  if (text.includes("\0")) throw new Error("The search text cannot contain NUL.");
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(options?.pageSize) || PAGE_SIZE)));
  const offset = Number.isInteger(options?.offset) && options.offset >= 0 ? options.offset : 0;
  const revArgs = scopeArgs(query?.refs);

  if (mode === "sha") return searchBySha(root, text.trim(), revArgs, offset, pageSize);

  // Git does the filtering for these modes; paging is --skip plus one extra
  // commit to tell hasMore. --decorate=full spells refs the way parseRefs
  // reads them, so a result carries the branches and tags pointing at it.
  const filter = [];
  if (mode === "message") filter.push("--fixed-strings", "-i", `--grep=${text}`);
  else if (mode === "author") filter.push("--fixed-strings", "-i", `--author=${text}`);
  else if (mode === "content") filter.push(query?.pick === "g" ? `-G${text}` : `-S${text}`);
  const args = [...READ, ...FULL_IDS, "--literal-pathspecs", "log", "--date-order", "--decorate=full", "-z", `--format=${FORMAT}`,
    `--skip=${offset}`, `-n${pageSize + 1}`,
    ...(mode === "path" ? ["--full-history"] : []),
    ...filter, ...revArgs, "--",
    ...(mode === "path" ? [text] : [])];
  const result = await git(root, args);
  if (result.code !== 0) throw new Error(gitError(result, "git log failed"));
  return pageOf(parseResults(result.stdout), offset, pageSize);
}

// "sha": a full id or an unambiguous abbreviation names one commit outright;
// anything else scans the scoped log for the commits whose id starts with the
// text. The scan walks candidates in chunks and keeps only the matches, so a
// page holds `pageSize` matches whatever the chunking cost.
async function searchBySha(root, text, revArgs, offset, pageSize) {
  // Three characters is git's shortest useful id prefix: a longer one may
  // resolve outright (a full id, or an unambiguous abbreviation), and
  // anything else - too short, ambiguous, or partial - scans the scoped log.
  if (!/^[0-9a-f]{3,64}$/i.test(text)) {
    throw new Error("Search a commit id: at least three hexadecimal characters.");
  }
  const deadline = Date.now() + 30_000;
  const read = (args) => {
    const timeout = Math.min(30_000, deadline - Date.now());
    if (timeout <= 0) throw new Error("SHA search timed out.");
    return git(root, [...READ, ...FULL_IDS, ...args], { timeout });
  };
  const resolved = await read(["rev-parse", "--verify", "--quiet", `${text}^{commit}`]);
  const sha = resolved.stdout.trim();
  if (resolved.code === 0 && objectId(sha) && sha.startsWith(text.toLowerCase())) {
    if (revArgs[0] !== "HEAD") {
      let reachable = false;
      for (const ref of revArgs) {
        const check = await read(["merge-base", "--is-ancestor", sha, ref]);
        if (check.code > 1) throw new Error(gitError(check, "Could not read the search branch"));
        if (check.code === 0) { reachable = true; break; }
      }
      if (!reachable) return pageOf([], offset, pageSize);
    }
    const one = await read(["log", "-z", "--decorate=full", "-1", `--format=${FORMAT}`, sha, "--"]);
    if (one.code !== 0) throw new Error(gitError(one, "git log failed"));
    const commits = parseResults(one.stdout);
    return { commits, hasMore: false, nextOffset: commits.length, resolved: true };
  }
  const lower = text.toLowerCase();
  let at = 0, skipped = 0;
  const found = [];
  for (;;) {
    // Once the page is overfilled the scan can stop: hasMore is already yes.
    if (found.length > pageSize) break;
    const args = ["log", "-z", "--date-order", "--decorate=full", `--format=${FORMAT}`,
      `--skip=${at}`, `-n${CHUNK}`, ...revArgs, "--"];
    const result = await read(args);
    if (result.code !== 0) throw new Error(gitError(result, "git log failed"));
    const chunk = parseResults(result.stdout);
    if (!chunk.length) break;
    at += chunk.length;
    for (const commit of chunk) {
      if (!commit.hash.toLowerCase().startsWith(lower)) continue;
      if (skipped < offset) { skipped++; continue; }
      found.push(commit);
      if (found.length > pageSize) break;
    }
    if (chunk.length < CHUNK) break;
  }
  return pageOf(found, offset, pageSize);
}
