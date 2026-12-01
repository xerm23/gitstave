import { focused, panes, props, spaces } from "herdr";

// Whether this copy's tab is the one on screen. An unknown tab counts as shown.
export function tabShowing() {
  const pane = props()?.pane;
  if (!pane) return true;
  const tab = panes().find((item) => item.pane === pane)?.tab;
  const active = spaces().find((space) => space.active)?.tabs?.find((item) => item.active)?.id;
  return !active || !tab || active === tab;
}

// Whether the keyboard is already in Gitstave. Work that finishes on its own
// only moves the focus then, so it never takes keys meant for another pane.
export function keyboardHere(app) {
  const pane = props()?.pane, focus = focused();
  if (pane && focus) return focus.pane === pane;
  return Boolean(app.inputFocused || app.handle.is_focused());
}
