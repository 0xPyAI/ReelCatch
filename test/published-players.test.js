import assert from "node:assert/strict";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {publishedPlayerSources} from "../extension/published-players.js";

const base = "https://watch.example/pages/episode";
function element(type, options = {}) {
  const names = new Set([type, ...(options.classes || [])]);
  return {
    id:options.id || "", shadowRoot:options.shadowRoot, isConnected:options.connected !== false, hidden:!!options.hidden, mediaKeys:options.mediaKeys,
    closest:() => null, classList:{contains:name => names.has(name)}, getAttribute:name => options[name] || null,
    matches:selector => selector.split(",").some(s => names.has(s.trim().replace(/^\./, ""))),
    querySelectorAll:() => options.children || [],
    getBoundingClientRect:() => ({width:options.width ?? 640, height:360}),
  };
}
function scopeFor(roots) {
  return {getElementById:id => roots.find(el => el.id === id) || null,
    querySelectorAll:selector => selector === "*" ? roots : roots.filter(el => el.matches(selector))};
}
function read(roots, globals = {}, ids) {
  const window = {getComputedStyle:() => ({display:"block", visibility:"visible", opacity:"1"}), ...globals};
  const document = {baseURI:base, ...scopeFor(roots)};
  // The browser serializes the function. It cannot use module-scoped helpers.
  return JSON.parse(JSON.stringify(runInNewContext("(" + publishedPlayerSources.toString() + ")(ids)", {document, window, URL, ids})));
}

test("JW returns only the current item of a verified visible instance, including selectable sources and captions", () => {
  const player = element("jwplayer"), hidden = element("jwplayer", {hidden:true}), lookalike = element("jwplayer");
  const requested = [];
  const item = {
    title:"Lesson 2", image:"/image.jpg", sources:[
      {file:"../original?id=2", type:"mp4", label:"1920x1080", default:true},
      {file:"//streams.example/index.m3u8", type:"hls"},
      {file:"../original?id=2", type:"mp4"},
      {file:"/drm.mpd", drm:{widevine:{}}},
      {file:"/seg-00032.mp4", type:"video/mp4"},
      {file:"/part.ts", type:"video/mp4"},
      {file:"/sensitive.mp4", get headers() { throw new Error("Header configuration must not be read."); }},
      {file:"https://user:pass@cdn.example/secret.mp4"},
    ],
    tracks:[{kind:"captions",file:"captions.vtt",srclang:"en",label:"English",default:true},
      {file:"/sprite.vtt",kind:"thumbnails"}, {kind:"subtitles",file:"data:text/plain,none"}],
  };
  const instances = [{getContainer:() => hidden, getPlaylistItem:() => {throw new Error("hidden");}},
    {getContainer:() => player, getPlaylistItem:(...args) => { requested.push(args); return item; }}];
  let indices = [];
  const jwplayer = index => { indices.push(index); return instances[index] || {registerPlugin(){}}; };
  const result = read([player, lookalike, hidden], {jwplayer});
  assert.deepEqual(indices, [0,1,2]);
  assert.deepEqual(requested, [[]]);
  assert.deepEqual(result, [{player:"jwplayer", title:"Lesson 2",poster:"https://watch.example/image.jpg",
    sources:[{src:"https://watch.example/original?id=2",mime:"video/mp4",width:1920,height:1080},
      {src:"https://streams.example/index.m3u8",mime:"application/vnd.apple.mpegurl"}],
    captions:[{url:"https://watch.example/pages/captions.vtt",language:"en",label:"English",default:true}]}]);
});

test("Video.js uses the existing instance getter and keeps sources and tracks attached to their own player", () => {
  const a = element("video-js"), b = element("video-js"), orphan = element("video-js"), dead = element("video-js");
  const queried = [], forbidden = [];
  function videojs() { forbidden.push("setup"); }
  const liveA = {el:() => a, currentSources:() => [
    {src:"/stream",type:"application/dash+xml"},{src:"/720.webm",type:"video/webm",res:"720"},
    {src:"/private.mp4",withCredentials:true},{src:"/encrypted.mp4",keySystems:{"com.example":{}}},
    {src:"/other.mp4?startByte=10&endByte=20"},{src:"/watch",type:"video/youtube"}],
    poster:() => "/a.jpg", getMedia:() => ({title:"First", textTracks:[{src:"/a.vtt",kind:"subtitles",language:"fr",label:"French"}]})};
  const liveB = {el:() => b, currentSources:() => ["/other.mp4"], remoteTextTrackEls:() => ({
    length:2,0:{src:"/b.vtt",kind:"captions",srclang:"es"},1:{src:"/c.vtt",kind:"chapters"}})};
  videojs.getPlayer = el => { queried.push(el); return el === a ? liveA : el === b ? liveB : el === dead ?
    {el:() => dead,isDisposed:() => true,currentSources:() => {forbidden.push("disposed");}} : liveA; };
  const groups = read([a,b,orphan,dead], {videojs});
  assert.deepEqual(queried,[a,b,orphan,dead]); assert.deepEqual(forbidden, []);
  assert.deepEqual(groups.map(g => g.sources), [
    [{src:"https://watch.example/stream",mime:"application/dash+xml"},{src:"https://watch.example/720.webm",mime:"video/webm",height:720}],
    [{src:"https://watch.example/other.mp4",mime:"video/mp4"}]]);
  assert.deepEqual(groups.map(g => g.captions[0].language), ["fr","es"]);
  assert.equal(groups[0].title,"First");
});

