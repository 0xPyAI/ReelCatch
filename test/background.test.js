import assert from "node:assert/strict";
import { test } from "node:test";

test("main-frame response metadata and early transfer updates survive worker event ordering", async t => {
  const events = {};
  const event = name => ({addListener(fn) { events[name] = fn; }});
  let savedCatalog;
  const catalogReady = new Promise(resolve => { savedCatalog = resolve; });
  function area(onSet = () => {}) {
    const values = {};
    return {
      async get(key) { return Object.hasOwn(values, key) ? {[key]: structuredClone(values[key])} : {}; },
      async set(changes) { Object.assign(values, structuredClone(changes)); onSet(changes); }
    };
  }
  const root = "chrome-extension://reelcatch-test/";
  const local = area(), session = area(changes => savedCatalog(changes["media:7"]));
  globalThis.chrome = {
    runtime: {id: "reelcatch-test", getURL: path => root + path, getContexts: async () => [],
      onInstalled: event("install"), onMessage: event("message")},
    storage: {local, session, onChanged: event("storage")}, action: {setBadgeText: async () => {}},
    commands: {onCommand: event("command")},
    tabs: {onRemoved: event("remove")}, webRequest: {onHeadersReceived: event("headers")},
    webNavigation: {onCommitted: event("navigate"), onHistoryStateUpdated: event("history"),
      getFrame: async () => ({documentId:"embedded-document"})},
    downloads: {onChanged: event("download")}, contextMenus: {onClicked: event("menu")}
  };
  try {
    await import("../extension/background.js");
    const url = "https://example.test/asset/42", documentId = "document";
    events.headers({tabId: 7, type: "main_frame", method: "GET", statusCode: 200, url, responseHeaders: [
      {name: "Content-Type", value: "video/webm"}, {name: "Content-Length", value: "4242"}
    ]});
    events.navigate({tabId: 7, frameId: 0, documentId, url, timeStamp: Date.now()});
    const state = await catalogReady;
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].bytes, 4242);
    assert.equal(state.items[0].ext, "webm");

    // Firefox identifies the current frame document without a documentLifecycle field.
    const embedded = "https://example.test/embed.mp4";
    const discovery = await new Promise(resolve => events.message(
      {type:"DISCOVER", items:[{url:embedded}]},
      {id:chrome.runtime.id, tab:{id:7}, frameId:4, documentId:"embedded-document", url:"https://example.test/player"}, resolve
    ));
    assert.equal(discovery.ok, true);
    assert.ok((await session.get("media:7"))["media:7"].items.some(item => item.url === embedded));

    // Chromium can omit a live blob document from webNavigation. Its content script
    // verifies the exact document before its media can enter the tab's catalog.
    chrome.webNavigation.getFrame = async () => null;
    chrome.tabs.sendMessage = async (tabId, message, address) => {
      assert.equal(tabId,7);
      assert.equal(message.type,"SCANNER_DOCUMENT");
      return {active:address.documentId === "active-blob"};
    };
    for (const id of ["active-blob","old-blob"]) {
      const file = "https://example.test/"+id+".mp4";
      const result = await new Promise(done => events.message({type:"DISCOVER",items:[{url:file}]},
        {id:chrome.runtime.id,tab:{id:7,url},frameId:5,documentId:id,url:"blob:https://example.test/record"}, done));
      assert.equal(result.ok,true);
      assert.equal((await session.get("media:7"))["media:7"].items.some(i => i.url === file),id === "active-blob");
    }

    await local.set({jobs: [{id: "queued", kind: "hls", status: "preparing", progress: 0}]});
    const activity = {phase: "fetching", completed: 0, total: 1004, bytes: 24000};
    const reply = await new Promise(resolve => events.message(
      {type: "STREAM_PROGRESS", id: "queued", value: 0, activity},
      {id: chrome.runtime.id, url: root + "offscreen.html"}, resolve
    ));
    assert.equal(reply.ok, true);
    const {jobs} = await local.get("jobs");
    assert.deepEqual(jobs[0].activity, activity);

    await t.test("a later watch-page scan keeps the existing full YouTube resolver result", async () => {
      const id = "8peJK-8BSQA", watch = "https://www.youtube.com/watch?v="+id;
      const base = "https://r1.googlevideo.com/videoplayback?id="+id+"&itag=";
      const tracks = [{itag:137,url:base+"137",mime:'video/mp4; codecs="avc1.640028"',width:1920,height:1080,bitrate:1500000},
        {itag:140,url:base+"140",mime:'audio/mp4; codecs="mp4a.40.2"',bitrate:96000}];
      chrome.scripting = {executeScript:async ({args}) => {
        assert.deepEqual(args,[id,null,true]); return [{result:{items:[],adaptive:{id,duration:10,tracks}}}];
      }};
      const scan = () => new Promise(done => events.message({type:"YOUTUBE_MEDIA"},
        {id:chrome.runtime.id,tab:{id:8,url:watch},url:watch,frameId:0,documentId:"watch"},done));
      assert.equal((await scan()).ok,true);
      const {["media:8"]:state} = await session.get("media:8");
      assert.equal(state.items.length,1); assert.equal(state.items[0].youtubePageTracks,true);
      const native = {...state.items[0],inlineDash:'<MPD type="static"><!--native result--></MPD>'};
      delete native.youtubePageTracks;
      await session.set({"media:8":{...state,items:[native]}});
      assert.equal((await scan()).ok,true);
      assert.deepEqual((await session.get("media:8"))["media:8"].items,[native]);
    });
  } finally {
    delete globalThis.chrome;
  }
});
