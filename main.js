import { View } from "gpui-kit";
import Gitstave from "./ui/app.js";

// The mod's view. The controller and UI live under ui/; this file keeps the
// runtime's default export and forwards the optional lifecycle hooks.
export default class Mod extends View {
  init(props, cx) {
    this.client = new Gitstave();
    this.client.init(props, cx);
  }

  render(cx) {
    return this.client.render(cx);
  }

  async close(cx) {
    await this.client?.close(cx);
  }
}
