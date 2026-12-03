import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {mediaCatalog, watchedCard} from "../extension/catalog.js";
import {scanFacts} from "../extension/diagnostics.js";

const page = "https://videos.example/watch/42";
const file = (id, url, frame = "doc") => ({id, url, kind:"file", ext:"mp4", mediaType:"video", frame});
const stream = (id, url, frame = "doc") => ({id, url, kind:"hls", ext:"m3u8", mediaType:"stream", frame});
const watching = (seen, frame = "doc") => ({0:{player:true, frame, watching:{src:"", stream:false, started:true, area:640 * 360, duration:0, ...seen}}});

test("a player that reads a file directly names the watched card, also when the file is a quality of a card", () => {
  const main = file("main", "https://cdn.example/main-720.mp4"), ad = file("ad", "https://ads.example/spot.mp4");
  const cards = mediaCatalog([ad, main], page, "doc").items;
  assert.equal(watchedCard(cards, watching({src:main.url})).id, "main");
  const listed = {...file("list", "https://cdn.example/main-1080.mp4"), declaredSources:[
    {id:"a", url:"https://cdn.example/main-1080.mp4", kind:"file", height:1080}, {id:"b", url:"https://cdn.example/main-480.mp4", kind:"file", height:480}]};
  const grouped = mediaCatalog([ad, listed], page, "doc").items;
  assert.equal(watchedCard(grouped, watching({src:"https://cdn.example/main-480.mp4"})).id, "list");
  // A player whose file the catalog does not hold names no card.
  assert.equal(watchedCard(cards, watching({src:"https://cdn.example/other.mp4"})), null);
});

test("a streaming player owns the first playlist that its own frame read", () => {
  // The catalog lists the newest observation first. The master playlist arrived before the quality playlist.
  const master = stream("master", "https://cdn.example/v/42/_TPL_.mp4.m3u8"), quality = stream("quality", "https://cdn.example/v/42/1080.mp4.m3u8");
  const packaged = file("packaged", "https://cdn.example/v/42/packaged.mp4"), embed = stream("embed", "https://player.example/other.m3u8", "frame-doc");
  const cards = mediaCatalog([embed, packaged, quality, master], page, "doc").items;
  assert.equal(watchedCard(cards, watching({stream:true})).id, "master");
  // The same player in another frame owns that frame's playlist.
  assert.equal(watchedCard(cards, watching({stream:true}, "frame-doc")).id, "embed");
  // A frame without a playlist and with one file that its script fetched owns that file.
  const fetched = {...file("pieces", "https://cdn.example/feed.mp4", "feed"), fetched:true};
  assert.equal(watchedCard(mediaCatalog([fetched], page, "doc").items, watching({stream:true}, "feed")).id, "pieces");
});

test("the largest playing player wins, a short clip that plays weighs less, and no player names no card", () => {
  const main = file("main", "https://cdn.example/main.mp4"), ad = file("ad", "https://ads.example/spot.mp4", "ad-frame");
  const cards = mediaCatalog([ad, main], page, "doc").items;
  const frames = {
    0:{frame:"doc", watching:{src:main.url, stream:false, started:false, area:800 * 450, duration:1200}},
    3:{frame:"ad-frame", watching:{src:ad.url, stream:false, started:true, area:800 * 450, duration:20}},
  };
  assert.equal(watchedCard(cards, frames).id, "main");
  frames[3].watching.duration = 600;
  assert.equal(watchedCard(cards, frames).id, "ad");
  assert.equal(watchedCard(cards, {0:{player:false, frame:"doc"}}), null);
  assert.equal(watchedCard(cards, undefined), null);
  // As in IDM, a player that the person clicked or focused comes before a larger player that plays.
  frames[0].watching = {...frames[0].watching, area:480 * 270, inUse:true};
  assert.equal(watchedCard(cards, frames).id, "main");
});

