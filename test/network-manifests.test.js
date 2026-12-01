import assert from "node:assert/strict";
import {test} from "node:test";
import {networkManifestDetector} from "../extension/network-manifests.js";
import {identifyPlayingMedia} from "../extension/player-format.js";
import {inspectHls} from "../extension/hls.js";

const page = "https://example.test/watch", url = "https://cdn.example.test/manifest/clip";
const hit = {url, tabId:72, frameId:0, documentId:"film", documentUrl:page, timeStamp:40,
  type:"xmlhttprequest", method:"GET", statusCode:200, responseHeaders:[{name:"Content-Type",value:"text/plain"}]};
const frame = {url:page, documentId:"film", since:12};

test("an opaque playlist fetched before a player appears is confirmed once in its original frame", async () => {
  let current, requests = 0;
  const saved = [];
  const identify = (value, type, signal) => identifyPlayingMedia(value,type,signal,async (input, init) => {
    assert.equal(input,url);
    assert.equal(init.headers.Range,"bytes=0-511"); requests++;
    return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\npart.ts\n#EXT-X-ENDLIST", {headers:{"Content-Type":"text/plain"}});
  });
  const detector = networkManifestDetector(async () => current, identify, async (...args) => saved.push(args));
  await detector.observe(hit);
  assert.equal(requests,0);
  current = frame;
  await Promise.all([detector.check(72,0),detector.check(72,0)]);
  assert.equal(requests,1);
  assert.equal(saved.length,1);
  const [tab, [item], context] = saved[0];
  assert.equal(tab,72); assert.equal(item.kind,"hls"); assert.equal(item.url,url);
  assert.equal(context.documentId,"film"); assert.equal(context.url,page);
  await detector.observe({...hit,timeStamp:45}); assert.equal(requests,1);
});

test("manifest detection ignores unrelated requests, other documents, and late results after navigation", async () => {
  let probes = 0, saved = 0, finish, started, hold = false;
  const waiting = new Promise(r => { started=r; });
  const detector = networkManifestDetector(async () => frame, async () => {
    probes++;
    if (hold) { started(); return new Promise(r => {finish=r;}); }
    return null;
  }, async () => saved++);
  for (const change of [{method:"POST"}, {statusCode:401}, {type:"script"}, {url:page+"/settings"},
    {url:url+".json"}, {url:url+"?range=0-50"}, {documentId:"earlier"}, {documentUrl:page+"-old"},
    {timeStamp:1}, {responseHeaders:[{name:"Content-Type",value:"application/json"}]}]) {
    detector.clear(72); await detector.observe({...hit,...change});
  }
  assert.equal(probes,0);
  detector.clear(72);
  hold = true;
  const pending = detector.observe(hit);
  await waiting;
  detector.clear(72,0); finish({kind:"hls"}); await pending;
  assert.equal(saved,0);
});

test("a playlist probe needs a media manifest signature, including on mislabeled responses", async () => {
  const probe = (body, mime) => identifyPlayingMedia(url,"manifest",undefined,
    async () => new Response(body,{headers:{"Content-Type":mime}}));
  assert.equal((await probe('<?xml version="1.0"?><!--stream--><MPD xmlns="urn:mpeg:dash:schema:mpd:2011">',"application/xml")).kind,"dash");
  assert.equal(await probe("#EXTM3U\n#EXTINF:2,Radio\nhttps://example.test/radio","text/plain"),null);
  assert.equal(await probe("<html>Sign in</html>","application/vnd.apple.mpegurl"),null);
  assert.equal(await probe("0000ftypisom","application/octet-stream"),null);
});

test("HLS video choices use the advertised video codec when audio appears first", async () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,CODECS="mp4a.40.2,avc1.640020"\n720.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=96000,CODECS="mp4a.40.2"\naudio.m3u8';
  const response = new Response(master);
  Object.defineProperty(response,"url",{value:url});
  const [video,audio] = await inspectHls(url,undefined,async () => response);
  assert.match(video.label,/720p.*avc1/);
  assert.doesNotMatch(video.label,/mp4a/);
  assert.equal(audio.audio,true); assert.match(audio.label,/mp4a/);
});
