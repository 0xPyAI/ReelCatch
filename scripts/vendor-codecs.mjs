import { cp, mkdir, readFile, writeFile } from "node:fs/promises";

const destination = new URL("../extension/vendor/", import.meta.url);
await mkdir(destination, {recursive: true});
const notes = [];
for (const codec of ["mp3", "aac"]) {
  const name = codec + "-encoder";
  const directory = new URL("../node_modules/@mediabunny/" + name + "/", import.meta.url);
  const bundle = new URL("dist/bundles/mediabunny-" + name, directory);
  const moduleText = await readFile(new URL(bundle.href + ".min.mjs"), "utf8");
  if (!moduleText.includes('from"mediabunny"')) throw new Error("Unexpected imports in " + name);
  // Chromium extensions resolve ES modules by file path. Both encoders must share the core encoder registry.
  await writeFile(new URL(name + ".mjs", destination), moduleText.replaceAll('from"mediabunny"', 'from"./mediabunny.mjs"'));
  await cp(new URL(bundle.href + ".worker.js"), new URL(name + ".worker.js", destination));
  const licenses = new URL(name + "-licenses/", destination);
  await mkdir(licenses, {recursive: true});
  await cp(new URL("LICENSE", directory), new URL("MPL-2.0.txt", licenses));
  await cp(new URL("README.md", directory), new URL("UPSTREAM-README.md", licenses));
  await cp(new URL("licenses/", directory), licenses, {recursive: true});
  const {version} = JSON.parse(await readFile(new URL("package.json", directory), "utf8"));
  notes.push("@mediabunny/" + name + " " + version + " (MPL-2.0)",
    "The package source is available at https://registry.npmjs.org/@mediabunny/" + name + "/-/" + name + "-" + version + ".tgz",
    "The module uses a local import of mediabunny.mjs. The worker is the upstream distribution.",
    codec === "mp3" ? "Includes LAME (LGPL). https://lame.sourceforge.io/" : "Includes FFmpeg's AAC encoder (LGPL). https://ffmpeg.org/",
    "License texts, native source references and rebuild instructions are in " + name + "-licenses/.", "");
}
await writeFile(new URL("CODEC-SOURCES.txt", destination), notes.join("\n"));
