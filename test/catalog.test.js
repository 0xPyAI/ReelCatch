import assert from "node:assert/strict";
import {test} from "node:test";
import {normalizeSettings} from "../extension/preferences.js";
import {availableQualities, downloadSource, mediaCatalog, previewSources, renditionChoices} from "../extension/catalog.js";
import {classifyMedia, fromResponse} from "../extension/discovery.js";
import {createQualityPicker, downloadQuality} from "../extension/quality.js";

const base = "https://video.twimg.com/amplify_video/1234567/pl/";
const master = {id:"master", kind:"hls", url:base+"playlist.m3u8?tag=29&variant_version=1"};
const high = {id:"high", kind:"hls", url:base+"avc1/996x1170/large.m3u8", poster:"https://example.test/cover.jpg"};
const low = {id:"low", kind:"hls", url:base+"avc1/480x562/small.m3u8?tag=1"};
const audio = {id:"audio", kind:"hls", url:base+"mp4a/128000/sound.m3u8"};
const xVideo = "https://video.twimg.com/amplify_video/2127002056393175040/";
const xMaster = xVideo + "pl/jJiCKhZ6r_GINRVM.m3u8?tag=29&variant_version=1";
const xVariant = xVideo + "pl/avc1/996x1170/BTQUBEj1ugpZj847.m3u8";

test("YouTube master, child and page-published audio share one watch card and exclude voice-search sounds", () => {
  const id = "ox9A-v_QAbA", watch = "https://www.youtube.com/watch?v=" + id;
  const host = "https://manifest.googlevideo.com/api/manifest/";
  const tail = "/id/a31f40faffd001b0/source/youtube/file/index.m3u8";
  const master = {id:"parent",url:host + "hls_variant/expire/100" + tail,kind:"hls"};
  const child = {id:"child",url:host + "hls_playlist/itag/313" + tail,kind:"hls"};
  const renewed = {...master,id:"new",url:master.url.replace("/100/", "/200/")};
  const audio = {id:"sound",youtubeId:id,url:"https://rr1.googlevideo.com/videoplayback?id=o-private&itag=140&mime=audio%2Fmp4",
    kind:"file",ext:"m4a",mediaType:"audio",bitrate:128000,title:"Badminton",language:"en"};
  const sounds = ["open","no_input","success","failure"].map(name => ({id:name,url:"https://www.youtube.com/s/search/audio/" + name + ".mp3"}));
  const segment = {id:"segment",url:audio.url + "&sq=4"};
  const raws = [renewed,child,master,audio,segment,...sounds];
  const catalog = mediaCatalog(raws, watch);
  assert.equal(catalog.items.length, 1);
  const [card] = catalog.items;
  assert.equal(card.id, "youtube/" + id);
  assert.equal(card.pagePreviewId, id);
  assert.equal(card.title, "Badminton");
  assert.match(card.poster, /ox9A-v_QAbA/);
  assert.equal(card.url, renewed.url);
  for (const item of [master,child,renewed,audio]) assert.equal(catalog.byId.get(item.id),card);
  for (const item of [...sounds,segment]) { assert.equal(catalog.byId.has(item.id),false); assert.equal(classifyMedia(item.url,"audio/mpeg"),null); }
  assert.equal(classifyMedia("https://music.example/s/search/audio/open.mp3").ext, "mp3");
  const qualities = availableQualities(card,[{id:"v-1",label:"2160p",height:2160,url:child.url.replace("/313/","/313/expire/100/")}]);
  assert.deepEqual(qualities.map(q => !!q.audio), [false,true]);
  assert.equal(downloadSource(card,{choice:qualities[1].id}).item.url,audio.url);
  const other = {...master,id:"other",url:master.url.replace("a31f40faffd001b0","a31f40faffd001b1")};
  const others = mediaCatalog([master,other], watch);
  assert.equal(others.items.length,2);
  assert.equal(others.byId.get("other").pagePreviewId,undefined);
  assert.equal(mediaCatalog([master], "https://example.test").items[0].pagePreviewId,undefined);
  const [opaque] = mediaCatalog([{...master,url:master.url.replace("a31f40faffd001b0","o-private")},audio],watch).items;
  assert.equal(opaque.pagePreviewId,id);
  const unknown = {...master,frame:"watch-doc",url:master.url.replace("a31f40faffd001b0","o-opaque-playlist")};
  assert.equal(mediaCatalog([unknown,audio],watch,"watch-doc").items.length,1);
  assert.equal(mediaCatalog([{...unknown,frame:"another-frame"},audio],watch,"watch-doc").items.length,2);
  const transport = "https://rr1.googlevideo.com/videoplayback/id/a31f40faffd001b0/itag/140/sq/0/file/fragment.mp4";
  assert.equal(classifyMedia(transport,"video/mp4"),null);
});