test("the scan keeps only a well-formed report of the watched player", () => {
  const facts = scanFacts({player:true, watching:{src:"javascript:alert(1)", stream:"yes", started:true, area:-5, duration:12.6, extra:1}});
  assert.deepEqual(facts.watching, {src:"", stream:false, inUse:false, started:true, area:0, duration:13});
  assert.equal(scanFacts({player:true}).watching, undefined);
  assert.equal(scanFacts({watching:{src:"https://cdn.example/a.mp4", area:1000}}).watching.src, "https://cdn.example/a.mp4");
});

// Runs the page scanner over stand-in players at fixed places on the page and returns its report of the watched player.
async function scanPlayers(players, {press, focused} = {}) {
  const messages = [], listeners = {};
  const document = {baseURI:page, title:"Watch", isConnected:true, readyState:"complete", activeElement:focused, querySelector:() => null,
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    querySelectorAll:selector => selector === "video" || selector === "video, audio" ? players : []};
  const context = {document, location:new URL(page), URL, Node:{ELEMENT_NODE:1}, customElements:null, scrollX:0, scrollY:100,
    getComputedStyle:element => ({visibility:element.hiddenStyle ? "hidden" : "visible"}),
    window:{addEventListener() {}}, MutationObserver:class { observe() {} }, performance:{getEntriesByType:() => []},
    setTimeout:() => 1, clearTimeout() {}, chrome:{runtime:{sendMessage:async message => messages.push(message), onMessage:{addListener() {}}}}};
  runInNewContext(await readFile(new URL("../extension/scan.js", import.meta.url), "utf8"), context);
  for (const listener of press ? listeners.pointerdown : []) listener({...press, composedPath:() => []});
  await runInNewContext('globalThis[Symbol.for("reelcatch.mediaScanner")]()', context);
  return JSON.parse(JSON.stringify(messages.find(message => message.facts)?.facts.watching ?? null));
}

// A stand-in player. Its box is in viewport coordinates; the stand-in page is scrolled down by 100 pixels.
const video = (src, left, top, width, height, extra = {}) => ({localName:"video", currentSrc:src, readyState:4, paused:false, currentTime:3,
  duration:600, children:[], videoWidth:width, videoHeight:height, getAttribute:name => name === "src" ? src : null, matches:() => false,
  closest:() => null, parentElement:{closest:() => null},
  getBoundingClientRect:() => ({left, top, width, height, right:left + width, bottom:top + height}), ...extra});

test("the page scan reports the largest player and leaves out small, hidden, moved and tile players", async () => {
  const link = {getAttribute:name => name === "href" ? "/watch/77" : null};
  const players = [
    // A large player that a script asked to play before it had a source.
    video("", 0, 0, 1280, 720, {readyState:0, currentTime:0}),
    video("https://cdn.example/small.mp4", 0, 0, 160, 90),
    video("https://cdn.example/tile.mp4", 0, 0, 900, 500, {parentElement:{closest:selector => selector === "a[href]" ? link : null}}),
    video("https://cdn.example/hidden.mp4", 0, 0, 1000, 560, {hiddenStyle:true}),
    video("https://cdn.example/moved.mp4", -3000, -3000, 1000, 560),
    video("blob:https://videos.example/0f1e", 40, 60, 854, 480),
    video("https://cdn.example/paused.mp4", 40, 600, 640, 360, {paused:true, currentTime:0}),
  ];
  assert.deepEqual(await scanPlayers(players), {src:"", stream:true, area:854 * 480, inUse:false, started:true, duration:600});
});

test("as in IDM, the player that the person pressed or focused is the watched player", async () => {
  const main = video("blob:https://videos.example/0f1e", 40, 60, 854, 480);
  const side = video("https://cdn.example/side.mp4", 920, 60, 320, 180, {paused:true, currentTime:0});
  // The press is in viewport coordinates. The scan compares it with the page position of each player.
  const pressed = await scanPlayers([main, side], {press:{clientX:1000, clientY:120}});
  assert.equal(pressed.src, "https://cdn.example/side.mp4");
  assert.equal(pressed.inUse, true);
  assert.equal((await scanPlayers([main, side], {focused:side})).src, "https://cdn.example/side.mp4");
  // A press outside every player changes nothing.
  assert.equal((await scanPlayers([main, side], {press:{clientX:5, clientY:5}})).stream, true);
});
