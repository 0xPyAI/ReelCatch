import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {mediaCatalog} from "../extension/catalog.js";

const site = "https://tube.example";
const page = site + "/videos/main-clip-42";

// Runs the page scanner over plain element stand-ins. Each one names its source list in data-sources
// and may sit inside a link, as the tiles of a thumbnail grid do.
async function scanPage(elements) {
  const messages = [];
  const nodes = elements.map(({sources, link, linkType, anchor}) => {
    if (anchor) return {localName:"a", getAttribute:name => name === "href" ? anchor : null, hasAttribute:() => false,
      querySelector:() => null, matches:() => false, parentElement:null};
    const parent = link === undefined ? null : {closest:selector => selector === "a[href]" ?
      {getAttribute:name => name === "href" ? link : name === "type" ? linkType || null : null} : null};
    return {localName:"div", matches:() => false, parentElement:parent,
      getAttribute:name => name === "data-sources" ? JSON.stringify(sources.map(src => ({src, type:"video/mp4"}))) : null};
  });
  const document = {baseURI:page + "#from-search", title:"Main clip", isConnected:true, readyState:"complete",
    addEventListener() {}, querySelector:() => null,
    querySelectorAll:selector => selector === "*" || selector.includes("[data-sources]") ? nodes : []};
  const context = {document, location:new URL(document.baseURI), URL, Node:{ELEMENT_NODE:1}, customElements:null,
    window:{addEventListener() {}}, MutationObserver:class { observe() {} }, performance:{getEntriesByType:() => []},
    setTimeout:() => 1, clearTimeout() {}, chrome:{runtime:{sendMessage:async message => messages.push(message), onMessage:{addListener() {}}}}};
  const scanner = await readFile(new URL("../extension/scan.js", import.meta.url), "utf8");
  runInNewContext(scanner, context);
  await runInNewContext('globalThis[Symbol.for("reelcatch.mediaScanner")]()', context);
  const items = JSON.parse(JSON.stringify(messages.flatMap(message => message.items || [])));
  return new Map(items.map(item => [item.url, item]));
}

test("a clip named inside a tile that links to another page of the site is marked as that page's hover preview", async () => {
  const preview = n => "https://thumbs.example-cdn.net/xc/" + n + "/heat-preview/big-720.mp4";
  const items = await scanPage([
    {sources:[preview("a1")], link:"/videos/other-clip-a1#related"},
    {sources:[preview("b2")], link:"https://www.tube.example/videos/other-clip-b2"},
    {sources:[site + "/media/trailer.mp4"]},
    // A link back to this page, a link to another site and a link to a media file are not tiles of other pages.
    {sources:[site + "/media/same-page.mp4"], link:"/videos/main-clip-42#comments"},
    {sources:[site + "/media/elsewhere.mp4"], link:"https://partner.example/videos/promo"},
    {sources:[site + "/media/inside-download-link.mp4"], link:"/files/full.mp4"},
    {anchor:site + "/files/direct.mp4"},
  ]);
  assert.equal(items.get(preview("a1")).thumbnailPreview, true);
  assert.equal(items.get(preview("b2")).thumbnailPreview, true);
  for (const own of ["/media/trailer.mp4", "/media/same-page.mp4", "/media/elsewhere.mp4", "/media/inside-download-link.mp4", "/files/direct.mp4"]) {
    assert.ok(items.has(site + own), own);
    assert.equal(items.get(site + own).thumbnailPreview, undefined, own);
  }
});

test("an address that one element outside the tiles also names stays media of this page", async () => {
  const shared = site + "/media/shared.mp4";
  for (const order of [[true, false], [false, true]]) {
    const items = await scanPage(order.map(inTile => inTile ? {sources:[shared], link:"/videos/other-clip"} : {sources:[shared]}));
    assert.notEqual(items.get(shared).thumbnailPreview, true);
  }
});

test("a hover clip that its tile removes before the next scan is still read as a preview", async () => {
  const messages = [], listeners = {};
  const clip = "https://thumbs.example-cdn.net/xc/d4/heat-preview/big-720.mp4";
  const link = {getAttribute:name => name === "href" ? "/videos/other-clip-d4" : null};
  const video = {localName:"video", currentSrc:clip, readyState:0, children:[], isConnected:false, videoWidth:0, videoHeight:0,
    parentElement:{closest:selector => selector === "a[href]" ? link : null}, closest:() => null, matches:() => false, getAttribute:() => null};
  const document = {baseURI:page, title:"Main clip", isConnected:true, readyState:"complete", querySelector:() => null, querySelectorAll:() => [],
    addEventListener(type, listener) { listeners[type] = listener; }};
  const context = {document, location:new URL(page), URL, Node:{ELEMENT_NODE:1}, customElements:null,
    window:{addEventListener() {}}, MutationObserver:class { observe() {} }, performance:{getEntriesByType:() => []},
    setTimeout:() => 1, clearTimeout() {}, chrome:{runtime:{sendMessage:async message => messages.push(message), onMessage:{addListener() {}}}}};
  runInNewContext(await readFile(new URL("../extension/scan.js", import.meta.url), "utf8"), context);
  listeners.loadstart({target:video, type:"loadstart"});
  await runInNewContext('globalThis[Symbol.for("reelcatch.mediaScanner")]()', context);
  const sent = messages.flatMap(message => message.items || []).find(item => item.url === clip);
  assert.equal(sent?.thumbnailPreview, true);
});

