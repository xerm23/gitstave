// The pictures the diff panes draw for image files: images.js copies the
// versions, image-info.js names them. One slot per pane (changes, history,
// fileHistory, stashes), keyed by the versions' request key: a pane draws a
// slot only while its diff carries the same key, so a read for other
// versions never shows. A first read, or a switch to other versions, draws a
// loading state; reading the same versions again (Changes after a watch
// event: the index and the disk change under one key) keeps the pictures
// drawn and redraws only when a copy changed. A failed re-read keeps them
// and adds its error. One read per slot is in flight, with one queued.
import { liveImageSides } from "../image-info.js";

const SIDE_FIELDS = ["asset", "size", "width", "height", "missing", "large", "failed"];

function sameSide(a, b) {
  if (!a || !b) return !a && !b;
  return SIDE_FIELDS.every((field) => a[field] === b[field]);
}

export class ImagePreviews {
  /** @param {Function} read readImages from images.js */
  constructor(read) {
    this.read = read;
    this.slots = new Map();
    // Each pane's picture area in logical pixels, from its size callback.
    this.boxes = new Map();
  }

  // The slot a pane draws for the diff's key, or null.
  get(slot, key) {
    const state = this.slots.get(slot);
    return state && state.key === key ? state : null;
  }

  // Asks for the pictures of `request` ({ key, repo, sides, ext, gen, root })
  // in `slot`. The same key already shown reads again only when a side is
  // live and `refresh` is set; `app.current(gen, root)` drops a late answer.
  want(slot, request, app, cx, { refresh = true } = {}) {
    let state = this.slots.get(slot);
    if (state && state.key === request.key) {
      const again = refresh && state.live;
      if (state.busy) { if (again) state.again = true; return; }
      if (state.loaded && !again) return;
    } else {
      state = { key: request.key, live: liveImageSides(request.sides), loading: true, loaded: false,
        before: null, after: null, error: null, busy: false, again: false };
      this.slots.set(slot, state);
    }
    this.run(slot, state, request, app, cx);
  }

  run(slot, state, request, app, cx) {
    state.busy = true;
    cx.spawn(async (cx) => {
      let next = null, error = null;
      try {
        next = await this.read(request.repo, request.sides, { ext: request.ext });
      } catch (e) {
        error = String(e?.message ?? e);
      }
      if (this.slots.get(slot) !== state || !app.current(request.gen, request.root)) return;
      state.busy = false;
      let changed = state.loading || error !== state.error;
      state.error = error;
      if (next && (!sameSide(state.before, next.before) || !sameSide(state.after, next.after))) {
        state.before = next.before;
        state.after = next.after;
        changed = true;
      }
      state.loading = false;
      state.loaded = true;
      if (changed) cx.notify();
      if (state.again) {
        state.again = false;
        this.run(slot, state, request, app, cx);
      }
    });
  }

  // Records a pane's picture area; a change redraws so the panels fit it.
  measure(slot, size, zoom, cx) {
    const width = size.width / (zoom || 1), height = size.height / (zoom || 1);
    const old = this.boxes.get(slot);
    if (old && Math.abs(old.width - width) < 0.5 && Math.abs(old.height - height) < 0.5) return;
    this.boxes.set(slot, { width, height });
    cx.notify();
  }
}
