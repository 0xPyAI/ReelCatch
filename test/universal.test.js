import assert from "node:assert/strict";
import {test} from "node:test";
import {mediaCatalog} from "../extension/catalog.js";
import {segmentFamily} from "../extension/discovery.js";

const events = {};
const event = name => ({addListener(fn) { events[name] = fn; }});
function area() {
  const values = {};
  return {
    async get(key) { return Object.hasOwn(values, key) ? {[key]: structuredClone(values[key])} : {}; },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
    async remove(key) { delete values[key]; }
  };
}
const root = "chrome-extension://reelcatch-test/";
const session = area(), local = area(), pages = new Map(), frames = new Map(), lookups = [];
let resolver = async () => ({error:"No source."});
let scan = async () => ({ok:true});
globalThis.chrome = {
  runtime: {id:"reelcatch-test", getURL:path => root + path, getContexts:async () => [],
    onInstalled:event("install"), onMessage:event("message"),
    sendNativeMessage:async (host, request) => { lookups.push(request); return resolver(request); }},
  storage: {local, session, onChanged:event("storage")}, action:{setBadgeText:async () => {}},
  scripting: {executeScript:async () => [{result:{items:[], adaptive:null}}]},
  commands: {onCommand:event("command")},
  tabs: {onRemoved:event("remove"), get:async id => ({id, url:pages.get(id)}), sendMessage:(...args) => scan(...args)},
  webRequest: {onHeadersReceived:event("headers")},
  webNavigation: {onCommitted:event("navigate"), onHistoryStateUpdated:event("history"),
    getAllFrames:async ({tabId}) => frames.get(tabId) || [],
    getFrame:async ({tabId, frameId}) => (frames.get(tabId) || []).find(frame => frame.frameId === frameId) || null},
  downloads: {onChanged:event("download")}, contextMenus:{onClicked:event("menu")}
};
await import("../extension/background.js");

