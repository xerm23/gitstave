import { div } from "gpui-kit";
import { v_virtual_list as nativeList } from "gpui-base";
export * from "gpui-base";

const pending = [];
const WINDOW = 40;

export function v_virtual_list(id, count, size, key, build) {
  if (count) pending.push({ id, count, key, build });
  return nativeList(id, count, size, key, build);
}

// The installed check materializes eager elements without running layout.
// Eagerly build the fixture rows with the native builders, enforce the
// documented layout-phase handler rule, and hand the rows to native check.
export function materializeRows(root, cx) {
  const proto = Object.getPrototypeOf(div());
  const handlers = Object.getOwnPropertyNames(proto).filter((name) => name.startsWith("on_"));
  const originals = handlers.map((name) => proto[name]);
  let current;
  for (const name of handlers) {
    proto[name] = () => { throw new Error(`${current}: ${name} is unavailable in virtual-list rows`); };
  }
  try {
    for (const { id, count, key, build } of pending) {
      current = id;
      // A long list builds only its two ends, as the host builds only a viewport.
      const ends = count > WINDOW * 2 ? [[0, WINDOW], [count - WINDOW, count]] : [[0, count]];
      const indexes = ends.flatMap(([start, end]) => Array.from({ length: end - start }, (_, i) => start + i));
      const keys = indexes.map((i) => key(i));
      if (keys.some((key) => typeof key !== "string") || new Set(keys).size !== keys.length) {
        throw new Error(`${id}: expected unique string keys`);
      }
      const rows = ends.flatMap(([start, end]) => build({ start, end }, cx));
      if (rows.length !== keys.length) throw new Error(`${id}: expected ${keys.length} rows, got ${rows.length}`);
      root.child(div().id(`runtime-rows-${id}`).children(rows));
    }
  } finally {
    handlers.forEach((name, i) => { proto[name] = originals[i]; });
    pending.length = 0;
  }
}
