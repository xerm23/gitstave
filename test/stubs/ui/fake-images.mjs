// A controllable stand-in for images.js. Each read is recorded in
// backend.imageCalls and answers after backend.imageDelay ms, or waits for
// backend.imageGate. backend.imageResult (a value, or a function of the
// sides) replaces the default answer: a copy per side named after its spec,
// 64 x 32 pixels. backend.imageFailures rejects that many reads.
import { sleep } from "./host.mjs";

const ctl = () => globalThis.__gcBackend;

export function fakeImageSide(spec, extra = {}) {
  const name = String(spec.worktree ?? `${spec.rev}-${spec.path}`).replace(/[^\w.-]/g, "_");
  return { asset: `mods/gitstave/.patches/images/${name}`, file: `C:/home/.patches/images/${name}`,
    size: 100, width: 64, height: 32, ...extra };
}

export async function readImages(repo, sides, options = {}) {
  const c = ctl();
  (c.imageCalls ??= []).push({ root: repo?.root, sides, ext: options?.ext });
  await sleep(c.imageDelay ?? 0);
  if (c.imageGate) await c.imageGate();
  if (c.imageFailures > 0) {
    c.imageFailures--;
    throw new Error("simulated image failure");
  }
  const result = typeof c.imageResult === "function" ? c.imageResult(sides, options) : c.imageResult;
  return result ?? {
    before: sides?.before ? fakeImageSide(sides.before) : null,
    after: sides?.after ? fakeImageSide(sides.after) : null,
  };
}