const catalog = async tab => (await session.get("media:" + tab))["media:" + tab] || {items:[]};
async function until(tab, done) {
  for (let i = 0; i < 200; i++) {
    const state = await catalog(tab);
    if (done(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("The catalog did not reach the expected state: " + JSON.stringify(await catalog(tab)).slice(0, 600));
}
async function open(tab, url, extraFrames = []) {
  pages.set(tab, url);
  frames.set(tab, [{frameId:0, parentFrameId:-1, url, documentId:"doc-" + tab}, ...extraFrames]);
  events.navigate({tabId:tab, frameId:0, documentId:"doc-" + tab, url, timeStamp:Date.now()});
  await until(tab, state => state.pageUrl === url);
}
const panel = message => new Promise(resolve => events.message(message, {id:chrome.runtime.id, url:root + "panel.html"}, resolve));
const response = (tab, url, type, mime, bytes = 4200000) => events.headers({tabId:tab, frameId:0, documentId:"doc-" + tab, type, method:"GET",
  statusCode:200, url, timeStamp:Date.now(), responseHeaders:[{name:"Content-Type", value:mime}, {name:"Content-Length", value:String(bytes)}]});

test("numbered files that a player fetches are stream pieces; named and element-loaded files stay", async () => {
  assert.equal(segmentFamily("https://cdn.example/v/rep_720/rep_720_12.m4v?token=a"), "https://cdn.example/v/rep_720/rep_720_#.m4v");
  assert.equal(segmentFamily("https://cdn.example/chunked/7.mp4"), "https://cdn.example/chunked/#.mp4");
  assert.equal(segmentFamily("https://cdn.example/v/trailer.mp4"), "");
  assert.equal(segmentFamily("https://cdn.example/v/list2.m3u8"), "");

  const tab = 31, cdn = "https://cdn.example/bbb/";
  await open(tab, "https://player.example/watch");
  response(tab, cdn + "bbb.mpd", "xmlhttprequest", "application/dash+xml");
  response(tab, cdn + "v1/v1_1.m4v", "xmlhttprequest", "video/mp4");
  response(tab, cdn + "v1/v1_2.m4v", "xmlhttprequest", "video/mp4");
  await until(tab, state => state.items.length === 3);
  response(tab, cdn + "v1/v1_3.m4v", "xmlhttprequest", "video/mp4");
  let state = await until(tab, state => state.fragments === true);
  assert.deepEqual(state.items.map(item => item.url), [cdn + "bbb.mpd"]);
  // Another rendition and the soundtrack of the same stream are recognized without a new count.
  response(tab, cdn + "v2/v2_1.m4v", "xmlhttprequest", "video/mp4");
  response(tab, cdn + "a1/a1_1.m4a", "xmlhttprequest", "audio/mp4");
  // A media element loads a whole file itself. Three numbered episodes remain three downloads.
  for (const n of [1, 2, 3]) response(tab, "https://files.example/show/episode" + n + ".mp4", "media", "video/mp4");
  response(tab, cdn + "trailer.mp4", "xmlhttprequest", "video/mp4");
  state = await until(tab, state => state.items.length === 5);
  assert.deepEqual(state.items.map(item => item.url).sort(), [cdn + "bbb.mpd", cdn + "trailer.mp4",
    "https://files.example/show/episode1.mp4", "https://files.example/show/episode2.mp4", "https://files.example/show/episode3.mp4"]);

  // The page scanner reports the same fetches from Resource Timing. A link on the page is a declaration.
  const sender = {id:chrome.runtime.id, tab:{id:tab, url:pages.get(tab)}, frameId:0, documentId:"doc-" + tab, url:pages.get(tab)};
  await new Promise(done => events.message({type:"DISCOVER", items:[{url:cdn + "v1/v1_4.m4v", fetched:true}, {url:cdn + "part_9.mp4"}]}, sender, done));
  state = await catalog(tab);
  assert.equal(state.items.some(item => item.url === cdn + "v1/v1_4.m4v"), false);
  assert.equal(state.items.some(item => item.url === cdn + "part_9.mp4"), true);
});

test("a soundtrack's pieces on X and files too small to be a video do not become cards", () => {
  const x = "https://video.twimg.com/ext_tw_video/910030238373089285/pu/";
  const file = (url, bytes) => ({id:url, url, kind:"file", ext:"mp4", mediaType:"video", frame:"doc", bytes});
  const raw = [{id:"master", url:x + "pl/master.m3u8", kind:"hls", ext:"m3u8", mediaType:"stream", frame:"doc"},
    file(x + "aud/mp4a/0/0/128000/HQxsXE-c3sw5OZfd.mp4", 782), file("https://cdn.example/captions-as-video.mp4", 1360),
    file("https://cdn.example/clip.mp4", 4200000), file("https://cdn.example/unknown-size.mp4")];
  const cards = mediaCatalog(raw, "https://x.com/i/web/status/910031516746514432", "doc").items;
  assert.deepEqual(cards.map(card => card.url), [x + "pl/master.m3u8", "https://cdn.example/clip.mp4", "https://cdn.example/unknown-size.mp4"]);
});

test("a signed playlist lends its query to the refused addresses in its own folder", async () => {
  const {signedPlaylistFetch} = await import("../extension/hls.js");
  const signature = "?Policy=p&Signature=s&Key-Pair-Id=k", folder = "https://cdn.example/id/1/";
  const asked = [];
  const server = async url => {
    asked.push(url);
    const {origin, pathname, search} = new URL(url);
    const refused = origin === "https://cdn.example" && pathname.startsWith("/id/1/") && search !== signature;
    return new Response(refused ? null : "media", {status:refused ? 403 : 200});
  };
  const send = signedPlaylistFetch(server);
  assert.equal(signedPlaylistFetch(send), send);
  assert.equal((await send(folder + "part-0.ts")).status, 403);
  send.learn(folder + "list.m3u8" + signature);
  // The first refused piece is asked again with the playlist's query. Later pieces carry it at once.
  assert.equal((await send(folder + "part-0.ts")).status, 200);
  assert.equal((await send(folder + "part-1.ts", {headers:{Range:"bytes=0-9"}})).status, 200);
  assert.deepEqual(asked.slice(1), [folder + "part-0.ts", folder + "part-0.ts" + signature, folder + "part-1.ts" + signature]);
  // The query stays inside the playlist's server and folder, and never replaces an address's own query.
  asked.length = 0;
  await send("https://other.example/id/1/part-2.ts");
  await send("https://cdn.example/other/part-3.ts");
  await send(folder + "part-4.ts?token=own");
  assert.deepEqual(asked, ["https://other.example/id/1/part-2.ts", "https://cdn.example/other/part-3.ts", folder + "part-4.ts?token=own"]);
  // A playlist whose addresses answer on their own is left alone.
  const open = signedPlaylistFetch(async url => { asked.push(url); return new Response("media"); });
  open.learn("https://open.example/v/list.m3u8?session=1");
  asked.length = 0;
  await open("https://open.example/v/part-0.ts");
  await open("https://open.example/v/part-1.ts");
  assert.deepEqual(asked, ["https://open.example/v/part-0.ts", "https://open.example/v/part-1.ts"]);
});

test("opening the panel on an unlisted site asks the resolver only when the page scan found nothing", async () => {
  const empty = 32, found = 33, page = "https://clips.example/watch/1";
  resolver = async request => ({pageUrl:request.pageUrl, id:"clip-1", extractor:"Example", title:"Clip", duration:12,
    alternatives:[{url:"https://media.example/clip-720.mp4", mime:"video/mp4", id:"video/mp4/720", width:1280, height:720}]});
  await open(empty, page);
  lookups.length = 0;
  assert.equal((await panel({type:"RESCAN_TAB", tabId:empty})).ok, true);
  assert.deepEqual(lookups, [{pageUrl:page}]);
  let state = await catalog(empty);
  assert.equal(state.siteResolution.phase, "ready");
  assert.equal(state.siteResolution.quiet, true);
  assert.equal(mediaCatalog(state.items, state.pageUrl, state.documentId).items.length, 1);

  // A page that already lists a download keeps the lookup for Scan again.
  await open(found, "https://clips.example/watch/2");
  response(found, "https://media.example/direct.mp4", "media", "video/mp4");
  await until(found, state => state.items.length === 1);
  lookups.length = 0;
  await panel({type:"RESCAN_TAB", tabId:found});
  assert.deepEqual(lookups, []);
  await panel({type:"RESCAN_TAB", tabId:found, fresh:true});
  assert.deepEqual(lookups, [{pageUrl:"https://clips.example/watch/2"}]);
  assert.equal((await catalog(found)).siteResolution.quiet, undefined);

  // An unsupported page fails silently and is not asked again on the next opening.
  const plain = 34;
  resolver = async () => ({error:"The resolver found no public playback sources for this page."});
  await open(plain, "https://news.example/story");
  lookups.length = 0;
  await panel({type:"RESCAN_TAB", tabId:plain});
  await panel({type:"RESCAN_TAB", tabId:plain});
  assert.equal(lookups.length, 1);
  state = await catalog(plain);
  assert.deepEqual([state.siteResolution.phase, state.siteResolution.quiet], ["error", true]);
});

test("a YouTube player embedded in another site resolves through its own video ID and frame", async () => {
  const tab = 35, id = "ox9A-v_QAbA", embed = "https://www.youtube.com/embed/" + id;
  resolver = async request => request.videoId
    ? {id:request.videoId, title:"Embedded", duration:95, language:"en", dash:'<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>'}
    : {error:"The resolver found no public playback sources for this page."};
  await open(tab, "https://blog.example/post", [{frameId:6, parentFrameId:0, url:embed, documentId:"doc-embed"},
    {frameId:7, parentFrameId:0, url:"https://www.youtube.com/embed/" + id, documentId:"doc-embed-2"}]);
  lookups.length = 0;
  await panel({type:"RESCAN_TAB", tabId:tab});
  assert.deepEqual(lookups.filter(request => request.videoId), [{videoId:id}]);
  const state = await catalog(tab);
  const [card] = mediaCatalog(state.items, state.pageUrl, state.documentId).items;
  assert.equal(card.id, "youtube/" + id);
  assert.equal(card.youtubeFrameId, 6);
  assert.equal(card.title, "Embedded");
  assert.equal(state.youtubeEmbeds[id].phase, "ready");
  // A recent result is reused until Scan again asks for a fresh one.
  await panel({type:"RESCAN_TAB", tabId:tab});
  assert.equal(lookups.filter(request => request.videoId).length, 1);
  await panel({type:"RESCAN_TAB", tabId:tab, fresh:true});
  assert.equal(lookups.filter(request => request.videoId).length, 2);
});


test("the quality menu holds one line until its list is complete", async t => {
  const {createQualityPicker} = await import("../extension/quality.js");
  const {normalizeSettings} = await import("../extension/preferences.js");
  const id = "ox9A-v_QAbA", page = "https://www.youtube.com/watch?v=" + id, prefs = normalizeSettings({});
  const file = {id:"youtube/" + id, kind:"file", ext:"mp4", mediaType:"video", height:360, youtubeId:id,
    url:"https://r1.googlevideo.com/videoplayback?id=o-abc&itag=18&mime=video%2Fmp4"};
  let state;
  const waiting = createQualityPicker(next => { state = next; });
  // The desktop resolver is still reading the list. The page's single 360p file is not offered as the list.
  waiting.update({...file, resolving:true}, prefs, page);
  assert.deepEqual(state.entries.map(entry => [entry.label, entry.disabled]), [["Finding qualities…", true]]);
  assert.deepEqual([state.value, state.loading, state.resolving], ["loading", true, true]);
  assert.deepEqual(waiting.downloadOptions(), {});
  waiting.update(file, prefs, page);
  assert.equal(state.loading, false);
  assert.equal(state.entries[0].id, "auto");
  assert.equal(state.label, "360p");

  // A playlist that is still being read shows the same single line, then its complete list.
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let release;
  const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720\nhigh.m3u8\n";
  const media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\npart0.ts\n#EXT-X-ENDLIST\n";
  globalThis.fetch = url => String(url).endsWith("master.m3u8")
    ? new Promise(resolve => { release = () => resolve(new Response(master, {headers:{"Content-Type":"application/vnd.apple.mpegurl"}})); })
    : Promise.resolve(String(url).endsWith(".m3u8") ? new Response(media, {headers:{"Content-Type":"application/vnd.apple.mpegurl"}})
      : new Response("x", {status:206, headers:{"Content-Range":"bytes 0-0/400000"}}));
  const stream = {id:"stream", kind:"hls", ext:"m3u8", mediaType:"stream", url:"https://cdn.example/v/master.m3u8"};
  const reading = createQualityPicker(next => { state = next; });
  reading.update(stream, prefs, "https://site.example/watch");
  reading.setVisible(true);
  assert.deepEqual(state.entries.map(entry => entry.label), ["Loading qualities…"]);
  assert.deepEqual([state.loading, state.resolving], [true, false]);
  for (let i = 0; i < 400 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(state.entries.map(entry => entry.label), ["Loading qualities…"]);
  release();
  for (let i = 0; i < 400 && state.loading; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(state.loading, false);
  assert.equal(state.entries[0].id, "auto");
  assert.deepEqual(state.entries.filter(entry => entry.height).map(entry => entry.height), [720, 360]);
  assert.equal(state.entries.some(entry => entry.id === "loading"), false);
});

test("a YouTube lookup starts with the page scan, and early on a watch page unless the setting is off", async t => {
  const id = "dQw4w9WgXcQ", tab = 41, page = "https://www.youtube.com/watch?v=" + id;
  const dash = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>';
  resolver = async request => ({id:request.videoId, title:"Watch", duration:60, language:"en", dash});
  await open(tab, page);
  // The page scan is still running when the resolver is asked.
  const scans = [];
  scan = () => new Promise(resolve => scans.push(() => resolve({ok:true})));
  lookups.length = 0;
  const opened = panel({type:"RESCAN_TAB", tabId:tab});
  for (let i = 0; i < 200 && !lookups.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(lookups, [{videoId:id}]);
  assert.equal(scans.length > 0, true);
  scan = async () => ({ok:true});
  for (const finish of scans) finish();
  assert.equal((await opened).ok, true);
  assert.equal((await catalog(tab)).youtubeResolution.phase, "ready");

  // The page reports its player. A few seconds later the lookup runs without the panel.
  const early = 42, other = "aqz-KE-bpKQ", watch = "https://www.youtube.com/watch?v=" + other;
  const sender = {id:chrome.runtime.id, tab:{id:early, url:watch}, frameId:0, documentId:"doc-" + early, url:watch};
  const report = () => new Promise(done => events.message({type:"YOUTUBE_MEDIA"}, sender, done));
  await open(early, watch);
  t.mock.timers.enable({apis:["setTimeout"]});
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    await local.set({preferences:{prepareQualities:false}});
    lookups.length = 0;
    await report();
    t.mock.timers.tick(2500);
    await settle();
    assert.deepEqual(lookups, []);
    await local.set({preferences:{}});
    await report();
    t.mock.timers.tick(2400);
    await settle();
    assert.deepEqual(lookups, []);
    t.mock.timers.tick(100);
    await settle();
    assert.deepEqual(lookups, [{videoId:other}]);
    // A Shorts page or an embedded player does not start one.
    lookups.length = 0;
    pages.set(early, "https://www.youtube.com/shorts/" + other);
    await new Promise(done => events.message({type:"YOUTUBE_MEDIA"}, {...sender, tab:{id:early, url:"https://www.youtube.com/shorts/" + other}}, done));
    await new Promise(done => events.message({type:"YOUTUBE_MEDIA"}, {...sender, frameId:3}, done));
    t.mock.timers.tick(2500);
    await settle();
    assert.deepEqual(lookups, []);
  } finally { t.mock.timers.reset(); }
});
