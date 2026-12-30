import { theme as appTheme } from "herdr";
import { readModSettings } from "./mod-settings.js";

// Gitstave's two built-in palettes: Pastel Graphite (dark, from Lazygit) and
// Pastel Paper, its light counterpart. Every key of one exists in the other,
// so overrides land the same way whichever is active.

const PASTEL_GRAPHITE = {
  background: "#131619",
  surface: "#131619",
  raised: "#202225",
  popover: "#202225",
  hover: "#24282c",
  selected: "#2a2e33",
  border: "#3a3e44",
  input: "#202225",
  foreground: "#e6e7e9",
  muted: "#8b8f95",
  dim: "#8b8f95",
  accent: "#8ab4f8",
  solid: "#8ab4f8",
  solid_foreground: "#131619",
  danger: "#e07a88",
  danger_foreground: "#131619",
  blocked: "#e5c07b",
  unstaged: "#f2a7b0",
  ansi1: "#f2a7b0",
  ansi2: "#a8d5a2",
  ansi3: "#e5c07b",
  ansi4: "#8ab4f8",
  ansi5: "#c8a8e9",
  ansi6: "#8acbd0",
  ansi9: "#ff7a90",
  ansi10: "#7ee08a",
  ansi11: "#f4d99d",
  ansi12: "#aacbff",
  ansi13: "#e0befa",
  ansi14: "#a9e0e4",
  diffAdded: "#36453a",
  diffRemoved: "#46383c",
  diffAddedNumber: "#7ee08a",
  diffRemovedNumber: "#ff7a90",
  diffContextNumber: "#5c6066",
};

const PASTEL_PAPER = {
  background: "#f6f6f4",
  surface: "#f6f6f4",
  raised: "#ececea",
  popover: "#ececea",
  hover: "#e5e5e1",
  selected: "#dcdcd7",
  border: "#d1d1cb",
  input: "#ececea",
  foreground: "#2f3237",
  muted: "#6e7278",
  dim: "#6e7278",
  accent: "#3d6fd8",
  solid: "#3d6fd8",
  solid_foreground: "#ffffff",
  danger: "#c25468",
  danger_foreground: "#ffffff",
  blocked: "#a07d24",
  unstaged: "#c25468",
  ansi1: "#c25468",
  ansi2: "#4d9153",
  ansi3: "#a07d24",
  ansi4: "#3d6fd8",
  ansi5: "#8d67c9",
  ansi6: "#2f8f9c",
  ansi9: "#d8395a",
  ansi10: "#2f9a44",
  ansi11: "#9c7c1c",
  ansi12: "#5f8fdd",
  ansi13: "#8d5fc9",
  ansi14: "#22788a",
  diffAdded: "#e1efe2",
  diffRemoved: "#f5e3e7",
  diffAddedNumber: "#2f9a44",
  diffRemovedNumber: "#d8395a",
  diffContextNumber: "#a2a6ab",
};

const PRESETS = { dark: PASTEL_GRAPHITE, light: PASTEL_PAPER };

// The manifest settings from the last loadTheme(), and the palette they
// resolved to. Kept so the controller's timer can follow a Herdr theme flip
// without re-reading mod.json; a pinned palette never flips.
let loaded = false;
let settings = null;
let preset = "dark";

const pinnedName = (value) => {
  const name = value?.theme?.name;
  return name === "light" || name === "dark" ? name : null;
};// Whether the Herdr theme the window is drawn with is light. Light and dark
// themes name the same colors, so the terminals' background is the tell:
// weigh its pixels and compare against mid-gray. Anything unreadable counts
// as dark, which is also the palette Gitstave has always defaulted to.
export function appAppearance() {
  try {
    const hex = /^#([0-9a-f]{6})$/i.exec(String(appTheme()?.background ?? ""));
    if (!hex) return "dark";
    const value = Number.parseInt(hex[1], 16);
    const luminance = 0.2126 * (value >> 16 & 0xff) + 0.7152 * (value >> 8 & 0xff) + 0.0722 * (value & 0xff);
    return luminance > 128 ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function resolveTheme(overrides, preset = "dark") {
  const colors = { ...(PRESETS[preset] ?? PASTEL_GRAPHITE) };
  for (const key of Object.keys(colors)) {
    const value = overrides?.[key];
    if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) colors[key] = value;
  }
  return colors;
}

export async function loadTheme() {
  settings = await readModSettings();
  loaded = true;
  // `settings.theme.name` pins a palette; anything else (absent, invalid)
  // follows the Herdr theme the window is currently drawn with.
  preset = pinnedName(settings) ?? appAppearance();
  return resolveTheme(settings?.theme, preset);
}

// For the controller's timer: when the Herdr theme's lightness no longer
// matches the palette in use, re-resolve from the manifest settings already
// in hand. Returns the fresh colors on a flip and null otherwise, so the
// caller only notifies on a real change.
export function refreshTheme() {
  if (!loaded) return null;
  const next = pinnedName(settings) ?? appAppearance();
  if (next === preset) return null;
  preset = next;
  return resolveTheme(settings?.theme, preset);
}
