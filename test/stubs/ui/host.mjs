// A minimal GPUI-like context for the UI-layer tests, derived from the harness
// host used during verification. It enforces the two layout rules the release
// blocker broke: while `bench.layout` is set (a render/layout pass),
// `cx.notify()` and `cx.spawn()` throw exactly as the host refuses them, and
// every call is counted so a test can assert the row builder made neither.
import { el } from "./builder.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// UI/lanes.js paints graph paths through the host's `window` global.
if (!globalThis.window) globalThis.window = { paint_path: () => el("paint_path") };

// ui/cache.js mirrors snapshots into localStorage; a Map keeps each run clean.
const LS = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  writable: true,
  value: {
    getItem: (key) => (LS.has(key) ? LS.get(key) : null),
    setItem: (key, value) => { LS.set(key, String(value)); },
    removeItem: (key) => { LS.delete(key); },
    key: (index) => [...LS.keys()][index] ?? null,
    get length() { return LS.size; },
  },
});

export function clearStorage() { LS.clear(); }

export function makeBench(repo, extra = {}) {
  const bench = {
    repo, props: {}, settings: {}, shared: {},
    errors: [], notifies: 0, spawns: 0,
    layout: false, layoutNotifies: 0, layoutSpawns: 0,
    virtualLists: [], scrollCalls: [], watches: [], holds: { count: 0 },
    viewportHeight: 760, visible: true, virtualRange: null,
    cx: null, ...extra,
  };
  globalThis.__bench = bench;
  return bench;
}

export class Host {
  constructor(bench) {
    this.bench = bench;
    this.tasks = 0;
    this.timers = new Set();
    const host = this;
    this.cx = {
      spawn: (fn) => host.spawn(fn),
      notify: () => host.notify(),
      focus_handle: () => ({
        focus() { host.bench.focusCalls = (host.bench.focusCalls ?? 0) + 1; },
        is_focused: () => host.bench.keyboard ?? false,
      }),
      stop_propagation: () => {},
      write_to_clipboard: (text) => {
        (host.bench.clipboard ??= []).push(String(text));
      },
      timer: {
        after: (ms, fn) => host.after(ms, fn),
        every: (ms, fn) => host.every(ms, fn),
      },
      observe: () => ({ dispose() {} }),
      entity: () => ({}),
    };
    bench.cx = this.cx;
  }

  spawn(fn) {
    this.bench.spawns++;
    if (this.bench.layout) {
      this.bench.layoutSpawns++;
      throw new Error("cx.spawn() was called from inside layout");
    }
    this.tasks++;
    return Promise.resolve()
      .then(() => fn(this.cx))
      .catch((e) => { this.bench.errors.push({ where: "spawn", message: String(e?.stack ?? e?.message ?? e) }); })
      .finally(() => { this.tasks--; });
  }

  notify() {
    if (this.bench.layout) {
      this.bench.layoutNotifies++;
      throw new Error("cx.notify() was called from inside layout");
    }
    this.bench.notifies++;
  }

  after(ms, fn) {
    const timer = { due: Date.now() + ms, fn, every: false };
    this.timers.add(timer);
    timer.handle = setTimeout(() => {
      this.timers.delete(timer);
      try { fn(this.cx); } catch (e) { this.bench.errors.push({ where: "timer", message: String(e?.stack ?? e?.message ?? e) }); }
    }, ms);
    return timer;
  }

  every(ms, fn) {
    const host = this;
    const arm = () => {
      const timer = { due: Date.now() + ms, fn, every: true };
      host.timers.add(timer);
      timer.handle = setTimeout(() => {
        host.timers.delete(timer);
        try { fn(host.cx); } catch (e) { host.bench.errors.push({ where: "every", message: String(e?.stack ?? e?.message ?? e) }); }
        if (!host.stopped) arm();
      }, ms);
    };
    arm();
  }

  /** Resolves once no tracked task is running and no debounce timer is due. */
  async settle({ quietMs = 120, timeout = 8000 } = {}) {
    const start = Date.now();
    let quietSince = null;
    while (Date.now() - start < timeout) {
      await sleep(10);
      const active = Math.max(0, this.tasks - (this.bench.holds?.count ?? 0));
      const dueSoon = [...this.timers].some((t) => !t.every && t.due - Date.now() < quietMs + 20);
      if (active === 0 && !dueSoon) {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= quietMs) return true;
      } else quietSince = null;
    }
    return false;
  }

  shutdown() {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer.handle);
    this.timers.clear();
  }
}
