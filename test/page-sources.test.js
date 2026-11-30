import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {availableQualities, downloadSource, mediaCatalog} from "../extension/catalog.js";
import {classifyMedia, fromResponse} from "../extension/discovery.js";
import {youtubeVideoId} from "../extension/youtube.js";
import {mediaRequest} from "../extension/media-request.js";
import {identifyPlayingMedia} from "../extension/player-format.js";

const site = "https://player.example";

test("a player playlist in an open shadow root is readable with Chromium's isolated null registry", async () => {
  const messages = [];
  const script = {localName:"script", type:"application/json", getAttribute:() => null, matches:() => false,
    textContent:JSON.stringify({playlist:[
      {title:"First",sources:[{file:"/low.mp4",label:"360p"},{file:"/high.mp4",label:"720p"}]},
      {title:"Second",file:"/second.mp4"},{sources:[{file:"/protected.mp4",drm:{}}]}], advertising:{file:"/ad.mp4"}})};
  const inner = {localName:"not-yet-defined",matches:() => false};
  const host = {localName:"video-shell",isConnected:true,matches:() => false};
  const tree = nodes => ({
    addEventListener() {}, querySelectorAll:selector => selector === "*" ? nodes : selector.includes('script[type="application/json"') ? nodes.filter(el => el === script) : []
  });
  host.shadowRoot = {...tree([inner,script]),host};
  const document = {...tree([host]),isConnected:true,baseURI:site+"/gallery",readyState:"complete"};
  const context = {document, location:new URL(document.baseURI), URL, Symbol, customElements:null, Node:{ELEMENT_NODE:1},
    MutationObserver:class { observe() {} }, performance:{getEntriesByType:() => []},
    window:{addEventListener() {}}, setTimeout:() => 1, clearTimeout() {},
    chrome:{runtime:{sendMessage:async m => messages.push(m),onMessage:{addListener() {}}}}};
  const scanner = await readFile(new URL("../extension/scan.js",import.meta.url),"utf8");
  runInNewContext(scanner,context);
  await runInNewContext('globalThis[Symbol.for("reelcatch.mediaScanner")]()',context);
  const items = messages.flatMap(m => m.items || []);
  assert.deepEqual(items.map(i => i.url).sort(), [site+"/high.mp4",site+"/low.mp4",site+"/second.mp4"]);
  const high = items.find(i => i.url.endsWith("/high.mp4"));
  assert.equal(high.title,"First");
  assert.deepEqual(Array.from(high.alternatives,s => s.height),[360,720]);
});

test("declared file alternatives and manifest children share a card while another playlist clip remains separate", () => {
  const source = (id, path, kind = "file") => ({id,kind,frame:"doc",url:site+path,ext:kind === "file" ? "mp4" : "m3u8"});
  const low = {...source("low","/low.mp4"),height:360}, master = source("master","/play.m3u8","hls");
  const high = source("high","/high.m3u8","hls"), other = source("other","/other.mp4");
  const card = {...master, declaredSources:[master,low],manifestChildren:[high.url]};
  for (const items of [[low,high,card,other],[other,card,high,low]]) {
    const catalog = mediaCatalog(items,site,"doc"), group = catalog.byId.get(low.id);
    assert.equal(catalog.items.length,2);
    assert.equal(group.id,master.id);
    assert.equal(catalog.byId.get(high.id).id,master.id);
    assert.equal(catalog.byId.get(other.id).id,other.id);
    const [observed] = availableQualities(group).filter(s => s.height === 360);
    assert.match(observed.label,/360p/);
    assert.equal(downloadSource(group,{choice:observed.id}).item.url,low.url);
  }
});

test("download handlers preserve media filenames and filter fragments, viewer pages and nested web links", () => {
  const url = site+"/download.php?filename=Trailer%20One.mp4";
  assert.equal(classifyMedia(url).ext,"mp4");
  assert.equal(fromResponse({url,statusCode:200,responseHeaders:[{name:"Content-Type",value:"application/octet-stream"}]}).filename,"Trailer One.mp4");
  for (const u of [site+"/watch?file=clip.mp4",site+"/download?file=https%3A%2F%2Felsewhere.test%2Fclip.mp4",
    site+"/download?filename=chunk-1.mp4","https://vod-adaptive-ak.vimeocdn.com/remux/segment.mp4?sid=123&st=dash"]) assert.equal(classifyMedia(u),null);
  assert.equal(classifyMedia(url,"text/html"),null);
  assert.equal(classifyMedia(site+"/segment.mp4").ext,"mp4");
});

test("unknown playing URLs use a bounded anonymous format check and reject non-media, wrong ranges and fragments", async () => {
  const url = site+"/opaque?id=1", signal = AbortSignal.timeout(1500);
  let cancelled = false, calls = 0;
  const prefix = new Uint8Array(4096);
  prefix.set(new TextEncoder().encode("ftypisom"),4);
  const served = mediaRequest("", async (input, init) => {
    calls++;
    assert.equal(input,url);
    assert.equal(init.credentials,"omit");
    assert.equal(init.redirect,"error");
    assert.equal(init.headers.Range,"bytes=0-511");
    return new Response(new ReadableStream({start(controller) {controller.enqueue(prefix);}, cancel() {cancelled = true;}}),
      {headers:{"Content-Type":"application/octet-stream"}});
  });
  assert.equal((await identifyPlayingMedia(url,"video",signal,served)).ext,"mp4");
  assert.equal(cancelled,true);
  assert.equal(await identifyPlayingMedia(site+"/chunk-1.mp4","video",signal,served),null);
  assert.equal(calls,1);
  const response = (body, status, headers) => async () => new Response(body, {status,headers});
  assert.equal(await identifyPlayingMedia(url,"video",signal,response(prefix,403,{})),null);
  assert.equal(await identifyPlayingMedia(url,"video",signal,response(prefix,206,{"Content-Range":"bytes 512-1023/1024"})),null);
  assert.equal(await identifyPlayingMedia(url,"video",signal,response("<html>Login</html>",200,{"Content-Type":"text/html"})),null);
  const hls = response("\ufeff#EXTM3U\n#EXTINF:1\n0.ts",200,{"Content-Type":"text/plain"});
  assert.equal((await identifyPlayingMedia(url,"video",signal,hls)).kind,"hls");
});

test("a privacy-enhanced YouTube embed keeps its own video ID and preview frame on a third-party page", () => {
  const id = "ox9A-v_QAbA";
  assert.equal(youtubeVideoId("https://www.youtube-nocookie.com/embed/"+id),id);
  assert.equal(youtubeVideoId("https://www.youtube-nocookie.com.example/embed/"+id),"");
  const raw = {id:"direct",url:"https://cdn.googlevideo.com/videoplayback?id="+id+"&itag=18&mime=video/mp4",
    frame:"frame-7",kind:"file",youtubeId:id,youtubeFrameId:7};
  const [card] = mediaCatalog([raw],site+"/gallery","doc").items;
  assert.equal(card.pagePreviewId,id);
  assert.equal(card.pagePreviewFrameId,7);
});