test("X playback requests, complete MP4s and old MIME classifications yield one playable card", () => {
  const init = xVideo + "vid/avc1/0/0/996x1170/TAv9Pbx3kzKQ5Icu.mp4";
  const file = xVideo + "vid/avc1/720x844/full.mp4?tag=16";
  assert.equal(classifyMedia(init), null);
  assert.equal(fromResponse({url:init, statusCode:206, responseHeaders:[{name:"Content-Type",value:"video/mp4"}]}), null);
  const items = [init, xVariant, file, xMaster].map((url, i) => ({id:String(i), url, kind:"file", ext:"mp4"}));
  for (const raw of [items, [...items].reverse()]) {
    const catalog = mediaCatalog(raw);
    assert.equal(catalog.items.length, 1);
    assert.equal(catalog.byId.has("0"), false);
    const [card] = catalog.items;
    assert.equal(card.kind, "hls");
    assert.equal(card.url, xMaster);
    assert.deepEqual(previewSources(card).map(s => [s.kind, s.url]), [["hls",xMaster],["hls",xVariant],["file",file]]);
    const selected = downloadSource(card, {choice:renditionChoices(card).find(q => q.label.includes("MP4")).id});
    assert.equal(selected.item.kind, "file");
    assert.equal(selected.item.url, file);
  }
  const progressiveOnly = mediaCatalog(items.filter(i => i.url === file || i.url === xVariant)).items[0];
  assert.equal(downloadSource(progressiveOnly, {choice:"auto",qualityHeight:1080}).item.url, file);
  assert.deepEqual(mediaCatalog([items[0]]).items, []);
  assert.equal(classifyMedia(init.replace("video.twimg.com","other.example")).kind, "file");
  assert.equal(mediaCatalog([...items, {id:"other",kind:"hls",url:xMaster.replace("2127002056393175040","2127002056393175041")}]).items.length, 2);
});

test("one X video keeps a stable card and its master in either discovery order", () => {
  const alone = mediaCatalog([high]).items[0];
  for (const raw of [[master, high, audio, low], [low, audio, high, master]]) {
    const {items, byId} = mediaCatalog(raw);
    assert.equal(items.length, 1);
    assert.equal(items[0].id, alone.id);
    for (const source of raw) assert.equal(byId.get(source.id), items[0]);
    assert.equal(items[0].url, master.url);
    assert.equal(items[0].poster, high.poster);
    const selected = downloadSource(items[0], {choice:"v-1-562-170363",qualityHeight:720});
    assert.equal(selected.item.url, master.url);
    assert.equal(selected.options.choice, "v-1-562-170363");
  }
  const other = {...master, id:"other", url:master.url.replace("1234567", "1234568"), poster:high.poster};
  const thirdParty = {...high, id:"external", url:high.url.replace("video.twimg.com", "video.twimg.com.example.test")};
  const storyboard = {...high, id:"storyboard", url:base+"storyboards/996x1170/stills.m3u8"};
  const alternate = {...high, id:"alternate", url:base+"video/new-profile/variant.m3u8"};
  const independent = mediaCatalog([master, high, other, thirdParty, storyboard, alternate]);
  assert.equal(independent.items.length, 3);
  assert.equal(independent.byId.has(storyboard.id), false);
  assert.equal(independent.byId.get(alternate.id), independent.byId.get(master.id));
  const legacy = [master, high].map(s => ({...s, url:s.url.replace("amplify_video/1234567/pl", "ext_tw_video/1234567/pu/pl")}));
  assert.equal(mediaCatalog(legacy).items.length, 1);
  assert.equal(mediaCatalog([master, ...legacy]).items.length, 2);
});

