// Gives changes.js an app home for the files it hands Git (the rebase plan,
// hunk patches). Import it before any module that loads changes.js: the
// patch folder is fixed when changes.js is evaluated.
import { temp } from "./helpers.js";

globalThis.__gcAppHome ??= temp("gitstave-app-home-");
