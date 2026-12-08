// Element-tree stand-in for GPUI's builder API, used by the UI-layer tests.
// It records children and known fluent methods, so the real views run
// under Node. `v_virtual_list` really calls the row builder, with the visible
// range the test asks for, which is what lets a test exercise the row builder
// from a layout-like call.
import { styles } from "./styles.mjs";

const scrollMethods = new Set([
  "overflow_scroll", "overflow_x_scroll", "overflow_y_scroll",
  "overflow_scrollbar", "overflow_x_scrollbar", "overflow_y_scrollbar",
]);

export class El {
  constructor(tag = "div") {
    this.tag = tag;
    this._children = [];
    this.attrs = {};
    this.calls = [];
    this._proxy = new Proxy(this, {
      get: (t, p, r) => {
        if (p in t) return Reflect.get(t, p, r);
        if (styles.has(p) || scrollMethods.has(p)) return () => { t.calls.push(p); return t.self(); };
        if (typeof p === "string") throw new TypeError(`Unknown GPUI builder method: ${p}`);
      },
    });
    return this._proxy;
  }
  self() { return this._proxy ?? this; }
  set(k, v) { this.attrs[k] = v; return this.self(); }
  disabled(value) { return this.set("disabled", value); }
  checked(value) { return this.set("checked", value); }
  axis(value) { return this.set("axis", value); }
  id(value) { return this.set("id", value); }
  top(value) { return this.set("top", value); }
  left(value) { return this.set("left", value); }
  w(value) { return this.set("w", value); }
  min_w(value) { return this.set("min_w", value); }
  h(value) { return this.set("h", value); }
  opacity(value) { return this.set("opacity", value); }
  max_h(value) { return this.set("max_h", value); }
  size(...args) { return this.set("size", args); }
  spin(ms) { this.calls.push("spin"); return this.set("spin", ms); }
  child(c) {
    if (!(c instanceof El) && !["string", "number", "boolean"].includes(typeof c)) {
      throw new TypeError("child(value) expects an element, a string, a number, or a boolean");
    }
    this._children.push(c);
    return this.self();
  }
  text_color(color) { return this.set("color", color); }
  bg(color) { return this.set("background", color); }
  border_color(color) { return this.set("borderColor", color); }
  children(list) { for (const c of list) this.child(c); return this.self(); }
  when(cond, fn) { if (cond) fn(this.self()); return this.self(); }
  hover(fn) { fn(new El(this.tag)); return this.self(); }
  on_click(fn) { this.attrs.on_click = fn; return this.self(); }
  on_change(fn) { return this.set("on_change", fn); }
  on_double_click(_fn) { return this.self(); }
  on_mouse_down(btn, fn) { return this.set(`on_mouse_down:${btn}`, fn); }
  on_mouse_up(_btn, _fn) { return this.self(); }
  on_mouse_down_out(fn) { return this.set("on_mouse_down_out", fn); }
  on_window_mouse_up(btn, fn) { return this.set("on_window_mouse_up:" + btn, fn); }
  on_mouse_move(fn) { return this.set("on_mouse_move", fn); }
  on_window_mouse_move(fn) { return this.set("on_window_mouse_move", fn); }
  on_scroll_wheel(fn) { return this.set("on_scroll_wheel", fn); }
  on_hover(fn) { return this.set("on_hover", fn); }
  on_key_down(_fn) { return this.self(); }
  on_modifiers_changed(fn) { return this.set("on_modifiers_changed", fn); }
  on_resize(fn) { return this.set("on_resize", fn); }
  on_size_change(fn) { return this.set("on_size_change", fn); }
  on_item_click(fn) { this.attrs.on_item_click = fn; return this.self(); }
  on_item_secondary_click(fn) { this.attrs.on_item_secondary_click = fn; return this.self(); }
  track_focus(_h) { return this.self(); }
  track_scroll(_h) { return this.self(); }
  viewport_from_layout() { return this.self(); }
  anchor(value) { return this.set("anchor", value); }
  // A slot of a Popup or Popover. The host paints it in a layer of its own;
  // here it is recorded and kept as a child, so a test finds what it holds.
  content(element) { this.attrs.content = element; return this.child(element); }
  // A Popover's trigger slot, its controlled open state and the change it reports.
  trigger(element) { this.attrs.trigger = element; return this.child(element); }
  open(value) { return this.set("open", value); }
  on_open_change(fn) { return this.set("on_open_change", fn); }
}

