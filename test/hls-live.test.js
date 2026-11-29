import test, {after, before} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createCipheriv, randomBytes} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtemp, readFile, readdir, rmdir, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {inspectHls, inspectHlsTracks, saveHls} from "../extension/hls.js";

const canProbe = ["ffmpeg", "ffprobe"].every(command => spawnSync(command, ["-version"], {stdio: "ignore"}).status === 0);
const mediaTest = {skip: !canProbe, timeout: 15000};
let dir;
before(async () => {
  if (!canProbe) return;
  dir = await mkdtemp(join(tmpdir(), "reelcatch-live-"));
  const video = ["-f", "lavfi", "-i", "testsrc2=size=96x64:rate=12"];
  const audio = ["-f", "lavfi", "-i", "sine=frequency=420:sample_rate=48000"];
  for (const [name, inputs] of [["muxed", [...video, ...audio]], ["video", video], ["audio", audio]]) {
    const command = spawnSync("ffmpeg", ["-v", "error", ...inputs, "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-g", "12", "-sc_threshold", "0", "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod",
      "-hls_segment_filename", join(dir, name + "-%d.ts"), join(dir, name + ".m3u8")]);
    assert.equal(command.status, 0, command.stderr.toString());
  }
  const fragmented = spawnSync("ffmpeg", ["-v", "error", ...video, ...audio, "-t", "4", "-c:v", "libx264",
    "-g", "12", "-sc_threshold", "0", "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod",
    "-hls_segment_type", "fmp4", "-hls_flags", "single_file", "-hls_segment_filename", join(dir, "shared.mp4"),
    join(dir, "fragmented.m3u8")]);
  assert.equal(fragmented.status, 0, fragmented.stderr.toString());
});
after(async () => {
  if (!dir) return;
  for (const name of await readdir(dir)) await unlink(join(dir, name));
  await rmdir(dir);
});