test("X renditions remain selectable without a master and retain current URL parameters", () => {
  const updated = {...low, id:"new-low", url:low.url.replace("tag=1","tag=2")};
  const [card] = mediaCatalog([updated, audio, low, high]).items;
  const choices = renditionChoices(card);
  assert.equal(card.url, high.url);
  assert.deepEqual(choices.map(q => q.label), ["996 × 1170 · avc1","480 × 562 · avc1","Audio · 128 kbps"]);
  assert.equal(downloadSource(card, {choice:"auto",qualityHeight:720}).item.url, updated.url);
  assert.equal(downloadSource(card, {choice:"auto",qualityHeight:144}).item.url, updated.url);
  const selected = downloadSource(card, {choice:choices[1].id});
  assert.equal(selected.options.choice, "auto");
  assert.equal(selected.item.url, updated.url);
  assert.equal(downloadSource(card, {choice:choices[2].id}).item.url, audio.url);
  const [withMaster] = mediaCatalog([master, updated, high]).items;
  assert.equal(downloadSource(withMaster, {choice:choices[1].id}).item.url, updated.url);
  assert.throws(() => downloadSource(card,{choice:"observed/missing"}), /quality has changed/);
});

test("download labels follow the chosen rendition and only use preview dimensions for fixed media", () => {
  const prefs = {format:"source", qualityHeight:720};
  const [adaptive] = mediaCatalog([{...master, height:360}, high, low]).items;
  const [observed] = mediaCatalog([high, low, audio]).items;
  const choices = [{height:1080}, {height:540}];
  assert.equal(downloadQuality(adaptive, prefs, undefined, 360), "");
  assert.equal(downloadQuality(adaptive, prefs, choices, 360), "540p");
  assert.equal(downloadQuality(adaptive, {...prefs, qualityHeight:0}, choices), "1080p");
  assert.equal(downloadQuality(adaptive, {...prefs, qualityHeight:360}, choices), "540p");
  assert.equal(downloadQuality(observed, prefs), "562p");
  assert.equal(downloadQuality(observed, {...prefs, format:"m4a"}), "Audio");
  const fixed = {kind:"hls"};
  assert.equal(downloadQuality(fixed, prefs, [{id:"source"}], 1080), "1080p");
  assert.equal(downloadQuality(fixed, prefs, [{id:"source"}]), "Original");
  assert.equal(downloadQuality({kind:"dash"}, prefs, [{audio:true}]), "Audio");
  assert.equal(downloadQuality({kind:"hls"}, prefs, [{bitrate:1500000}], 360), "1.5 Mbps");
  assert.equal(downloadQuality({kind:"file", height:1080}, prefs), "1080p");
});

