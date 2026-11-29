// Element-tree stand-in for GPUI's builder API, used by the UI-layer tests.
// It records children and accepts every fluent method, so the real views run
// under Node. `v_virtual_list` really calls the row builder, with the visible
// range the test asks for, which is what lets a test exercise the row builder
// from a layout-like call.
export class El {
  constructor(tag = "div") {
    this.tag = tag;
    this._children = [];
    this.attrs = {};
    this.calls = [];
    this._proxy = null;
    return new Proxy(this, {
      get: (t, p, r) => {
        if (p in t) return Reflect.get(t, p, r);
        return (...args) => { t.calls.push(String(p)); return args.length ? t.self() : t.self(); };
      },
    });
  }
  self() { return this._proxy ?? this; }
  set(k, v) { this.attrs[k] = v; return this.self(); }
  child(c) { if (c !== undefined && c !== null) this._children.push(c); return this.self(); }
  text_color(color) { return this.set("color", color); }
  bg(color) { return this.set("background", color); }
  border_color(color) { return this.set("borderColor", color); }
  children(list) { for (const c of list ?? []) this.child(c); return this.self(); }
  when(cond, fn) { if (cond) fn(this.self()); return this.self(); }
  hover(_fn) { return this.self(); }
  on_click(fn) { this.attrs.on_click = fn; return this.self(); }
  on_double_click(_fn) { return this.self(); }
  on_mouse_down(_btn, _fn) { return this.self(); }
  on_mouse_up(_btn, _fn) { return this.self(); }
  on_mouse_move(_fn) { return this.self(); }
  on_hover(_fn) { return this.self(); }
  on_key_down(_fn) { return this.self(); }
  on_size_change(_fn) { return this.self(); }
  on_item_click(fn) { this.attrs.on_item_click = fn; return this.self(); }
  on_item_secondary_click(_fn) { return this.self(); }
  track_focus(_h) { return this.self(); }
  track_scroll(_h) { return this.self(); }
  viewport_from_layout() { return this.self(); }
}

function make(tag) {
  const e = new El(tag);
  e._proxy = e;
  return e;
}

export const el = make;
export const div = (opts) => make(typeof opts === "string" ? opts : "div");
export const h_flex = () => make("h_flex").set("dir", "row");
export const v_flex = () => make("v_flex").set("dir", "col");
export const svg = (path) => make("svg").set("path", path);
export const img = (src) => make("img").set("src", src);

class PathBuilderImpl {
  constructor(mode, width) { this.mode = mode; this.width = width; this.ops = []; this.dash = null; }
  move_to(x, y) { this.ops.push(["m", x, y]); return this; }
  line_to(x, y) { this.ops.push(["l", x, y]); return this; }
  cubic_bezier_to(x, y, a, b, c, d) { this.ops.push(["c", x, y, a, b, c, d]); return this; }
  dash_array(a) { this.dash = a; return this; }
  build() { return this; }
}
export const PathBuilder = {
  stroke: (w) => new PathBuilderImpl("stroke", w),
  fill: () => new PathBuilderImpl("fill", 0),
};

// `bench.virtualRange` lets a test say where the list is scrolled: the row
// builder is then called for that interval, exactly as the host would.
function virtualList(id, count, rowH, keyFn, renderFn) {
  const bench = globalThis.__bench;
  const height = bench?.viewportHeight ?? 760;
  const asked = bench?.virtualRange;
  const start = Math.max(0, Math.min(count, asked?.start ?? 0));
  const end = Math.max(start, Math.min(count, asked?.end ?? Math.min(count, Math.ceil(height / Math.max(1, rowH)) + 4)));
  const range = { start, end };
  const root = make("virtual_list").set("id", id).set("count", count).set("range", range);
  const rows = renderFn(range, bench?.cx);
  root._children = rows ?? [];
  root.set("keys", Array.from({ length: end - start }, (_x, k) => keyFn(start + k)));
  bench?.virtualLists?.push({ id, count, rowH, range, built: root._children.length });
  return root;
}

export const v_virtual_list = (id, count, rowH, keyFn, renderFn) =>
  virtualList(id, count, rowH, keyFn, renderFn);

export const Scrollbar = {
  new: (id) => make("scrollbar").set("id", id),
  vertical: (id) => make("scrollbar").set("id", id),
  horizontal: (id) => make("scrollbar").set("id", id),
};

export const TextView = {
  markdown: (id, text) => make("markdown").set("id", id).set("text", text),
  plain: (id, text) => make("text").set("id", id).set("text", text),
};

export const canvas = () => make("canvas");
export const image = (src) => make("img").set("src", src);

export class View {
  constructor() {}
  init() {}
  render() { return div(); }
  close() {}
}

export class InputState {
  constructor() { this._value = ""; this._events = {}; }
  static new(opts) { return new this(opts); }
  on(name, fn) { (this._events[name] ??= []).push(fn); return this; }
  value() { return this._value; }
  focus() {}
  blur() {}
  release() {}
  set(v) { this._value = String(v ?? ""); }
  set_value(v) { this._value = String(v ?? ""); }
  text() { return this._value; }
}

export class TextareaState extends InputState {}

export class Input extends El {
  constructor(state) { super("input"); this.state = state ?? null; }
  static new(state) { return new Input(state); }
}
export class Textarea extends Input {
  constructor(state) { super("textarea"); this.state = state ?? null; }
  static new(state) { return new Textarea(state); }
}

export class VirtualListScrollHandle {
  constructor() { this.calls = []; }
  static new() { return new VirtualListScrollHandle(); }
  scroll_to_item(index, align) {
    const call = { index, align: align ?? null, at: Date.now() };
    this.calls.push(call);
    globalThis.__bench?.scrollCalls?.push(call);
    return call;
  }
  release() {}
}

export const Element = El;
export const Text = (s) => make("text").set("text", s);

export default {
  div, h_flex, v_flex, svg, img, PathBuilder, Scrollbar, v_virtual_list, TextView, View,
  InputState, TextareaState, VirtualListScrollHandle, Input, Textarea, canvas, image,
};
