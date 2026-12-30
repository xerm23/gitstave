// Herdr refuses shared arrays over 10,000 items. A long path list keeps its
// count and first paths, and the others in one string, so no check loses one.
const CAP = 1000, SHOWN = 20;

export function packPaths(paths) {
  return paths.length <= CAP ? paths
    : { count: paths.length, first: paths.slice(0, CAP), rest: paths.slice(CAP).join("\0") };
}

export const unpackPaths = (packed) => Array.isArray(packed) ? packed
  : packed ? [...packed.first, ...packed.rest.split("\0")] : [];

export const countPaths = (packed) => packed?.count ?? packed?.length ?? 0;

export function listPaths(packed) {
  const shown = (packed?.first ?? packed ?? []).slice(0, SHOWN);
  const more = countPaths(packed) - shown.length;
  return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
}
