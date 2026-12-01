import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {DOMParser, XMLSerializer} from "@xmldom/xmldom";
import {dashPreviewManifest, dashSamples, inspectDash, saveDash} from "../extension/dash.js";
import {checkLink} from "../extension/link-check.js";
import {itemRequest} from "../extension/media-request.js";

const page = "https://watch.example/clip", first = "https://one.example/files/", second = "https://two.example/";
const period = sets => '<MPD type="static" xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT1S"><BaseURL>'+first+'</BaseURL><Period>'+sets+'</Period></MPD>';
const mirrors = file => '<BaseURL>'+file+'</BaseURL><BaseURL>'+second+file+'</BaseURL>';
const video = '<AdaptationSet mimeType="video/mp4"><Representation id="high" width="96" height="54">'+mirrors("high.mp4")+'</Representation>'+
  '<Representation id="low" width="64" height="36">'+mirrors("low.mp4")+'</Representation></AdaptationSet>';
const audio = lang => '<AdaptationSet mimeType="audio/mp4" lang="'+lang+'"><Representation id="'+lang+'">'+mirrors(lang+".m4a")+'</Representation></AdaptationSet>';
const card = {url:page,kind:"dash",inlineDash:period(video+audio("en")+audio("es"))};
const signal = () => AbortSignal.timeout(10000);
globalThis.DOMParser = DOMParser;
globalThis.XMLSerializer = XMLSerializer;

// Each writable has the OPFS createWritable() transaction semantics used by the extension.
function memoryStorage(t) {
  const files = new Map();
  const dir = {async getFileHandle(name) { return {
    getFile:async () => files.get(name),
    async createWritable() {
      const chunks = [];
      return {write:async data => chunks.push(data), close:async () => files.set(name,new Blob(chunks)), abort:async () => {}};
    },
  }; }};
  const root = {getDirectoryHandle:async () => dir, removeEntry:async () => {}};
  Object.defineProperty(navigator,"storage",{configurable:true,value:{getDirectory:async () => root}});
  t.after(() => delete navigator.storage);
  return files;
}

test("DASH checks and selected previews use a reachable mirror of exactly the chosen video and language", async () => {
  const header = Uint8Array.of(0,0,0,20,0x66,0x74,0x79,0x70,105,115,111,109,0,0,0,0);
  let attempts = [];
  const send = itemRequest(card,"https://watch.example",async (url,init) => {
    attempts.push(url);
    assert.equal(init.credentials,"omit");
    assert.equal(new Headers(init.headers).get("range"),"bytes=0-15");
    if (url === first+"high.mp4") return new Response("Unavailable",{status:567});
    if (url === first+"es.m4a") return new Response("not a media file");
    assert.ok([second+"high.mp4",second+"es.m4a"].includes(url));
    return new Response(header,{status:206,headers:{"content-type":"application/octet-stream","content-range":"bytes 0-15/300"}});
  });
  const [high] = await inspectDash(page,signal(),send);
  assert.equal(high.height,54);
  const options = {choice:high.id,audioLanguage:"es,en"};
  assert.deepEqual((await dashSamples(page,options,signal(),send)).map(s => [s.url,...s.mirrors]),
    [[first+"high.mp4",second+"high.mp4"],[first+"es.m4a",second+"es.m4a"]]);
  assert.equal((await checkLink(card,options,signal(),send)).ok,true);
  const wanted = [first+"high.mp4",second+"high.mp4",first+"es.m4a",second+"es.m4a"];
  assert.deepEqual(attempts,wanted);
  attempts = [];
  const preview = new DOMParser().parseFromString(await dashPreviewManifest(page,high.id,"es,en",signal(),send),"application/xml");
  const representations = Array.from(preview.getElementsByTagName("Representation"));
  assert.deepEqual(representations.map(r => [r.getAttribute("id"),r.getElementsByTagName("BaseURL")[0].textContent]),
    [["high",second+"high.mp4"],["es",second+"es.m4a"]]);
  assert.deepEqual(attempts,wanted);
});

