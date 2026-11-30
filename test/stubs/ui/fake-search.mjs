// A controllable stand-in for search.js, so the UI-layer tests can decide
// when a search resolves, what it finds, and whether it fails. Shapes mirror
// the real module's contract (see the header of search.js).
import { sleep } from "./host.mjs";

const ctl = () => globalThis.__gcBackend;
const hash = (n) => n.toString(16).padStart(40, "0");

export async function searchCommits(repo, query, options = {}) {
  const c = ctl();
  (c.searchCalls ??= []).push({
    query: {
      mode: query?.mode, text: query?.text, pick: query?.pick,
      refs: [...(query?.refs ?? [])],
    },
    offset: Number.isInteger(options?.offset) ? options.offset : 0,
    pageSize: options?.pageSize ?? null,
    at: Date.now(),
  });
  await sleep(c.searchDelay ?? 0);
  if (c.searchGate) await c.searchGate();
  if (c.searchFailures > 0) {
    c.searchFailures--;
    throw new Error(c.searchError ?? "simulated search failure");
  }
  if (c.searchReject) throw new Error(c.searchReject);
  const total = c.searchTotal ?? 0;
  const pageSize = Math.floor(Number(options?.pageSize) || 50);
  const offset = Number.isInteger(options?.offset) ? options.offset : 0;
  const commits = [];
  for (let i = offset; i < Math.min(offset + pageSize, total); i++) {
    commits.push({
      hash: hash(i), short: hash(i).slice(0, 8), subject: `match ${i}`,
      author: "Fixture", email: "fixture@example.com", time: 1_700_000_000 + i,
      parents: i > 0 ? [hash(i - 1)] : [], refs: [], head: false,
    });
  }
  return {
    commits, hasMore: offset + pageSize < total,
    nextOffset: offset + commits.length, resolved: false,
  };
}
