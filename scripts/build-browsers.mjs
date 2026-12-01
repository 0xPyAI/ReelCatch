import {mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import {strToU8, zipSync} from "fflate";

const project = dirname(dirname(fileURLToPath(import.meta.url)));
const zipOptions = {level:6, mtime:new Date(2000,0,1)};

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
    const bytes = zipSync(files, zipOptions);
    await writeFile(staging, bytes, {flag:"wx"});
    await rename(staging, path);
  } finally { await rm(staging, {force:true}); }
}

async function windowsResolver(executable) {
  if (executable) return readWindowsHost(executable);
  if (process.platform !== "win32") {
    throw new Error("Set REELCATCH_WINDOWS_HOST to the Windows x64 resolver built from this checkout.");
  }
  const staging = await mkdtemp(join(tmpdir(), "reelcatch-native-"));
  try {
    execFileSync(process.env.REELCATCH_PYTHON || "python", ["-m", "PyInstaller", "--clean", "--onefile", "--console",
      "--name", "reelcatch-youtube", "--distpath", staging, "--workpath", join(staging, "work"), "--specpath", staging,
      join(project, "native/reelcatch_youtube.py")], {stdio:"inherit"});
    return await readWindowsHost(join(staging, "reelcatch-youtube.exe"));
  } finally {
    await rm(staging, {recursive:true, force:true});
  }
}

async function readWindowsHost(path) {
  const bytes = await readFile(path);
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0;
  if (bytes.toString("ascii", 0, 2) !== "MZ" || pe < 64 || pe + 6 > bytes.length ||
    bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664) {
    throw new Error("The ReelCatch package requires a Windows x64 resolver executable.");
  }
  return bytes;
}

export async function buildRelease(output = join(project, "dist"), hostPath = process.env.REELCATCH_WINDOWS_HOST) {
  const host = await windowsResolver(hostPath);
  const root = join(project, "extension"), common = {};
  for (const name of await filesUnder(root)) common[name] = await readFile(join(root, name));
  const manifest = JSON.parse(common["manifest.json"]);
  const firefox = {...common, "manifest.json":strToU8(JSON.stringify(firefoxManifest(manifest), null, 2) + "\n"),
    "background.html":await readFile(join(project, "targets/firefox/background.html"))};
  delete firefox["offscreen.html"];
  delete firefox["offscreen.js"];
  await mkdir(output, {recursive:true});
  const bundle = {"ReelCatch-Firefox.xpi":[zipSync(firefox, zipOptions), {level:0}],
    "native/reelcatch-youtube.exe":host,
    "native/reelcatch_youtube.py":await readFile(join(project, "native/reelcatch_youtube.py"))};
  for (const [name, data] of Object.entries(common)) bundle["chromium/" + name] = data;
  for (const name of ["Setup.cmd", "Setup.sh", "INSTALL.txt"]) bundle[name] = await readFile(join(project, "native", name));
  const path = join(output, "reelcatch-" + manifest.version + ".zip");
  await saveArchive(path, bundle);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(await buildRelease());
}
