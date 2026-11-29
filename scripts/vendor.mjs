import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

const source = new URL("../node_modules/mediabunny/", import.meta.url);
const destination = new URL("../extension/vendor/", import.meta.url);
await mkdir(destination, { recursive: true });
await copyFile(new URL("dist/bundles/mediabunny.min.mjs", source), new URL("mediabunny.mjs", destination));
await copyFile(new URL("LICENSE", source), new URL("Mediabunny-LICENSE.txt", destination));
const {version} = JSON.parse(await readFile(new URL("package.json", source), "utf8"));
await writeFile(new URL("SOURCE.txt", destination),
  "Mediabunny " + version + " is distributed under MPL-2.0.\n" +
  "Source for the bundled file is available at https://registry.npmjs.org/mediabunny/-/mediabunny-" + version + ".tgz\n");