test("hover previews give way to the page's own video and stay listed on a page that has nothing else", () => {
  const preview = n => ({id:"preview-" + n, kind:"file", ext:"mp4", mediaType:"video", frame:"doc", thumbnailPreview:true,
    url:"https://thumbs.example-cdn.net/xc/" + n + "/heat-preview/big-720.mp4"});
  const master = {id:"master", kind:"hls", ext:"m3u8", mediaType:"stream", frame:"doc", url:"https://video.example-cdn.net/wm/42/_TPL_.mp4.m3u8"};
  const previews = ["a1", "b2", "c3"].map(preview);
  for (const items of [[master, ...previews], [...previews, master]]) {
    const catalog = mediaCatalog(items, page, "doc");
    assert.deepEqual(catalog.items.map(card => card.id), ["master"]);
    assert.equal(catalog.byId.has("preview-a1"), false);
  }
  // A grid page without a video of its own still lists the clips it shows.
  assert.equal(mediaCatalog(previews, site + "/search?q=clip", "doc").items.length, 3);
  // A clip that the page's own player also names is not hidden.
  const shared = {...previews[0], thumbnailPreview:undefined};
  assert.deepEqual(mediaCatalog([master, shared, previews[1]], page, "doc").items.map(card => card.id).sort(), ["master", "preview-a1"]);
});

test("the worker keeps the page's preview mark through network sightings and clears it when the page says so", async () => {
  const events = {};
  const event = name => ({addListener(fn) { events[name] = fn; }});
  const values = {};
  const session = {
    async get(key) { return Object.hasOwn(values, key) ? {[key]:structuredClone(values[key])} : {}; },
    async set(changes) { Object.assign(values, structuredClone(changes)); }
  };
  const local = {async get() { return {}; }, async set() {}};
  globalThis.chrome = {
    runtime:{id:"reelcatch-test", getURL:path => "chrome-extension://reelcatch-test/" + path, getContexts:async () => [],
      onInstalled:event("install"), onMessage:event("message")},
    storage:{local, session, onChanged:event("storage")}, action:{setBadgeText:async () => {}},
    commands:{onCommand:event("command")}, tabs:{onRemoved:event("remove")}, webRequest:{onHeadersReceived:event("headers")},
    webNavigation:{onCommitted:event("navigate"), onHistoryStateUpdated:event("history"), getFrame:async () => null},
    downloads:{onChanged:event("download")}, contextMenus:{onClicked:event("menu")}
  };
  try {
    await import("../extension/background.js");
    const clip = "https://thumbs.example-cdn.net/xc/a1/heat-preview/big-720.mp4";
    const sender = {id:"reelcatch-test", tab:{id:9, url:page}, frameId:0, url:page};
    const discover = items => new Promise(done => events.message({type:"DISCOVER", items}, sender, done));
    const stored = async () => (await session.get("media:9"))["media:9"].items.find(item => item.url === clip);
    assert.equal((await discover([{url:clip, mime:"video/mp4", thumbnailPreview:true}])).ok, true);
    assert.equal((await stored()).thumbnailPreview, true);
    // A media element reads the clip when the person points at its tile. The response alone keeps the mark.
    events.headers({tabId:9, frameId:0, type:"media", method:"GET", statusCode:200, url:clip, timeStamp:Date.now(),
      responseHeaders:[{name:"Content-Type", value:"video/mp4"}, {name:"Content-Length", value:"2400000"}]});
    await discover([]);
    assert.equal((await stored()).thumbnailPreview, true);
    await discover([{url:clip, mime:"video/mp4", thumbnailPreview:false}]);
    assert.equal((await stored()).thumbnailPreview, undefined);
    // Only a true or false value from the page counts.
    await discover([{url:clip, mime:"video/mp4", thumbnailPreview:"yes"}]);
    assert.equal((await stored()).thumbnailPreview, undefined);
  } finally {
    delete globalThis.chrome;
  }
});
