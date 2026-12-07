import { View, div } from "gpui-kit";
import Gitstave from "./ui/app.js";
import { resolveTheme } from "./ui/theme.js";
import { cases, seed } from "./cases.js";
import { setShared } from "herdr";
import { InputState } from "gpui-base";
import { packPaths } from "./ui/shared-paths.js";
import { parseDiffRows } from "./ui/diff-rows.js";
import { materializeRows } from "./virtual-list.js";
import { MergeTool } from "./ui/merge-tool.js";
import { buildMergeModel } from "./merge-model.js";
import { name, narrow, palette } from "./case.js";

export default class RuntimeRender extends View {
  init(props, cx) {
    const app = this.app = new Gitstave();
    // Let Gitstave initialize its real controls and handles in check mode.
    // Its startup reads and timers stay suppressed, then only the render
    // guard is removed and the case supplies the state a read would deliver.
    app.init(props, cx);
    app.checkingMode = false;
    seed(app, narrow);
    app.colors = resolveTheme(undefined, palette);
    cases[name].setup(app, cx, { setShared, InputState, parseDiffRows, packPaths, MergeTool, buildMergeModel });
  }

  render(cx) {
    const root = div().id("runtime-render").child(this.app.render(cx));
    materializeRows(root, cx);
    return root;
  }
}
