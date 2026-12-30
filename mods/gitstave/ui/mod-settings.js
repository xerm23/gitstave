import { appHome, readTextFile } from "herdr";

export async function readModSettings() {
  try {
    const raw = await readTextFile(`${appHome()}/mods/gitstave/mod.json`);
    return raw ? JSON.parse(raw)?.settings ?? null : null;
  } catch {
    return null;
  }
}
