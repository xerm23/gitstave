// Resolves the UI modules' imports for the controller tests: the GPUI builder
// API and Herdr's runtime map to the local stand-ins, and the two Git backends
// the controller imports map to controllable fakes when imported from ui/app.js
// (the image copies too).
// Everything else (the views, chrome, lanes, icons, watch manager) is the real
// mod code.
import { registerHooks } from "node:module";

const url = (name) => new URL(`./ui/${name}`, import.meta.url).href;
const FAKE_HISTORY = url("fake-history.mjs");
const FAKE_CHANGES = url("fake-changes.mjs");
const FAKE_SEARCH = url("fake-search.mjs");
const FAKE_IMAGES = url("fake-images.mjs");

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "herdr") return { url: url("herdr.mjs"), shortCircuit: true };
    if (specifier === "gpui-kit" || specifier === "gpui-base") return { url: url("builder.mjs"), shortCircuit: true };
    const fromApp = String(context.parentURL ?? "").replace(/\\/g, "/").endsWith("/ui/app.js");
    if (fromApp && specifier === "../history.js") return { url: FAKE_HISTORY, shortCircuit: true };
    if (fromApp && specifier === "../changes.js") return { url: FAKE_CHANGES, shortCircuit: true };
    if (fromApp && specifier === "../search.js") return { url: FAKE_SEARCH, shortCircuit: true };
    if (fromApp && specifier === "../images.js") return { url: FAKE_IMAGES, shortCircuit: true };
    return next(specifier, context);
  },
});