test("the quality picker merges detected files with every master variant and preserves an explicit choice across rescans", async t => {
  const file = {id:"file", url:high.url.replace("/pl/", "/vid/").replace("large.m3u8", "large.mp4")};
  const content = ["#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=996x1170", high.url + "?tag=9",
    "#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=996x1170", high.url.replace("large", "lighter"),
    "#EXT-X-STREAM-INF:BANDWIDTH=170000,RESOLUTION=480x562", low.url, ""].join("\n");
  const fetcher = t.mock.method(globalThis, "fetch", async url => {
    const response = new Response(content);
    Object.defineProperty(response, "url", {value:url});
    return response;
  });
  const prefs = {format:"source",qualityHeight:360}, observed = mediaCatalog([high, low, file]).items[0];
  let state, resolveVariants;
  const loaded = new Promise(resolve => { resolveVariants = resolve; });
  const picker = createQualityPicker(next => {
    state = next;
    if (next.entries.some(q => q.id.startsWith("v-"))) resolveVariants();
  });
  picker.update(observed, prefs);
  const observedHigh = renditionChoices(observed).find(q => q.id.endsWith("large.m3u8"));
  picker.choose(observedHigh.id);
  assert.deepEqual(picker.downloadOptions(), {choice:observedHigh.id,qualityLabel:"1170p"});
  const card = mediaCatalog([master, high, low, file]).items[0];
  picker.update(card, prefs);
  picker.setVisible(true);
  await loaded;
  assert.deepEqual(fetcher.mock.calls.map(c => c.arguments[0]), [master.url, high.url + "?tag=9"]);
  assert.deepEqual(state.entries.filter(q => q.height).map(q => [q.height,q.bitrate]), [[1170,900000],[1170,700000],[1170,undefined],[562,170000]]);
  assert.deepEqual(picker.downloadOptions(), {choice:"v-0-1170-900000",qualityLabel:"1170p"});
  assert.equal(state.entries[0].label, "Automatic · 562p");
  picker.choose("v-1-1170-700000");
  picker.update({...card, title:"Updated page title"}, {...prefs,qualityHeight:480});
  assert.equal(fetcher.mock.callCount(), 2);
  assert.deepEqual(picker.downloadOptions(), {choice:"v-1-1170-700000",qualityLabel:"1170p"});
  assert.equal(downloadSource(card, {...picker.downloadOptions(),qualityHeight:360}).item.url, master.url);
  picker.choose("auto");
  assert.deepEqual(picker.downloadOptions(), {});
  const mp4 = state.entries.find(q => q.label.includes("MP4"));
  picker.choose(mp4.id);
  assert.equal(downloadSource(card, picker.downloadOptions()).item.url, file.url);
  picker.update(mediaCatalog([master, high, low]).items[0], prefs);
  assert.equal(state.entries.find(q => q.id === mp4.id).disabled, true);
  assert.throws(() => picker.downloadOptions(), /unavailable/);
  picker.choose("auto");
  assert.deepEqual(picker.downloadOptions(), {});
  assert.ok(availableQualities(observed,[{id:"source",live:true}]).every(q => q.live));
});

test("fixed files offer original video and audio exports and an unreadable master keeps its detected renditions selectable", async t => {
  const prefs = {format:"source",qualityHeight:360};
  let state, onError;
  const failed = new Promise(resolve => { onError = resolve; });
  const picker = createQualityPicker(next => { state = next; if (next.error) onError(); });
  const fetcher = t.mock.method(globalThis, "fetch", async () => { throw new Error("Playlist unavailable"); });
  picker.update({url:"https://example.test/movie.mp4",kind:"file",height:720}, prefs);
  picker.setVisible(true);
  assert.deepEqual(state.entries.map(q => q.label), ["720p · Original","Audio only · M4A", ...[128,192,320].map(n => "Audio only · MP3 · " + n + " kbps")]);
  picker.choose("export/mp3");
  assert.deepEqual(picker.downloadOptions(), {choice:"auto",format:"mp3",qualityLabel:"MP3",mp3Kbps:192});
  picker.choose("auto");
  assert.equal(fetcher.mock.callCount(), 0);
  const card = mediaCatalog([master, low]).items[0];
  picker.update(card, prefs);
  await failed;
  const detected = state.entries.find(q => q.height === 562);
  picker.choose(detected.id);
  assert.equal(downloadSource(card, picker.downloadOptions()).item.url, low.url);
  assert.deepEqual(picker.downloadOptions(), {choice:detected.id,qualityLabel:"562p"});
});

