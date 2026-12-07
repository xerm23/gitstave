// The right-click menu over the Changes rows: a `kind: "popup"` overlay at
// the pointer, the pattern Better Files' tree uses. The overlay is its own
// copy of this mod, so its props carry plain data only — which rows were
// acted on, and which commands are live — and every command is routed back
// through the owning Gitstave controller, which rechecks the worktree, the
// generation and the rows it captured when the menu opened.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { closeOverlay, props, run, setShared } from "herdr";
import { icon } from "./icons.js";

// Popup overlays have their own mod instance and host context. Deliver
// the action as plain data and let the owning pane schedule the work.
export function sendMenuCommand(menu, id) {
  setShared("gitstave.menu." + menu.owner, id);
  closeOverlay(props()?.overlay);
  run("gitstave.menu");
}

const GLYPHS = {
  open: "file",
  diff: "commit",
  reveal: "folder",
  history: "graph",
  stage: "plus",
  discard: "trash",
  ignore: "check",
  stash: "folder",
};

/** The menu a `mode: "menu"` copy of the mod draws. `menu` comes straight
 *  from the overlay props; the items were computed by the owning controller
 *  at open, from the rows it captured then. */
export function renderMenu(app, t) {
  const menu = app.menuProps ?? {};
  const items = Array.isArray(menu.items) ? menu.items : [];
  // As tall as its items, up to 420, then scrolling with a bar laid over
  // it: an `overflow_y_scrollbar` area would fill all 420 whatever it holds.
  const view = v_flex().id("gc-menu").w_full().max_h(418).overflow_y_scroll().p(4).gap(1)
    .text_color(t.foreground).text_size(11.5)
    .when(Boolean(menu.title), (e) => e.child(h_flex().h(22).px(7).items_center()
      .child(div().min_w(0).flex_1().truncate().text_size(10).text_color(t.dim).child(menu.title))));
  const enabled = items.filter(item => !item.disabled);
  view.track_focus(app.menuFocus).on_key_down((e, cx) => {
    const key = String(e.key ?? "").toLowerCase();
    if (key === "escape") sendMenuCommand(menu, "dismiss");
    else if (key === "enter" && enabled.length) sendMenuCommand(menu, enabled[app.menuIndex].id);
    else if (["up", "down", "arrowup", "arrowdown"].includes(key) && enabled.length) {
      app.menuIndex = (app.menuIndex + (key.endsWith("up") ? -1 : 1) + enabled.length) % enabled.length;
      app.menuKeyboard = true;
      cx.notify();
    } else return;
    cx.stop_propagation();
  });
  items.forEach((item, i) => {
    if (i && item.group !== items[i - 1].group) {
      view.child(div().h(1).my(2).flex_none().bg(t.border));
    }
    const disabled = Boolean(item.disabled);
    view.child(h_flex().id(`gcm-${item.id}`).flex_none().h(24).px(7).gap(7).items_center().rounded(5)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
      .when(app.menuKeyboard && enabled[app.menuIndex] === item, e => e.bg(t.hover))
      .when(disabled, (e) => e.opacity(0.45))
      .on_click((_e, cx) => {
        if (disabled) return;
        sendMenuCommand(menu, item.id);
      })
      .child(svg(icon(item.glyph ?? GLYPHS[item.id] ?? "file")).size(12).flex_none()
        .text_color(disabled ? t.dim : item.danger ? t.ansi1 : t.muted))
      .child(div().min_w(0).flex_1().truncate().text_color(disabled ? t.dim : t.foreground).child(item.label))
      .when(Boolean(item.hint), (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(item.hint))));
  });
  return v_flex().relative().w_full().flex_none().max_h(420).rounded(7).overflow_hidden()
    .border_1().border_color(t.border).bg(t.raised)
    // A press inside the menu must not read as the click-away that closes it.
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .child(view)
    .child(Scrollbar.vertical("gc-menu").absolute().inset_0());
}
