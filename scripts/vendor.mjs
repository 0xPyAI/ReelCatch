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

const shaka = new URL("../node_modules/shaka-player/", import.meta.url);
const playerVersion = JSON.parse(await readFile(new URL("package.json", shaka), "utf8")).version;
await copyFile(new URL("dist/shaka-player.compiled-es2021.js", shaka), new URL("shaka-player.js", destination));
await copyFile(new URL("LICENSE", shaka), new URL("Shaka-LICENSE.txt", destination));
await writeFile(new URL("Shaka-SOURCE.txt", destination),
  "Shaka Player " + playerVersion + ", Copyright Google LLC. Distributed under Apache-2.0.\n" +
  "Unmodified ES2021 playback bundle from https://registry.npmjs.org/shaka-player/-/shaka-player-" + playerVersion + ".tgz\n");
