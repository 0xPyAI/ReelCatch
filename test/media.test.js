import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { classifyMedia, fromResponse, safeFilename } from "../extension/discovery.js";
import { inspectHls, saveHls } from "../extension/hls.js";
import { BlobSource, Input, MP4 } from "../extension/vendor/mediabunny.mjs";

test("range requests expose the full media size and omit segments and error pages", () => {
  const details = {url: "https://media.example/clip", statusCode: 206, responseHeaders: [
    {name: "Content-Type", value: "video/mp4"}, {name: "Content-Length", value: "100"},
    {name: "Content-Range", value: "bytes 10-109/17000"}
  ]};
  const item = fromResponse(details);
  assert.equal(item.ext, "mp4");
  assert.equal(item.bytes, 17000);
  assert.equal(fromResponse({...details, statusCode: 403}), null);
  assert.equal(classifyMedia("https://media.example/chunk.m4s", "video/mp4"), null);
  assert.equal(classifyMedia("https://media.example/clip.mp4", "text/html"), null);
  assert.equal(safeFilename("CON.mp4", "mp4"), "_CON.mp4");
  assert.equal(safeFilename("a/b.m3u8", "mp4"), "a b.mp4");
});

const responses = new Map(), requests = [];
let concurrent = 0, peakConcurrent = 0;
let server, root;
before(async () => {
  server = createServer(async (req, res) => {
    requests.push(req.url);
    const file = responses.get(req.url);
    if (file === undefined) { res.writeHead(404); res.end(); return; }
    if (typeof file === "number") { res.writeHead(file); res.end(); return; }
    if (file.latency) {
      concurrent++;
      peakConcurrent = Math.max(peakConcurrent, concurrent);
      try { await new Promise(resolve => setTimeout(resolve, file.latency)); }
      finally { concurrent--; }
    }
    const data = Buffer.from(file.body || file);
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    if (range) {
      const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : data.length - 1, data.length - 1);
      if (start > end) { res.writeHead(416, {"Content-Range": "bytes */" + data.length}); res.end(); return; }
      res.writeHead(206, {"Content-Range": "bytes " + start + "-" + end + "/" + data.length, "Content-Length": end - start + 1});
      res.end(data.subarray(start, end + 1));
    } else {
      res.writeHead(200, {"Content-Length": data.length, "Accept-Ranges": "bytes"});
      res.end(data);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  root = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

function playlist(keyTag) {
  return ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-MEDIA-SEQUENCE:17", "#EXT-X-TARGETDURATION:2",
    keyTag, "#EXTINF:1,", "media.ts", "#EXT-X-ENDLIST", ""].join("\n");
}

test("identity AES-128 is selectable and DRM declarations do not trigger key requests", async () => {
  responses.set("/regular.m3u8", playlist('#EXT-X-KEY:METHOD=AES-128,URI="playback.key"'));
  assert.deepEqual(await inspectHls(root + "/regular.m3u8"), [{id: "source", label: "Source quality"}]);
  responses.set("/protected.m3u8", playlist('#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://test-only"'));
  await assert.rejects(inspectHls(root + "/protected.m3u8"), /DRM/);
  assert.ok(!requests.includes("/playback.key"));
});

const hasFfmpeg = !spawnSync("ffmpeg", ["-version"], {stdio: "ignore"}).error;
test("encrypted HLS preserves audio and video, overlaps transfers, reports activity and handles denied keys", {skip: !hasFfmpeg}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "reelcatch-hls-test-"));
  t.after(async () => {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  const sample = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=96x64:r=12",
    "-f", "lavfi", "-i", "sine=frequency=400", "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-g", "12", "-keyint_min", "12", "-sc_threshold", "0", "-c:a", "aac", "-f", "hls", "-hls_time", "1",
    "-hls_playlist_type", "vod", "-hls_segment_filename", join(dir, "part-%d.ts"), join(dir, "clear.m3u8")]);
  assert.equal(sample.status, 0, sample.stderr.toString());
  const key = randomBytes(16);
  async function encryptedPart(index) {
    const iv = Buffer.alloc(16);
    iv.writeUInt32BE(17 + index, 12);
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const data = await readFile(join(dir, "part-" + index + ".ts"));
    return Buffer.concat([cipher.update(data), cipher.final()]);
  }
  responses.set("/media.ts", await encryptedPart(0));
  responses.set("/playback.key", key);
  responses.set("/tested.m3u8", playlist('#EXT-X-KEY:METHOD=AES-128,URI="playback.key"'));
  let data = Buffer.alloc(0);
  const target = new WritableStream({write({position, data: bytes}) {
    if (position + bytes.length > data.length) {
      const larger = Buffer.alloc(position + bytes.length);
      data.copy(larger); data = larger;
    }
    data.set(bytes, position);
  }});
  await saveHls(root + "/tested.m3u8", "auto", target);
  const input = new Input({formats: [MP4], source: new BlobSource(new Blob([data]))});
  try {
    const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
    assert.equal(await video.getDisplayWidth(), 96);
    assert.equal(await video.getCodec(), "avc");
    assert.equal(await audio.getCodec(), "aac");
  } finally {
    input.dispose();
  }
  // Distinct delayed resources make serialized fetching and missing transfer
  // updates observable independently from a muxer's timestamp progress.
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:17",
    '#EXT-X-KEY:METHOD=AES-128,URI="playback.key"'];
  let totalBytes = 0;
  for (let i = 0; i < 8; i++) {
    const part = "part-" + i + ".ts";
    const body = await encryptedPart(i);
    totalBytes += body.length;
    responses.set("/" + part, {body, latency: 65});
    lines.push("#EXTINF:1,", part);
  }
  responses.set("/long.m3u8", lines.concat("#EXT-X-ENDLIST").join("\n"));
  const events = [];
  await saveHls(root + "/long.m3u8", "auto", new WritableStream(), {
    onActivity: update => events.push({...update})
  });
  assert.ok(peakConcurrent >= 2 && peakConcurrent <= 6, "media requests should overlap within the lookahead limit");
  assert.ok(events.some(e => e.phase === "fetching" && e.total === 8));
  const last = events.at(-1);
  assert.equal(last.phase, "assembling");
  assert.equal(last.completed, 8);
  assert.equal(last.bytes, totalBytes);
  responses.set("/playback.key", 403);
  await assert.rejects(saveHls(root + "/tested.m3u8", "auto", new WritableStream()), /denied access.*403/);
});
