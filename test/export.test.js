import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportMedia, inspectMediaTracks, isoLanguage, languagePreferences, languageRank } from "../extension/export-media.js";
import {expectedOutput, verifyMedia} from "../extension/verification.js";

function memoryFile() {
  let bytes = Buffer.alloc(0);
  return {
    stream: new WritableStream({
      write({position, data}) {
        if (position + data.length > bytes.length) {
          const expanded = Buffer.alloc(position + data.length);
          bytes.copy(expanded);
          bytes = expanded;
        }
        Buffer.from(data).copy(bytes, position);
      },
    }),
    data: () => bytes,
  };
}

test("ordered language preferences accept regional tags and container language codes", () => {
  const preferences = languagePreferences("fr-CA, ES, eng,es");
  assert.deepEqual(preferences, ["fr-ca", "es", "en"]);
  assert.equal(languageRank("fra", preferences), 1);
  assert.equal(languageRank("spa", preferences), 2);
  assert.equal(languageRank("en-US", preferences), 5);
  assert.equal(languageRank("hin", preferences), Infinity);
  assert.equal(isoLanguage("de-DE"), "deu");
  assert.equal(isoLanguage("ta"), "tam");
});

test("invalid export parameters and cancelled jobs fail before any media is read", async () => {
  await assert.rejects(exportMedia("", null, {format: "exe"}), /Unsupported export format/);
  await assert.rejects(exportMedia("", null, {start: 8, end: 3}), /Clip end/);
  await assert.rejects(exportMedia("", null, {format: "m4a", subtitle: {vtt: ""}}), /Captions/);
  await assert.rejects(exportMedia("", null, {signal: AbortSignal.abort()}), {name: "AbortError"});
  await assert.rejects(inspectMediaTracks("", AbortSignal.abort()), {name: "AbortError"});
});