function storage() {
  const data = {};
  return {
    async get(keys) {
      return structuredClone(Object.fromEntries([].concat(keys).filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]])));
    },
    async set(update) { Object.assign(data, structuredClone(update)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; }
  };
}

test("detected sources, selection and pasted batches keep all entries and associate artwork with its source document", async t => {
  const root = "chrome-extension://test/", events = {};
  const event = name => ({addListener(listener) { events[name] = listener; }});
  const local = storage(), session = storage(), page = {id: 3, url: "https://example.test/gallery"};
  let target, badge;
  globalThis.chrome = {
    runtime: {id: "test", getURL: path => root + path, getContexts: async () => [], onInstalled: event("install"), onMessage: event("message")},
    storage: {local, session, onChanged: event("store")}, downloads: {onChanged: event("download"), download: () => new Promise(() => {})},
    tabs: {onRemoved: event("removed"), get: async () => page, async sendMessage(id, message, frame) {
      target = {id, message, frame};
      return {pictures: ["javascript:invalid", "data:text/html,invalid", "https://example.test/still.jpg"]};
    }},
    action: {setBadgeText: async ({text}) => { badge = text; }}, contextMenus: {onClicked: event("menu")}, commands: {onCommand: event("key")},
    webNavigation: {onCommitted: event("committed"), onHistoryStateUpdated: event("history")}, webRequest: {onHeadersReceived: event("headers")}
  };
  t.after(() => { delete globalThis.chrome; });
  await local.set({preferences: {maxConcurrent: 1}});
  await import("../extension/background.js");
  const panel = {id: "test", url: root + "panel.html"};
  const document = {id: "test", tab: page, url: page.url, documentId: "source-document", frameId: 0};
  async function send(message, sender = panel) {
    const result = await new Promise(done => events.message({tabId: page.id, ...message}, sender, done));
    assert.equal(result.ok, true, result.error);
    return result.data;
  }
  const items = Array.from({length: 151}, (_, i) => ({url: "https://example.test/movie-" + i + ".mp4", poster: "https://example.test/poster-" + i + ".jpg"}));
  await send({type: "DISCOVER", items}, document);
  const catalog = await send({type: "LIST"});
  assert.equal(catalog.length, items.length);
  assert.equal(catalog.at(-1).poster, items[0].poster);
  assert.deepEqual(await send({type: "PREVIEW_ART", itemId: catalog[0].id}), ["https://example.test/still.jpg"]);
  assert.deepEqual(target, {id: page.id, message: {type: "PREVIEW_ART", url: items.at(-1).url, soleStream: false}, frame: {documentId: "source-document"}});
  await send({type: "DISCOVER", items: [{url:"https://example.test/first.m3u8"}]}, document);
  const [stream] = await send({type:"LIST"});
  await send({type:"PREVIEW_ART", itemId:stream.id});
  assert.equal(target.message.soleStream, true);
  await send({type: "DISCOVER", items: [{url:"https://example.test/other.mpd"}]}, document);
  await send({type:"PREVIEW_ART", itemId:stream.id});
  assert.equal(target.message.soleStream, false);
  const selected = await send({type: "BATCH", ids: catalog.map(i => i.id)});
  assert.equal(new Set(selected).size, 151);
  const pasted = Array.from({length: 138}, (_, i) => "https://example.test/paste-" + i + ".mp4");
  const manual = await send({type: "MANUAL", urls: [...pasted, pasted[0]].join("\n")});
  assert.equal(new Set(manual).size, pasted.length);
  const {jobs} = await local.get("jobs");
  assert.equal(jobs.length, items.length + pasted.length);
  assert.equal(normalizeSettings({maxConcurrent: 9}).maxConcurrent, 9);
  assert.equal(normalizeSettings({}).historyLimit, 0);
  assert.equal(normalizeSettings({historyLimit: 40}).historyLimit, 40);

  const countBefore = (await send({type:"LIST"})).length;
  await send({type:"DISCOVER", items:[high]}, document);
  const [beforeMaster] = await send({type:"LIST"});
  await send({type:"DISCOVER", items:[master]}, document);
  const cards = await send({type:"LIST"});
  assert.equal(cards.length, countBefore + 1);
  assert.equal(badge, String(cards.length));
  assert.equal(cards[0].id, beforeMaster.id);
  assert.equal(cards[0].url, master.url);
  const raw = (await session.get("media:3"))["media:3"].items.filter(i => i.url === high.url || i.url === master.url);
  const batch = await send({type:"BATCH", ids:[...raw.map(i => i.id), cards[0].id]});
  assert.equal(batch.length, 1);
  const key = "recipe:" + batch[0];
  assert.equal((await session.get(key))[key].item.url, master.url);
  const batchChoices = [{id:cards[0].id,choice:"v-0-1170-900000",qualityLabel:"1170p"}, {id:stream.id,choice:"auto",format:"mp3",qualityLabel:"MP3"}];
  const queued = await send({type:"BATCH", ids:[cards[0].id,stream.id], qualities:batchChoices});
  for (const [i,id] of queued.entries()) {
    const saved = (await session.get("recipe:" + id))["recipe:" + id];
    assert.equal(saved.options.choice, batchChoices[i].choice);
    assert.equal(saved.options.qualityLabel, batchChoices[i].qualityLabel);
    assert.equal(saved.options.format, batchChoices[i].format || "source");
  }

  const [one] = await send({type:"MANUAL", urls:xVariant + "," + xMaster});
  const recipe = "recipe:" + one;
  assert.equal((await session.get(recipe))[recipe].item.url, xMaster);
  assert.deepEqual(await send({type:"MANUAL", urls:xMaster + "\n" + xVariant}), [one]);
  assert.deepEqual(await send({type:"MANUAL", urls:xVariant}), [one]);
  const normal = "https://example.test/comma,part.mp4?signature=a,b";
  const init = xVideo + "vid/avc1/0/0/996x1170/TAv9Pbx3kzKQ5Icu.mp4";
  const mixed = await send({type:"MANUAL", urls:[xMaster,xVariant,init,normal].join(", ")});
  assert.equal(mixed.length, 2);
  assert.equal((await session.get("recipe:" + mixed[1]))["recipe:" + mixed[1]].item.url, normal);
  const differentOutput = await send({type:"MANUAL", urls:xMaster, options:{format:"mp3"}});
  assert.notEqual(differentOutput[0], one);

  const watchId = "ox9A-v_QAbA", watchDoc = "watch-document";
  page.url = "https://www.youtube.com/watch?v=" + watchId;
  const cdn = "https://manifest.googlevideo.com/api/manifest/";
  const sender = {...document,url:page.url,documentId:watchDoc};
  events.committed({tabId:page.id,frameId:0,documentId:watchDoc,url:page.url,timeStamp:Date.now()});
  await send({type:"DISCOVER",items:[
    {url:cdn + "hls_variant/id/a31f40faffd001b0/source/youtube/file/index.m3u8"},
    {url:cdn + "hls_playlist/id/a31f40faffd001b0/itag/313/source/youtube/file/index.m3u8"},
    {url:"https://www.youtube.com/s/search/audio/open.mp3"}
  ]},sender);
  chrome.scripting = {async executeScript(request) {
    assert.deepEqual(request.target, {tabId:page.id,documentIds:[watchDoc]});
    assert.deepEqual(request.args,[watchId,null,true]);
    return [{result:{items:[{url:"https://rr1.googlevideo.com/videoplayback?itag=18&id=o-public",mime:"video/mp4",title:"Badminton",height:360}],adaptive:null}}];
  }};
  await send({type:"YOUTUBE_MEDIA"},sender);
  const youtube = await send({type:"LIST"});
  assert.equal(youtube.length,1);
  assert.equal(youtube[0].pagePreviewId,watchId);
  assert.equal(youtube[0].title,"Badminton");
  assert.equal(badge,"1");
});
