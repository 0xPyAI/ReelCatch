import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {unzipSync, strFromU8} from "fflate";
import {buildBrowsers} from "../scripts/build-browsers.mjs";
import {extensionApi, openSidePanel} from "../extension/platform.js";

test("both installable archives include their manifest entry points and shared media files", async t => {
  const directory = await mkdtemp(join(tmpdir(), "reelcatch-build-"));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const {chromiumPath, firefoxPath} = await buildBrowsers(directory);
  const chromium = unzipSync(await readFile(chromiumPath));
  const firefox = unzipSync(await readFile(firefoxPath));
  const mv3 = JSON.parse(strFromU8(chromium["manifest.json"]));
  const mv2 = JSON.parse(strFromU8(firefox["manifest.json"]));
  const source = JSON.parse(await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(mv3, source);
  assert.equal(mv3.manifest_version, 3);
  assert.equal(mv2.manifest_version, 2);
  assert.equal(mv2.version, mv3.version);
  assert.equal(mv2.browser_specific_settings.gecko.id, "reelcatch@extension.local");
  assert.equal(mv2.background.persistent, true);
  assert.equal(mv2.incognito, "not_allowed");
  assert.deepEqual(mv3.host_permissions.filter(host => !mv2.permissions.includes(host)), []);
  assert.ok(!mv2.permissions.includes("offscreen") && !mv2.permissions.includes("sidePanel"));
  assert.deepEqual(mv2.commands._execute_browser_action, mv3.commands._execute_action);
  assert.equal(mv2.browser_action.default_popup, mv3.action.default_popup);
  assert.equal(mv2.sidebar_action.default_panel, mv3.side_panel.default_path);
  assert.ok(chromium[mv3.background.service_worker]);
  assert.ok(chromium["offscreen.html"] && chromium["offscreen.js"]);
  assert.match(strFromU8(firefox[mv2.background.page]), /<script type="module" src="background\.js">/);
  assert.equal(firefox["offscreen.html"], undefined);
  assert.equal(firefox["offscreen.js"], undefined);
  for (const name of Object.keys(chromium)) {
    if (!["manifest.json", "offscreen.html", "offscreen.js"].includes(name)) {
      assert.deepEqual(firefox[name], chromium[name], name);
    }
  }
  for (const name of [mv2.browser_action.default_popup, mv2.sidebar_action.default_panel.split("?")[0],
    mv2.options_ui.page, "media-engine.js", "recorder.html", "recorder.js", "verification.js", ...Object.values(mv2.icons), ...mv2.content_scripts.flatMap(entry => entry.js)]) {
    assert.ok(firefox[name]?.length, name);
  }
});

test("the panel uses the current browser's sidebar API from the click handler", async t => {
  const calls = [];
  globalThis.chrome = {sidePanel:{open(options) { calls.push(options); return Promise.resolve(); }}};
  t.after(() => { delete globalThis.chrome; delete globalThis.browser; });
  await openSidePanel(extensionApi(), 42);
  globalThis.browser = {sidebarAction:{open() { calls.push("firefox"); return Promise.resolve(); }}};
  await openSidePanel(extensionApi(), 42);
  assert.deepEqual(calls, [{windowId:42}, "firefox"]);
});