async function origin(t, serve) {
  const paths = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    paths.push(path);
    try {
      const body = await serve(path);
      if (body == null) { res.writeHead(404).end(); return; }
      res.writeHead(200, {"Content-Length": Buffer.byteLength(body)}).end(body);
    } catch { res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return {root: "http://127.0.0.1:" + server.address().port, paths};
}

const sequenceBase = 73;
function rolling(prefix, edge, encrypted = false, ended = false) {
  const first = Math.max(0, edge - 2);
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:" + (sequenceBase + first)];
  for (let index = first; index <= edge; index++) {
    if (encrypted) lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="key-${index % 2}"`);
    lines.push("#EXTINF:1,", `${prefix}-${index}.ts`);
  }
  if (ended) lines.push("#EXT-X-ENDLIST");
  return lines.join("\n");
}
function output() {
  let bytes = Buffer.alloc(0);
  const writable = new WritableStream({write({position, data}) {
    if (position + data.length > bytes.length) {
      const next = Buffer.alloc(position + data.length);
      bytes.copy(next);
      bytes = next;
    }
    bytes.set(data, position);
  }});
  return {writable, async probe(name) {
    const file = join(dir, name + ".mp4");
    await writeFile(file, bytes);
    const result = spawnSync("ffprobe", ["-v", "error", "-count_packets",
      "-show_entries", "stream=codec_name,height,nb_read_packets:format=duration", "-of", "json", file], {encoding: "utf8"});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }};
}

test("a live media playlist offers recording and ordinary Download directs the user to it", async t => {
  const {root, paths} = await origin(t, path => path === "/s.m3u8" ? rolling("muxed", 1) : null);
  assert.deepEqual(await inspectHls(root + "/s.m3u8"), [{id: "source", label: "Source quality", live: true}]);
  await assert.rejects(saveHls(root + "/s.m3u8", "auto", new WritableStream()), /Record live/);
  assert.ok(paths.every(path => path === "/s.m3u8"));
});

test("Stop & save captures a rolling AES-128 playlist once per sequence with rotating keys", mediaTest, async t => {
  const keys = [randomBytes(16), randomBytes(16)];
  let edge = 0;
  const {root, paths} = await origin(t, async path => {
    if (path === "/s.m3u8") return rolling("muxed", ++edge, true);
    if (/^\/key-[01]$/.test(path)) return keys[Number(path.at(-1))];
    const index = Number(/^\/muxed-(\d+)\.ts$/.exec(path)?.[1]);
    if (!Number.isInteger(index)) return null;
    const iv = Buffer.alloc(16);
    iv.writeUInt32BE(sequenceBase + index, 12);
    const cipher = createCipheriv("aes-128-cbc", keys[index % 2], iv);
    return Buffer.concat([cipher.update(await readFile(join(dir, path.slice(1)))), cipher.final()]);
  });
  const finish = new AbortController(), result = output(), events = [], fetched = [];
  await saveHls(root + "/s.m3u8", "auto", result.writable, {recordLive: true, finishSignal: finish.signal,
    fetchMedia(request, init) {
      fetched.push(new URL(request).pathname);
      return fetch(request, {...init, credentials: "omit"});
    },
    onActivity(event) {
      events.push(event);
      if (event.phase === "recording" && event.completed === 2) finish.abort();
    }});
  assert.deepEqual(paths.filter(path => path.endsWith(".ts")).sort(), ["/muxed-1.ts", "/muxed-2.ts"]);
  assert.ok(paths.includes("/key-0") && paths.includes("/key-1"));
  assert.deepEqual(fetched.sort(), paths.sort());
  assert.ok(events.some(event => event.phase === "recording" && event.bytes > 0));
  assert.equal(events.at(-1).phase, "assembling");
  const probe = await result.probe("manual");
  assert.deepEqual(probe.streams.map(s => s.codec_name).sort(), ["aac", "h264"]);
  assert.ok(Math.abs(Number(probe.format.duration) - 2) < 0.12);
});

test("timed recording chooses a quality and a separate audio rendition from a rolling master", mediaTest, async t => {
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",LANGUAGE="es",NAME="Español",DEFAULT=NO,URI="es.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=96x64,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="sound"', "low.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=256x144,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="sound"', "high.m3u8",
  ].join("\n");
  let videoEdge = 0, audioEdge = 0;
  const {root, paths} = await origin(t, async path => {
    if (path === "/master.m3u8") return master;
    if (path === "/low.m3u8") return rolling("video", ++videoEdge);
    if (path === "/es.m3u8") return rolling("audio", ++audioEdge);
    if (/^\/(?:video|audio)-\d+\.ts$/.test(path)) return readFile(join(dir, path.slice(1)));
    return null;
  });
  assert.deepEqual(await inspectHlsTracks(root + "/master.m3u8"), [
    {language: "en", label: "English"}, {language: "es", label: "Español"},
  ]);
  const result = output();
  await saveHls(root + "/master.m3u8", "auto", result.writable, {
    recordLive: true, qualityHeight: 100, audioLanguage: "es-MX, en", maxDuration: 2.3,
  });
  const probe = await result.probe("timed");
  assert.equal(probe.streams.find(s => s.codec_name === "h264")?.height, 64);
  assert.ok(Number(probe.streams.find(s => s.codec_name === "aac")?.nb_read_packets) > 50);
  assert.ok(Math.abs(Number(probe.format.duration) - 2.3) < 0.14, JSON.stringify(probe));
  assert.ok(!paths.includes("/high.m3u8") && !paths.includes("/en.m3u8"));
});

test("selecting a separate HLS soundtrack saves only that audio playlist", mediaTest, async t => {
  const master = ['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",LANGUAGE="es",NAME="Spanish",URI="sound.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=96x64,AUDIO="sound"', 'video.m3u8'].join("\n");
  const {root, paths} = await origin(t, path => {
    if (path === "/master.m3u8") return master;
    if (path === "/sound.m3u8") return rolling("audio",1,false,true);
    if (/^\/audio-\d+\.ts$/.test(path)) return readFile(join(dir,path.slice(1)));
  });
  const url = root + "/master.m3u8", choices = await inspectHls(url);
  const track = choices.find(q => q.audio);
  assert.equal(track.language,"es");
  assert.match(track.label,/Spanish/);
  const result = output();
  await saveHls(url,track.id,result.writable);
  const probe = await result.probe("soundtrack");
  assert.deepEqual(probe.streams.map(s => s.codec_name), ["aac"]);
  assert.ok(!paths.includes("/video.m3u8"));
});

test("Cancel aborts the recording and a DRM declaration does not request a key", mediaTest, async t => {
  const protectedUri = '#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="license"';
  const {root, paths} = await origin(t, async path => {
    if (path === "/s.m3u8") return rolling("muxed", 1);
    if (path === "/protected.m3u8") return rolling("muxed", 1).replace("#EXTINF", protectedUri + "\n#EXTINF");
    if (path === "/muxed-1.ts") return readFile(join(dir, "muxed-1.ts"));
    return null;
  });
  const cancel = new AbortController();
  await assert.rejects(saveHls(root + "/s.m3u8", "auto", new WritableStream(), {
    recordLive: true, signal: cancel.signal, onActivity(e) { if (e.completed) cancel.abort(); },
  }), /abort|cancel/i);
  await assert.rejects(saveHls(root + "/protected.m3u8", "auto", new WritableStream(), {recordLive: true}), /DRM/);
  assert.ok(!paths.includes("/license"));
});

test("recording finalizes naturally when a rolling fMP4 byte-range stream ends", mediaTest, async t => {
  const lines = (await readFile(join(dir, "fragmented.m3u8"), "utf8")).trim().split(/\r?\n/);
  const map = lines.find(line => line.startsWith("#EXT-X-MAP:"));
  const parts = lines.flatMap((line, i) => line.startsWith("#EXTINF:") ? [lines.slice(i, i + 3)] : []);
  assert.equal(parts.length, 4);
  let reads = 0;
  const {root, paths} = await origin(t, async path => {
    if (path === "/shared.mp4") return readFile(join(dir, "shared.mp4"));
    if (path !== "/s.m3u8") return null;
    const edge = Math.min(++reads, 3), first = Math.max(0, edge - 2);
    return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:" + first,
      map, ...parts.slice(first, edge + 1).flat(), ...(edge === 3 ? ["#EXT-X-ENDLIST"] : [])].join("\n");
  });
  const result = output(), events = [], fetched = [];
  await saveHls(root + "/s.m3u8", "auto", result.writable, {
    recordLive: true, onActivity: e => events.push(e),
    fetchMedia(request, init) {
      fetched.push(new URL(request).pathname);
      return fetch(request, {...init, credentials: "omit"});
    },
  });
  const probe = await result.probe("natural");
  assert.deepEqual(probe.streams.map(s => s.codec_name).sort(), ["aac", "h264"]);
  assert.ok(Math.abs(Number(probe.format.duration) - 3) < 0.12);
  assert.equal(events.at(-1).completed, 3);
  assert.equal(events.at(-1).phase, "assembling");
  assert.deepEqual(fetched.sort(), paths.sort(), "live refreshes, init bytes and HTTP ranges use the job's fetch policy");
});

test("an unavailable next live window preserves the playable recording and reports what ended it", mediaTest, async t => {
  let polls = 0;
  const {root} = await origin(t, async path => {
    if (path === "/s.m3u8") return ++polls === 1 ? rolling("muxed", 1) : null;
    if (path === "/muxed-1.ts") return readFile(join(dir, "muxed-1.ts"));
    return null;
  });
  const result = output(), events = [];
  await saveHls(root + "/s.m3u8", "auto", result.writable, {recordLive: true, onActivity: e => events.push(e)});
  assert.match(events.at(-1).warning, /last available segment.*404/);
  const probe = await result.probe("interrupted");
  assert.deepEqual(probe.streams.map(s => s.codec_name).sort(), ["aac", "h264"]);
  assert.ok(Math.abs(Number(probe.format.duration) - 1) < 0.12);
});

test("paused HLS VOD resumes the same transfer, and cancellation releases an unreplied pause gate", mediaTest, async t => {
  const {root, paths} = await origin(t, async path => {
    if (path === "/s.m3u8") return readFile(join(dir, "muxed.m3u8"));
    if (/^\/muxed-\d+\.ts$/.test(path)) {
      await delay(35);
      return readFile(join(dir, path.slice(1)));
    }
    return null;
  });
  const result = output();
  let paused = false, pausedOnce = false, unpause, acknowledge;
  const held = new Promise(resolve => { unpause = resolve; });
  const waiting = new Promise(resolve => { acknowledge = resolve; });
  const transfer = saveHls(root + "/s.m3u8", "auto", result.writable, {
    waitIfPaused: () => { if (paused) { acknowledge(); return held; } },
    onActivity(event) { if (!pausedOnce && event.completed === 1) paused = pausedOnce = true; },
  });
  try {
    await waiting;
    // Requests dispatched before the pause can reach the fixture server.
    await delay(60);
    const count = paths.filter(path => path.endsWith(".ts")).length;
    assert.ok(count > 0 && count < 8);
    await delay(100);
    assert.equal(paths.filter(path => path.endsWith(".ts")).length, count);
  } finally {
    paused = false;
    unpause();
  }
  await transfer;
  const segments = paths.filter(path => path.endsWith(".ts"));
  assert.equal(segments.length, 8);
  assert.equal(new Set(segments).size, 8);
  const probe = await result.probe("resumed");
  assert.deepEqual(probe.streams.map(s => s.codec_name).sort(), ["aac", "h264"]);
  assert.ok(Math.abs(Number(probe.format.duration) - 8) < 0.12);

  const cancel = new AbortController();
  let entered;
  const gateEntered = new Promise(resolve => { entered = resolve; });
  const stopped = saveHls(root + "/s.m3u8", "auto", new WritableStream(), {
    signal: cancel.signal, waitIfPaused: () => { entered(); return new Promise(() => {}); },
  });
  await gateEntered;
  cancel.abort();
  await assert.rejects(stopped, /abort|cancel/i);
  assert.equal(paths.filter(path => path === "/s.m3u8").length, 1);
});

test("concurrent HLS operations isolate their fetch policies across inspection, child playlists, keys and segments", mediaTest, async t => {
  const key = randomBytes(16);
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16));
  const encrypted = Buffer.concat([cipher.update(await readFile(join(dir, "muxed-0.ts"))), cipher.final()]);
  const master = ['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=96x64,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="a"', "stream.m3u8"].join("\n");
  const media = ['#EXTM3U', '#EXT-X-TARGETDURATION:1', '#EXT-X-KEY:METHOD=AES-128,URI="playback.key",IV=0x0',
    '#EXTINF:1,', 'part.ts', '#EXT-X-ENDLIST'].join("\n");
  const {root, paths} = await origin(t, path => {
    if (path.endsWith("/master.m3u8")) return master;
    if (path.endsWith("/stream.m3u8")) return media;
    if (path.endsWith("/playback.key")) return key;
    if (path.endsWith("/part.ts")) return encrypted;
    return null;
  });
  await Promise.all(["first", "second"].map(async id => {
    const calls = [];
    const fetchMedia = (url, init) => {
      const path = new URL(url).pathname;
      assert.ok(path.startsWith("/" + id + "/"));
      assert.equal(init.credentials, undefined, "credentials are selected by the injected request policy");
      calls.push(path);
      return fetch(url, {...init, credentials: "omit"});
    };
    const url = root + "/" + id + "/master.m3u8";
    const [choices, languages] = await Promise.all([inspectHls(url, undefined, fetchMedia), inspectHlsTracks(url, undefined, fetchMedia)]);
    assert.equal(choices.length, 1);
    assert.equal(languages[0].language, "en");
    await saveHls(url, choices[0].id, new WritableStream(), {fetchMedia});
    assert.deepEqual(calls.sort(), paths.filter(path => path.startsWith("/" + id + "/")).sort());
    assert.equal(calls.filter(path => path.endsWith("/master.m3u8")).length, 3);
    for (const name of ["stream.m3u8", "playback.key", "part.ts"]) assert.ok(calls.includes(`/${id}/${name}`));
  }));
});
