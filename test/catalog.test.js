import assert from "node:assert/strict";
import {test} from "node:test";
import {normalizeSettings} from "../extension/preferences.js";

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
  let target;
  globalThis.chrome = {
    runtime: {id: "test", getURL: path => root + path, getContexts: async () => [], onInstalled: event("install"), onMessage: event("message")},
    storage: {local, session, onChanged: event("store")}, downloads: {onChanged: event("download"), download: () => new Promise(() => {})},
    tabs: {onRemoved: event("removed"), get: async () => page, async sendMessage(id, message, frame) {
      target = {id, message, frame};
      return {pictures: ["javascript:invalid", "data:text/html,invalid", "https://example.test/still.jpg"]};
    }},
    action: {setBadgeText: async () => {}}, contextMenus: {onClicked: event("menu")}, commands: {onCommand: event("key")},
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
});
