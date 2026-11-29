// Resolves the mod's Herdr imports to a node implementation for fixtures.
import { registerHooks } from "node:module";

const HOST = new URL("./host.mjs", import.meta.url).href;

registerHooks({
  resolve(spec, context, next) {
    return spec === "herdr" ? { url: HOST, shortCircuit: true } : next(spec, context);
  },
});
