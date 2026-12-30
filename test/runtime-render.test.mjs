import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { cases } from "./runtime/cases.js";
import { div } from "./stubs/ui/builder.mjs";

const root = fileURLToPath(new URL("../mods/gitstave/", import.meta.url));
const fixtures = fileURLToPath(new URL("./runtime/", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

test("the UI builder rejects invalid children and unknown methods", () => {
  for (const value of [null, undefined]) {
    assert.throws(() => div().child(value), /child/);
    assert.throws(() => div().children([value]), /child/);
  }
  assert.doesNotThrow(() => div().p_4().children([false, 42, "", div()]));
  assert.throws(() => div().not_a_gpui_method(), /not_a_gpui_method/);
});

test("every menu and dialog drawn by Gitstave.render has a runtime case", () => {
  const render = read("ui/app.js").split("\n  render(cx) {")[1]?.split("\n  }")[0];
  assert.ok(render, "Could not find Gitstave.render");
  const chrome = ".child(this.header(t, cx))";
  assert.ok(render.includes(chrome), "Could not find the header above the overlays");
  const overlays = [...render.split(chrome)[1].matchAll(/\.child\((?:this\.)?(\w+)\(/g)]
    .map((match) => match[1]).filter((name) => name !== "body" && name !== "footer");
  // The overlay copies of the mod: the row menu and the merge tool.
  const popups = [...render.matchAll(/if \((?:this\.)?(?:menu|merge)Mode\) return (\w+)\(/g)].map((match) => match[1]);
  assert.equal(popups.length, 2, "Could not find the overlay-mode renderers");
  overlays.push(...popups);
  const covered = Object.values(cases).flatMap(({ check }) => check ?? []);
  assert.deepEqual([...new Set(overlays)].sort(), [...new Set(covered)].sort());
});

test("render Gitstave in Herdr", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gitstave-runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const installed = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "herdr-app", "herdr-app.exe");
  const exe = process.platform === "win32" && installed && existsSync(installed) ? installed : "herdr-app";
  const options = { env: { ...process.env, HERDR_APP_HOME: join(dir, "home") }, encoding: "utf8",
    timeout: 15_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 };
  const probe = spawnSync(exe, ["--version"], options);
  if (probe.error?.code === "ENOENT") {
    t.skip("herdr-app is unavailable in the local install and on PATH");
    return;
  }
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);

  const mod = join(dir, "mod");
  mkdirSync(join(mod, "ui"), { recursive: true });
  const sources = (folder) => readdirSync(folder).filter((name) => name.endsWith(".js"));
  for (const file of [...sources(root).filter((file) => file !== "main.js"), ...sources(join(root, "ui")).map((file) => "ui/" + file)]) {
    const relative = file.startsWith("ui/") ? ".." : ".";
    writeFileSync(join(mod, file), read(file).replace(/from "gpui-base"/g, `from "${relative}/virtual-list.js"`));
  }
  for (const file of ["mod.json", "gpui-shell.json", "icons"]) cpSync(join(root, file), join(mod, file), { recursive: true });
  for (const file of sources(fixtures)) cpSync(join(fixtures, file), join(mod, file));

  for (const [name, { narrow = false, expect }] of Object.entries(cases)) {
    for (const palette of ["dark", "light"]) {
      await t.test(`${name} (${narrow ? "narrow" : "wide"}, ${palette})`, () => {
        writeFileSync(join(mod, "case.js"), `export const name = ${JSON.stringify(name)}, narrow = ${narrow}, palette = "${palette}";\n`);
        const result = spawnSync(exe, ["check", mod, "--print-spec"], options);
        const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
        assert.ifError(result.error);
        assert.equal(result.status, 0, output);
        assert.doesNotMatch(output, /\binterrupted\b/i);
        assert.ok(output.includes("runtime-render"), output);
        // A marker is a substring, or a pattern when its place in the tree matters.
        for (const marker of expect) {
          const found = marker instanceof RegExp ? marker.test(output) : output.includes(marker);
          assert.ok(found, `Missing ${marker instanceof RegExp ? marker : `"${marker}"`} in the rendered tree:\n${output}`);
        }
      });
    }
  }
});