test("failed or forbidden mirrors cannot switch to another representation, and segmented paths keep their own addressing", async t => {
  memoryStorage(t);
  for (const status of [503,403]) {
    const urls = [];
    const read = itemRequest(card,"",async url => { urls.push(url); return new Response("failed",{status}); });
    const expected = [first+"high.mp4",second+"high.mp4"];
    const verdict = await checkLink(card,{choice:"auto"},signal(),read);
    assert.equal(verdict.ok,false); assert.match(verdict.message,new RegExp(String(status)));
    assert.deepEqual(urls,expected);
    urls.length = 0;
    await assert.rejects(saveDash(page,"auto",null,{signal:signal(),fetchMedia:read}),new RegExp(String(status)));
    assert.deepEqual(urls,expected);
  }
  const explicit = itemRequest(card,"",async (url,init) => {
    assert.ok(new Headers(init.headers).has("range"));
    if (url.startsWith(first)) return new Response("Not available in your region",{status:403});
    await new Promise(resolve => setImmediate(resolve));
    init.signal.throwIfAborted();
    return new Response(Uint8Array.of(0,0,0,24,0x66,0x74,0x79,0x70));
  });
  assert.match((await checkLink(card,{},signal(),explicit)).message,/403/);
  const same = {...card,inlineDash:card.inlineDash.replaceAll(second,first+"mirror/")};
  const denied = [];
  const sameOrigin = itemRequest(same,"",async url => {denied.push(url); return new Response("Forbidden",{status:403});});
  assert.match((await checkLink(same,{},signal(),sameOrigin)).message,/403/);
  assert.deepEqual(denied,[first+"high.mp4"]);
  const segmented = {url:page,kind:"dash",inlineDash:period('<AdaptationSet mimeType="video/mp4"><Representation id="x">'+
    mirrors("segments/")+'<SegmentList><SegmentURL media="1.m4s"/></SegmentList></Representation></AdaptationSet>')};
  const never = async () => { throw new Error("Unexpected network request"); };
  assert.deepEqual(await dashSamples(page,{},signal(),itemRequest(segmented,"",never)),[{url:first+"segments/1.m4s",offset:0}]);
  const locked = {...card,inlineDash:card.inlineDash.replace("<Period>","<Period><ContentProtection/>")};
  assert.match((await checkLink(locked,{},signal(),itemRequest(locked,"",never))).message,/protected/);
  const stopped = new AbortController(), calls=[];
  const interrupted = itemRequest(card,"",async url => {calls.push(url); stopped.abort(); throw new TypeError("request interrupted");});
  await assert.rejects(saveDash(page,"auto",null,{signal:stopped.signal,fetchMedia:interrupted}),{name:"AbortError"});
  assert.deepEqual(calls,[first+"high.mp4"]);
});

test("a CDN cannot change the measured file length or return an overlapping interval during transfer", async t => {
  const staged = memoryStorage(t), data = new Uint8Array(32);
  data.set([0,0,0,32,0x66,0x74,0x79,0x70]);
  for (const returned of ["bytes 1-31/32","bytes 0-31/40","bytes 0-15/32"]) {
    const read = itemRequest(card,"",async (_url,init) => {
      const range = new Headers(init.headers).get("range");
      if (range === "bytes=0-15") return new Response(data.subarray(0,16),{status:206,headers:{"content-range":"bytes 0-15/32"}});
      assert.equal(range,"bytes=0-31");
      return new Response(data,{status:206,headers:{"content-range":returned}});
    });
    await assert.rejects(saveDash(page,"auto",null,{signal:signal(),fetchMedia:read}),/did not honor.*byte range/);
    assert.equal(staged.size,0);
  }
});