test("exports preserve selected soundtracks, native containers and timed caption packets", async t => {
  const required = ["ffmpeg", "ffprobe"];
  if (required.some(tool => spawnSync(tool, ["-version"], {windowsHide: true}).status !== 0)) {
    return t.skip("FFmpeg and FFprobe are required for the media fixture.");
  }
  const directory = await mkdtemp(join(tmpdir(), "reelcatch-export-test-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  function run(tool, args) {
    const result = spawnSync(tool, ["-v", "error", ...args], {cwd: directory, windowsHide: true, encoding: "utf8"});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  run("ffmpeg", ["-f", "lavfi", "-i", "color=size=64x48:rate=8",
    "-f", "lavfi", "-i", "sine=frequency=440", "-f", "lavfi", "-i", "sine=frequency=880",
    "-t", "1.5", "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-preset", "ultrafast",
    "-threads", "1", "-c:a", "aac", "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=spa", "source.mp4"]);
  run("ffmpeg", ["-i", "source.mp4", "-map", "0:a:1", "-c:a", "libmp3lame", "source.mp3"]);
  const source = new Blob([await readFile(join(directory, "source.mp4"))]);
  const checked = await verifyMedia(source,{video:true,audio:true,width:64,height:48,duration:1.5,language:"es",bytes:source.size});
  assert.equal(checked.status,"checked");
  assert.equal(checked.audio,2);
  assert.equal(checked.height,48);
  assert.equal(expectedOutput({duration:12},{format:"mp4",start:2,end:4}).duration,2);
  assert.deepEqual((await inspectMediaTracks(source)).map(x => x.language), ["en", "es"]);
  const subtitle = {language: "es", label: "Spanish", vtt: "WEBVTT\n\n00:00:00.250 --> 00:00:00.750\nA caption\n"};
  async function convert(name, input, options) {
    const file = memoryFile();
    const progress = [];
    await exportMedia(input, file.stream, {...options, onProgress: value => progress.push(value)});
    assert.equal(progress.at(-1), 1);
    const data = file.data();
    await writeFile(join(directory, name), data);
    const probe = JSON.parse(run("ffprobe", ["-show_entries",
      "stream=codec_type,codec_name,codec_tag_string:stream_tags=language:format=format_name", "-of", "json", name]));
    return {probe, data};
  }
  const selected = await convert("audio.m4a", source, {format: "m4a", audioLanguage: "fr,es"});
  assert.deepEqual(selected.probe.streams.map(s => [s.codec_type, s.codec_name, s.tags.language]), [["audio", "aac", "spa"]]);
  const calls = new Set();
  const policy = expected => async (url, init) => {
    assert.equal(String(url), expected);
    assert.equal(init.credentials, undefined);
    const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init.headers).get("range"));
    assert.ok(range);
    calls.add(expected);
    const first = Number(range[1]), last = Math.min(Number(range[2] || source.size - 1), source.size - 1);
    if (first > last) return new Response(null, {status: 416, headers: {"Content-Range": "bytes */" + source.size}});
    return new Response(source.slice(first, last + 1), {status: 206, headers: {
      "Content-Length": String(last - first + 1), "Content-Range": "bytes " + first + "-" + last + "/" + source.size,
    }});
  };
  const listUrl = "https://media.invalid/list.mp4", exportUrl = "https://media.invalid/export.mp4";
  const [languages, remote] = await Promise.all([
    inspectMediaTracks(listUrl, undefined, policy(listUrl)),
    convert("remote.m4a", exportUrl, {format: "m4a", audioLanguage: "es", fetchMedia: policy(exportUrl)}),
  ]);
  assert.deepEqual(languages.map(track => track.language), ["en", "es"]);
  assert.equal(remote.probe.streams[0].tags.language, "spa");
  assert.equal(calls.size, 2);
  const copied = await convert("both.mp4", source, {format: "mp4"});
  assert.deepEqual(copied.probe.streams.filter(s => s.codec_type === "audio").map(s => s.tags.language), ["eng", "spa"]);
  const mp4 = await convert("captioned.mp4", source, {format: "mp4", audioLanguage: "es", subtitle});
  assert.ok(mp4.probe.streams.some(s => s.codec_tag_string === "wvtt" && s.tags.language === "spa"));
  assert.ok(mp4.data.includes(Buffer.from("A caption")));
  run("ffmpeg", ["-i", "source.mp4", "-map", "0:v", "-c", "copy", "silent.mp4"]);
  const video = new Blob([await readFile(join(directory, "silent.mp4"))]);
  const warning = await verifyMedia(video,{video:true,audio:true,height:720,duration:30});
  assert.equal(warning.status,"warning");
  assert.match(warning.issues.join(" "),/soundtrack.*missing/);
  assert.match(warning.issues.join(" "),/Resolution/);
  assert.match(warning.issues.join(" "),/Duration/);
  assert.equal((await verifyMedia(video,{video:true})).status,"checked");
  assert.equal((await verifyMedia(source.slice(0,23),{bytes:source.size})).status,"warning");
  const mkv = await convert("captioned.mkv", video, {format: "mkv", subtitle});
  assert.ok(mkv.probe.streams.some(s => s.codec_type === "subtitle" && s.tags.language === "spa"));
  assert.ok(mkv.data.includes(Buffer.from("S_TEXT/WEBVTT")));
  run("ffmpeg", ["-i", "silent.mp4", "-c:v", "libvpx-vp9", "-threads", "1", "silent.webm"]);
  const vp9 = new Blob([await readFile(join(directory, "silent.webm"))]);
  const webm = await convert("captioned.webm", vp9, {format: "webm", subtitle});
  assert.deepEqual(webm.probe.streams.map(s => s.codec_name), ["vp9", "webvtt"]);
  const mp3Input = new Blob([await readFile(join(directory, "source.mp3"))]);
  const mp3 = await convert("audio.mp3", mp3Input, {format: "mp3"});
  assert.equal(mp3.probe.format.format_name, "mp3");
  assert.deepEqual(mp3.probe.streams.map(s => s.codec_name), ["mp3"]);
});
