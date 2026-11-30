// Like test/stubs/ui-hooks.mjs, but nothing in the Git layer is faked: the
// controller runs on the stub host with the real history.js and changes.js.
import { registerHooks } from "node:module";

const url = (name) => new URL(`../test/stubs/ui/${name}`, import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "herdr") return { url: url("herdr.mjs"), shortCircuit: true };
    if (specifier === "gpui-kit" || specifier === "gpui-base") return { url: url("builder.mjs"), shortCircuit: true };
    return next(specifier, context);
  },
});