test("disconnected, invisible, encrypted and ad-mode players disclose no sources and broken players do not block others", () => {
  const ad = element("video-js"), blocked = element("video-js", {children:[{mediaKeys:{}}]});
  const invisible = element("video-js", {width:0}), removed = element("jwplayer", {connected:false});
  const adClass = element("jwplayer", {classes:["jw-flag-ads"]}), broken = element("video-js"), good = element("video-js");
  let jwLookups = 0;
  const reads = [];
  const videojs = {getPlayer:el => ({
    el:() => el, ads:{isInAdMode:() => el === ad},
    currentSources:() => { reads.push(el); if (el === broken) throw new Error("changing source"); return [{src:"/ok.mp4"}]; },
  })};
  const groups = read([removed,invisible,adClass,blocked,ad,broken,good], {jwplayer:() => {jwLookups++;}, videojs});
  assert.equal(jwLookups,0);
  assert.deepEqual(reads, [broken,good]);
  assert.equal(groups.length,1);
  assert.equal(groups[0].sources[0].src,"https://watch.example/ok.mp4");
});

test("Brightcove metadata and exact supplied protocol pairs preserve the canonical clip and distinct media URLs", () => {
  const el = element("video-js", {"aria-label":"Video Player"});
  const rows = [
    {src:"http://media.example/hls?id=2",type:"hls"}, {src:"https://media.example/hls?id=2",type:"hls"},
    {src:"https://media.example/manifest.mpd"}, {src:"http://media.example/manifest.mpd"},
    {src:"http://media.example/720.mp4",height:720}, {src:"https://media.example/720.mp4"},
    {src:"http://media.example/other.mp4"}, {src:"http://media.example/hls?id=3",type:"hls"},
    {src:"https://media.example/other.mp4?edition=1"},
  ];
  const videojs = {getPlayer:() => ({el:() => el, currentSources:() => rows, getMedia:() => ({}),
    mediainfo:{name:"yachats",poster:"https://media.example/cover.jpg", privateField:"unused"}})};
  const [group] = read([el], {videojs});
  assert.equal(group.title,"yachats");
  assert.equal(group.poster,"https://media.example/cover.jpg");
  assert.equal(group.sources.find(s => s.src.endsWith("/720.mp4")).height,720);
  assert.deepEqual(group.sources.map(s => s.src), [
    "https://media.example/hls?id=2", "https://media.example/manifest.mpd", "https://media.example/720.mp4",
    "http://media.example/other.mp4", "http://media.example/hls?id=3", "https://media.example/other.mp4?edition=1",
  ]);
  assert.ok(!JSON.stringify(group).includes("unused"));
});

test("large pages expose later players; an ID batch reads current media only on its matching instances", () => {
  const jw = Array.from({length:145}, (_, i) => element("jwplayer", {id:"jw-" + i}));
  const video = Array.from({length:122}, (_, i) => element("video-js", {id:"vjs-" + i}));
  const reads = [], indexes = [];
  function rows(el) { reads.push(el.id); return [{src:"/" + el.id + ".mp4"}]; }
  const registry = jw.map(el => ({getContainer:() => el, getPlaylistItem:() => ({sources:rows(el)})}));
  const apis = {jwplayer:i => { indexes.push(i); return registry[i]; },
    videojs:{getPlayer:el => ({el:() => el, currentSources:() => rows(el)})}};
  const roots = [...jw, ...video];
  assert.equal(read(roots, apis).length,roots.length);
  assert.equal(new Set(reads).size,267);
  reads.length = 0;
  indexes.length = 0;
  const groups = read(roots, apis, ["vjs-121","jw-144","jw-144","missing"]);
  assert.deepEqual(reads, ["jw-144","vjs-121"]);
  assert.deepEqual(groups.map(g => g.sources[0].src), ["https://watch.example/jw-144.mp4","https://watch.example/vjs-121.mp4"]);
  assert.equal(indexes.at(-1),144);
  assert.ok(indexes.every(Number.isInteger));
  reads.length = 0;
  indexes.length = 0;
  assert.deepEqual(read(roots, apis, []), []);
  assert.deepEqual(reads, []);
  assert.deepEqual(indexes, []);
});

test("scoped IDs can identify a player in an open shadow root and skip unrelated light DOM instances", () => {
  const inner = element("video-js",{id:"inner"}), unrelated = element("video-js",{id:"unrelated"});
  const host = element("player-host",{id:"host",shadowRoot:scopeFor([inner])});
  const gets = [], videojs = {getPlayer:el => { gets.push(el.id); return {el:() => el,currentSources:() => ["/inner.webm"]}; }};
  assert.deepEqual(read([host,unrelated], {videojs}, ["inner"]).map(g => g.sources[0].src), ["https://watch.example/inner.webm"]);
  assert.deepEqual(gets, ["inner"]);
});

test("repeated JW registry handles stop lookup even when an unmatched JW container remains", () => {
  const a = element("jwplayer",{id:"a"}), b = element("jwplayer",{id:"b"});
  const calls = [], api = {getContainer:() => a, getPlaylistItem:() => ({file:"/a.mp4"})};
  assert.deepEqual(read([a,b], {jwplayer:i => { calls.push(i); return api; }}, ["b"]), []);
  assert.deepEqual(calls, [0,1]);
});