const make = (tag) => new El(tag);

export const el = make;
export const div = (opts) => make(typeof opts === "string" ? opts : "div");
export const h_flex = () => make("h_flex").set("dir", "row");
export const v_flex = () => make("v_flex").set("dir", "col");
export const h_resizable = (id) => make("h_resizable").set("id", id);
export const resizable_panel = () => make("resizable_panel");
export const svg = (path) => make("svg").set("path", path);
export const img = (src) => make("img").set("src", src);

class PathBuilderImpl {
  constructor(mode, width) { this.mode = mode; this.width = width; this.ops = []; this.dash = null; }
  move_to(x, y) { this.ops.push(["m", x, y]); return this; }
  line_to(x, y) { this.ops.push(["l", x, y]); return this; }
  cubic_bezier_to(x, y, a, b, c, d) { this.ops.push(["c", x, y, a, b, c, d]); return this; }
  add_polygon(points, closed) { this.ops.push(["p", points, closed]); return this; }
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
  const size = Array.isArray(rowH) ? rowH.reduce((a, b) => Math.min(a, b), Infinity) : rowH;
  const asked = bench?.virtualRange;
  const start = Math.max(0, Math.min(count, asked?.start ?? 0));
  const end = Math.max(start, Math.min(count, asked?.end ?? Math.min(count, Math.ceil(height / Math.max(1, size)) + 4)));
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

// Dispatch through the owning list when a test selects a rendered row.
export function clickListItem(list, target, cx) {
  const contains = (el) => el === target || el?._children?.some(contains);
  const index = list._children.findIndex(contains);
  if (index < 0) throw new Error("The row is outside the list");
  list.attrs.on_item_click(list.attrs.keys[index], cx);
}

// The list under `root` whose built rows hold the element with this id.
export function clickListRow(root, id, cx) {
  const has = (el) => el?.attrs?.id === id || el?._children?.some(has);
  const list = (el) => {
    if (el?.attrs?.on_item_click && el._children.some(has)) return el;
    for (const child of el?._children ?? []) {
      const found = list(child);
      if (found) return found;
    }
    return null;
  };
  const owner = list(root);
  if (!owner) throw new Error(`No list draws ${id}`);
  clickListItem(owner, owner._children.find(has), cx);
}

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

// The host's controlled Checkbox: activation state only, no styling. The
// view under test chains checked/disabled/on_change/child onto it the way
// the real element takes them.
export const Checkbox = {
  new: (id) => make("checkbox").id(id),
};

// The host's unstyled Radio and RadioGroup: the view draws the dot and lays
// the group out; `axis` is only announced.
export const Radio = {
  new: (id) => make("radio").id(id),
};
export const RadioGroup = {
  new: (id) => make("radio_group").id(id),
};

// The host's bare anchored surface: the trigger is drawn in place, and the
// content slot floats beside it while it is filled.
// The host's controlled anchored surface: trigger and content are slots.
export const Popover = {
  new: (id) => make("popover").id(id),
};
export const Popup = {
  new: (id, trigger) => make("popup").id(id).set("trigger", trigger).child(trigger),
};

export class VirtualListScrollHandle {
  constructor() { this.calls = []; this.pos = { x: 0, y: 0 }; this.contentH = 0; this.viewH = 0; }
  static new() { return new VirtualListScrollHandle(); }
  scroll_to_item(index, align) {
    const call = { index, align: align ?? null, at: Date.now() };
    this.calls.push(call);
    globalThis.__bench?.scrollCalls?.push(call);
    return call;
  }
  offset() { return this.pos; }
  content_size() { return { width: 0, height: this.contentH }; }
  viewport_size() { return { width: 0, height: this.viewH }; }
  release() {}
}

export const ScrollHandle = VirtualListScrollHandle;

export const Element = El;
export const Text = (s) => make("text").set("text", s);

export default {
  div, h_flex, v_flex, svg, img, PathBuilder, Scrollbar, v_virtual_list, TextView, View,
  InputState, TextareaState, VirtualListScrollHandle, Input, Textarea, Checkbox, Radio, RadioGroup, Popover, Popup, canvas, image,
};