test("a truncated DASH mirror is discarded before muxing the complete selected video and Spanish AAC", async t => {
  if (["ffmpeg","ffprobe"].some(tool => spawnSync(tool,["-version"],{windowsHide:true}).status !== 0)) return t.skip("Needs FFmpeg and FFprobe");
  const temp = await mkdtemp(join(tmpdir(),"reelcatch-mirror-test-"));
  t.after(() => rm(temp,{recursive:true,force:true}));
  function run(tool,args) {
    const result = spawnSync(tool,["-v","error",...args],{cwd:temp,windowsHide:true,encoding:"utf8"});
    assert.equal(result.status,0,result.stderr);
    return result.stdout;
  }
  run("ffmpeg",["-f","lavfi","-i","color=size=96x54:rate=10","-f","lavfi","-i","sine=frequency=880",
    "-map","0:v","-t","1","-c:v","libx264","-threads","1","high.mp4","-map","1:a","-t","1","-c:a","aac","es.m4a"]);
  const fixtures = new Map(), windowBytes = 2*1024*1024;
  for (const name of ["high.mp4","es.m4a"]) fixtures.set(name,await readFile(join(temp,name)));
  // A real ISO-BMFF free box makes the valid video long enough to require a second finite range.
  const free = Buffer.alloc(windowBytes+47);
  free.writeUInt32BE(free.length); free.write("free",4);
  fixtures.set("high.mp4",Buffer.concat([fixtures.get("high.mp4"),free]));
  const urls = [], activity = [], staged = memoryStorage(t);
  const read = itemRequest(card,"https://watch.example",async (url,init) => {
    const range = new Headers(init.headers).get("range");
    urls.push([url,range]);
    assert.equal(init.credentials,"omit");
    const data = fixtures.get(new URL(url).pathname.split("/").at(-1));
    assert.ok(data);
    if (range === "bytes=0-15") {
      if (url === first+"es.m4a") return new Response("Forbidden",{status:403});
      if (url === second+"high.mp4") await new Promise(resolve => setImmediate(resolve));
      init.signal.throwIfAborted();
      return new Response(data.subarray(0,16),{status:206,headers:{"content-range":"bytes 0-15/"+data.length}});
    }
    const bytes = /^bytes=(\d+)-(\d+)$/.exec(range || "");
    if (!bytes) return new Response("Open-ended downloads unavailable",{status:403});
    const start = Number(bytes[1]), end = Number(bytes[2]);
    assert.ok(end-start+1 <= windowBytes && end < data.length);
    const headers = {"content-range":"bytes "+start+"-"+end+"/"+data.length};
    if (url === first+"high.mp4") return new Response(data.subarray(0,37),{status:206,headers});
    if (url === second+"es.m4a") return new Response(data,{status:200});
    return new Response(data.subarray(start,end+1),{status:206,headers});
  });
  let output = Buffer.alloc(0);
  const stream = new WritableStream({write({position,data}) {
    if (position+data.length>output.length) { const next=Buffer.alloc(position+data.length); output.copy(next); output=next; }
    Buffer.from(data).copy(output,position);
  }});
  const [high] = await inspectDash(page,signal(),read);
  const result = await saveDash(page,high.id,stream,{signal:signal(),fetchMedia:read,audioLanguage:"es,en",onActivity:s => activity.push(s)});
  assert.deepEqual(urls.filter(([,range]) => range !== "bytes=0-15"),[
    [first+"high.mp4","bytes=0-2097151"],[second+"high.mp4","bytes=0-2097151"],
    [second+"high.mp4","bytes=2097152-"+(fixtures.get("high.mp4").length-1)],
    [second+"es.m4a","bytes=0-"+(fixtures.get("es.m4a").length-1)],
  ]);
  assert.deepEqual(urls.filter(([,range]) => range === "bytes=0-15").map(([url]) => url),
    [first+"high.mp4",second+"high.mp4",second+"high.mp4",first+"es.m4a",second+"es.m4a"]);
  assert.equal(result.height,54); assert.equal(result.language,"es");
  assert.deepEqual(Buffer.from(await staged.get("primary").arrayBuffer()),fixtures.get("high.mp4"));
  assert.deepEqual(Buffer.from(await staged.get("audio").arrayBuffer()),fixtures.get("es.m4a"));
  assert.equal(activity.at(-1).completed,2);
  await writeFile(join(temp,"saved.mp4"),output);
  const {streams} = JSON.parse(run("ffprobe",["-show_entries","stream=codec_name,width,height:stream_tags=language","-of","json","saved.mp4"]));
  assert.deepEqual(streams.map(s => [s.codec_name,s.width,s.height]),[["h264",96,54],["aac",undefined,undefined]]);
  assert.equal(streams[1].tags.language,"spa");

  const fullOnTail = async (url,init) => {
    if (url === second+"high.mp4" && new Headers(init.headers).get("range")?.startsWith("bytes=2097152-")) {
      return new Response(fixtures.get("high.mp4"),{status:200});
    }
    return read(url,init);
  };
  await saveDash(page,high.id,new WritableStream(),{signal:signal(),fetchMedia:fullOnTail,audioLanguage:"es"});
  assert.deepEqual(Buffer.from(await staged.get("primary").arrayBuffer()),fixtures.get("high.mp4"));
});
