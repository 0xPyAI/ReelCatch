import {mkdir, readFile, readdir, rename, rm, writeFile} from "node:fs/promises";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import {strToU8, zipSync} from "fflate";

const project = dirname(dirname(fileURLToPath(import.meta.url)));

async function filesUnder(root, relative = "") {
  const result = [];
  for (const entry of await readdir(join(root, relative), {withFileTypes:true})) {
    const path = relative + entry.name;
    if (entry.isDirectory()) result.push(...await filesUnder(root, path + "/"));
    else if (entry.isFile()) result.push(path);
  }
  return result.sort();
}

function firefoxManifest(base) {
  const {minimum_chrome_version, action, side_panel, host_permissions, background, content_security_policy, ...common} = base;
  const {_execute_action, ...commands} = common.commands;
  return {...common, manifest_version:2, incognito:"not_allowed",
    browser_specific_settings:{gecko:{id:"reelcatch@extension.local", strict_min_version:"140.0",
      data_collection_permissions:{required:["none"]}}},
    browser_action:action, background:{page:"background.html", persistent:true},
    sidebar_action:{default_title:base.short_name, default_panel:side_panel.default_path,
      default_icon:base.icons, open_at_install:false},
    commands:{_execute_browser_action:_execute_action, ...commands},
    permissions:[...base.permissions.filter(p => !["offscreen","sidePanel"].includes(p)), ...host_permissions],
    content_security_policy:content_security_policy.extension_pages};
}

async function saveArchive(path, files) {
  const staging = path + "." + randomUUID() + ".tmp";
  try {
    const bytes = zipSync(files, {level:6, mtime:new Date(2000,0,1)});
    await writeFile(staging, bytes, {flag:"wx"});
    await rename(staging, path);
  } finally { await rm(staging, {force:true}); }
}

export async function buildBrowsers(output = join(project, "dist")) {
  const root = join(project, "extension"), common = {};
  for (const name of await filesUnder(root)) common[name] = await readFile(join(root, name));
  const manifest = JSON.parse(common["manifest.json"]);
  const firefox = {...common, "manifest.json":strToU8(JSON.stringify(firefoxManifest(manifest), null, 2) + "\n"),
    "background.html":await readFile(join(project, "targets/firefox/background.html"))};
  delete firefox["offscreen.html"];
  delete firefox["offscreen.js"];
  await mkdir(output, {recursive:true});
  const chromiumPath = join(output, "reelcatch-chromium-" + manifest.version + ".zip");
  const firefoxPath = join(output, "reelcatch-firefox-" + manifest.version + ".xpi");
  await saveArchive(chromiumPath, common);
  await saveArchive(firefoxPath, firefox);
  return {chromiumPath, firefoxPath};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const builds = await buildBrowsers();
  for (const path of Object.values(builds)) console.log(path);
}
