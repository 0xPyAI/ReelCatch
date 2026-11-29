import { classifyMedia, fromResponse } from "./discovery.js";
import { downloadPath, hostOf, normalizeOptions, outputDetails, readSettings, siteSettings } from "./preferences.js";
import { createJobs } from "./jobs.js";
import { sessionFor } from "./media-request.js";
import { availableQualities, downloadSource, mediaCatalog, xMediaSource } from "./catalog.js";
import {publishedYoutubeMedia, youtubeMediaSource, youtubeVideoId} from "./youtube.js";

const httpPages = ["http://*/*", "https://*/*"];
const panelUrl = chrome.runtime.getURL("panel.html");
const workerUrl = chrome.runtime.getURL("offscreen.html");
const queues = new Map();
const upcomingMedia = new Map();
let creatingDocument;

function inOrder(key, operation) {
  const result = (queues.get(key) || Promise.resolve()).then(operation);
  const tail = result.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return result;
}

function mediaUrl(value) {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

const catalogKey = id => "media:" + id;
async function readCatalog(id) {
  const key = catalogKey(id);
  return (await chrome.storage.session.get(key))[key] || {items: []};
}

function catalogFor(state) { return mediaCatalog(state.items, state.pageUrl, state.documentId); }

async function updateBadge(id, state) {
  const count = catalogFor(state).items.length;
  await chrome.action.setBadgeText({tabId: id, text: count ? String(count) : ""}).catch(() => {});
}

async function storeCatalog(id, state) {
  await chrome.storage.session.set({[catalogKey(id)]: state});
  await updateBadge(id, state);
}

function captionSources(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).filter(t => t && mediaUrl(t.url)).map(t => ({url: mediaUrl(t.url),
    language: String(t.language || "").slice(0, 48), label: String(t.label || "").slice(0, 120),
    format: String(t.format || "").slice(0, 24), default: t.default === true}));
}

function addCandidate(state, data, frame) {
  const url = mediaUrl(data.url);
  if (!url) return false;
  const current = state.items.find(item => item.url === url);
  const format = data.kind ? {kind: data.kind, ext: data.ext, mediaType: data.mediaType} : classifyMedia(url, data.mime);
  if (!current && !format) return false;
  const item = current || {id: crypto.randomUUID(), url, ...format};
  let dirty = !current;
  if (frame && item.frame !== frame) { item.frame = frame; dirty = true; }
  const poster = mediaUrl(data.poster);
  if (poster && poster !== item.poster) { item.poster = poster; dirty = true; }
  if (Array.isArray(data.captions)) {
    const captions = captionSources(data.captions);
    if (JSON.stringify(item.captions || []) !== JSON.stringify(captions)) { item.captions = captions; dirty = true; }
  }
  const properties = {
    // Response MIME and filenames carry more information than a URL suffix.
    ...(data.kind ? format : {}), title: data.title, filename: data.filename,
    bytes: data.bytes, width: data.width, height: data.height, duration: data.duration,
    youtubeId:data.youtubeId, bitrate:data.bitrate, language:data.language
  };
  for (const [key, val] of Object.entries(properties)) {
    const value = typeof val === "string" ? val.trim().slice(0, 240) : val;
    if ((typeof value === "string" && value || typeof value === "number" && Number.isFinite(value) && value > 0)
        && value !== item[key]) {
      item[key] = value;
      dirty = true;
    }
  }
  if (!current) state.items.unshift(item);
  return dirty;
}

function record(id, items, source, pageCaptions) {
  return inOrder(catalogKey(id), async () => {
    const state = await readCatalog(id);
    if (source.tab && source.frameId === 0) {
      state.pageUrl ||= mediaUrl(source.tab.url || source.url);
      state.documentId ||= source.documentId;
    }
    if (items.some(i => i.youtubeId && i.youtubeId !== youtubeVideoId(state.pageUrl))) return;
    if (source.timeStamp && state.since && source.timeStamp < state.since) return;
    if (source.frameId === 0 && source.documentId && state.documentId && source.documentId !== state.documentId) return;
    if (source.frameId > 0 && source.documentId) {
      const frame = await chrome.webNavigation.getFrame({tabId: id, frameId: source.frameId}).catch(() => null);
      if (!frame || frame.documentId !== source.documentId || frame.documentLifecycle !== "active") return;
    }
    let changed = false;
    const frame = source.documentId || ("frame-" + (source.frameId || 0));
    if (Array.isArray(pageCaptions)) {
      state.frameCaptions ||= {};
      const refs = captionSources(pageCaptions);
      if (JSON.stringify(state.frameCaptions[frame] || []) !== JSON.stringify(refs)) {
        state.frameCaptions[frame] = refs;
        changed = true;
      }
    }
    for (const item of items) {
      if (item && addCandidate(state, item, frame)) changed = true;
    }
    if (changed) await storeCatalog(id, state);
  });
}

function navigate(details, sameDocument) {
  if (details.frameId !== 0 || details.tabId < 0) return;
  inOrder(catalogKey(details.tabId), async () => {
    const url = mediaUrl(details.url);
    const previous = await readCatalog(details.tabId);
    if (sameDocument && url === previous.pageUrl) return;
    const state = {pageUrl: url, documentId: details.documentId, since: details.timeStamp, items: []};
    // Main-frame headers arrive before commit, including on extensionless media URLs.
    const upcoming = upcomingMedia.get(details.tabId);
    upcomingMedia.delete(details.tabId);
    if (url) addCandidate(state, !sameDocument && upcoming?.url === url ? upcoming : {url});
    await storeCatalog(details.tabId, state);
  }).catch(console.error);
}

chrome.webNavigation.onCommitted.addListener(d => navigate(d, false));
chrome.webNavigation.onHistoryStateUpdated.addListener(d => navigate(d, true));
chrome.tabs.onRemoved.addListener(id => {
  upcomingMedia.delete(id);
  inOrder(catalogKey(id), () => chrome.storage.session.remove(catalogKey(id))).catch(console.error);
});
chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.method !== "GET" || details.documentLifecycle && details.documentLifecycle !== "active") return;
  const item = fromResponse(details);
  if (details.type === "main_frame") {
    if (item) upcomingMedia.set(details.tabId, item);
    else upcomingMedia.delete(details.tabId);
    return;
  }
  if (item) record(details.tabId, [item], details).catch(console.error);
}, {urls: httpPages}, ["responseHeaders"]);

async function rescan(id) {
  try {
    await chrome.tabs.sendMessage(id, {type: "RESCAN"});
  } catch {
    // A tab may predate installation, so it has no registered scanner yet.
    const target = {tabId: id, allFrames: true};
    await chrome.scripting.executeScript({target, files: ["youtube-page.js","scan.js"]});
  }
}

async function readYoutube(sender) {
  const expected = youtubeVideoId(sender.tab.url || sender.url);
  if (!expected || sender.frameId !== 0) return;
  const target = sender.documentId ? {tabId:sender.tab.id,documentIds:[sender.documentId]} : {tabId:sender.tab.id,frameIds:[0]};
  const [page] = await chrome.scripting.executeScript({target,world:"MAIN",func:publishedYoutubeMedia,args:[expected]});
  const items = (page?.result || []).filter(item => youtubeMediaSource(item.url)?.asset)
    .map(item => ({...item,youtubeId:expected}));
  if (items.length) await record(sender.tab.id, items, sender);
}

function withCaptions(item, state) {
  if (!item) throw new Error("This source has left the page. Scan again to find it.");
  if (!item.captions?.length && state.frameCaptions?.[item.frame]) return {...item, captions: state.frameCaptions[item.frame]};
  return item;
}

async function getItem(tabId, itemId) {
  const state = await readCatalog(tabId);
  return withCaptions(catalogFor(state).byId.get(itemId), state);
}

async function pageArtwork(tabId, itemId) {
  const state = await readCatalog(tabId);
  const catalog = catalogFor(state);
  const item = catalog.byId.get(itemId);
  if (!item) return [];
  const frame = item.frame || "frame-0";
  const target = frame.startsWith("frame-") ? {frameId: Number(frame.slice(6))} : {documentId: frame};
  const soleStream = item.kind !== "file" && !catalog.items.some(source =>
    source.id !== item.id && source.kind !== "file" && (source.frame || "frame-0") === frame);
  const result = await chrome.tabs.sendMessage(tabId, {type: "PREVIEW_ART", url: item.url, soleStream}, target).catch(() => null);
  return (Array.isArray(result?.pictures) ? result.pictures : []).slice(0, 3).map(art => {
    if (typeof art === "string" && art.length < 120000 && /^data:image\/(?:jpeg|png|webp|avif);base64,[a-z0-9+/]+=*$/i.test(art)) return art;
    return mediaUrl(art);
  }).filter(Boolean);
}

async function ensureOffscreen() {
  if (creatingDocument) return creatingDocument;
  creatingDocument = (async () => {
    const contexts = await chrome.runtime.getContexts({contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [workerUrl]});
    if (!contexts.length) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html", reasons: ["BLOBS"],
        justification: "Write video streams to a local file and keep its download URL alive until the browser finishes saving it."
      });
    }
  })().finally(() => { creatingDocument = null; });
  return creatingDocument;
}

async function engine(message) {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage({target: "engine", ...message});
  if (!result?.ok) throw new Error(result?.error || "The stream processor is unavailable.");
  return result.data;
}

async function release(id) {
  await chrome.runtime.sendMessage({target: "engine", action: "release", id}).catch(() => {});
}
const privateContext = chrome.extension?.inIncognitoContext === true;
const jobs = createJobs(engine, release, privateContext);
chrome.downloads.onChanged.addListener(delta => jobs.nativeChanged(delta).catch(console.error));

async function pageContext(tabId) {
  return Number.isInteger(tabId) ? chrome.tabs.get(tabId).catch(() => ({})) : {};
}

async function makeRecipe(card, input, settings, tab, pageText) {
  const site = hostOf(mediaUrl(tab.url)) || hostOf(card.url);
  const prefs = siteSettings(settings, site);
  const requested = normalizeOptions(input, prefs);
  const selected = downloadSource(card, requested);
  const item = selected.item;
  if (card.pagePreviewId && !item.title && tab.title) item.title = tab.title.replace(/ - YouTube$/, "");
  const options = {...selected.options, sessionOrigin:sessionFor(tab.url, item.url, prefs.sessionMedia)};
  if (options.intent === "record" && item.kind !== "hls") throw new Error("Live recording requires an HLS source.");
  let selectedText = "";
  if (!options.name && prefs.selector && tab.id != null && mediaUrl(tab.url) && prefs.template.includes("{selector}")) {
    selectedText = await pageText(prefs.selector);
  }
  const filename = downloadPath(item, options, prefs, {host: site, pageTitle: tab.title, selectedText});
  const {process} = outputDetails(item, options);
  // Only the session recipe contains the media URL, which can include a signed query.
  // An X master may arrive after its rendition was queued. Compare the user's requested output across both URLs.
  let identity = [item.url, options, filename];
  if (card.renditions) {
    const destination = {folder:prefs.folder, template:prefs.template, selectedText};
    if (/\{(?:site|hostname)\}/.test(prefs.template)) destination.site = site;
    identity = [card.id, requested, options.sessionOrigin, destination];
  }
  const inputBytes = new TextEncoder().encode(JSON.stringify(identity));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", inputBytes));
  const sourceKey = Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
  return {item, options, filename, site, process, sourceKey, sourceTabId: tab.id, pageUrl: mediaUrl(tab.url),
    private: !!tab.incognito, sessionOnly: !prefs.history || !!tab.incognito};
}

async function addItems(items, options, tab, perItem) {
  const settings = await readSettings();
  const matches = new Map(), recipes = [];
  function pageText(selector) {
    if (!matches.has(selector)) {
      const lookup = chrome.scripting.executeScript({target: {tabId: tab.id},
        func: value => document.querySelector(value)?.textContent?.trim().slice(0, 230) || "", args: [selector]});
      matches.set(selector, lookup.then(results => results[0]?.result || "").catch(() => ""));
    }
    return matches.get(selector);
  }
  // Keep large pastes responsive while hashing every requested source.
  for (let i = 0; i < items.length; i += 64) {
    const group = items.slice(i, i + 64);
    recipes.push(...await Promise.all(group.map(item => makeRecipe(item, perItem?.get(item.id) || options, settings, tab, pageText))));
  }
  return jobs.add(recipes);
}

function manualItems(value, hint) {
  const urls = [...new Set(String(value || "").split(/,\s*(?=https?:\/\/)|\s+/i).filter(Boolean))];
  if (!urls.length) throw new Error("Enter at least one media URL.");
  const items = [];
  for (const [i, value] of urls.entries()) {
    const url = mediaUrl(value);
    if (!url) throw new Error("Link " + (i+1) + " must be an HTTP or HTTPS media URL.");
    if (xMediaSource(url)?.fragment) continue;
    const mime = hint === "hls" ? "application/vnd.apple.mpegurl" : hint === "dash" ? "application/dash+xml" : "";
    const format = classifyMedia(url, mime);
    if (!format) throw new Error("Could not identify link " + (i+1) + ". Use a direct media URL or choose HLS or DASH.");
    items.push({id:url, url, ...format});
  }
  if (!items.length) throw new Error("These links are stream fragments. Paste the playlist or full video URL.");
  return mediaCatalog(items).items;
}

async function fromPanel(message) {
  const {type, tabId, itemId} = message;
  if (type === "LIST") return catalogFor(await readCatalog(tabId)).items;
  if (type === "RESCAN_TAB") {
    await rescan(tabId);
    await inOrder(catalogKey(tabId), async () => updateBadge(tabId, await readCatalog(tabId)));
    return true;
  }
  if (type === "PREVIEW_ART") return pageArtwork(tabId, itemId);
  if (type === "JOBS") return jobs.list();
  if (["CANCEL","SHOW","FINISH","PAUSE","RESUME","RETRY","SOURCE_PAGE","DELETE_FILE"].includes(type)) {
    return jobs.control(type, message.id);
  }
  if (type === "CLEAR_HISTORY") return jobs.clear();
  if (type === "MANUAL") {
    const items = manualItems(message.urls, message.hint);
    const tab = await pageContext(tabId);
    return addItems(items, message.options || {}, {incognito: tab.incognito});
  }
  if (type === "BATCH") {
    const ids = Array.isArray(message.ids) ? [...new Set(message.ids)] : [];
    if (!ids.length) throw new Error("Select at least one source to download.");
    const tab = await pageContext(tabId);
    const state = await readCatalog(tabId);
    const {byId} = catalogFor(state);
    const items = [...new Set(ids.map(id => byId.get(id)))].map(item => withCaptions(item, state));
    const perItem = new Map();
    for (const {id, choice, qualityLabel, format} of message.qualities || []) {
      if (byId.has(id)) perItem.set(byId.get(id).id, {choice, qualityLabel, format});
    }
    return addItems(items, {}, tab, perItem);
  }
  if (["INSPECT","DETAILS","SAVE"].includes(type)) {
    const item = await getItem(tabId, itemId);
    if (type === "SAVE") {
      const ids = await addItems([item], message.options || {choice: message.choice}, await pageContext(tabId));
      return ids[0];
    }
    if (type === "DETAILS") {
      const tab = await pageContext(tabId), prefs = siteSettings(await readSettings(), hostOf(tab.url));
      const details = await engine({action:"details", item, tracksOnly:message.tracksOnly, sessionOrigin:sessionFor(tab.url, item.url, prefs.sessionMedia)});
      if (!message.tracksOnly) details.qualities = availableQualities(item, details.qualities);
      return details;
    }
    return engine({action: "inspect", kind: item.kind, url: item.url});
  }
  throw new Error("Unknown panel action.");
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || message.target === "engine" || sender.id !== chrome.runtime.id) return false;
  let work;
  if (message.type === "YOUTUBE_MEDIA" && sender.tab) {
    work = readYoutube(sender);
  } else if (message.type === "DISCOVER" && sender.tab && mediaUrl(sender.url) && Array.isArray(message.items)) {
    const items = message.items.filter(item => item && typeof item === "object").map(({url, mime, title, width, height, duration, captions, poster}) =>
      ({url, mime, title, width, height, duration, captions, poster}));
    work = record(sender.tab.id, items, sender, message.pageCaptions);
  } else if (sender.url === workerUrl && ["STREAM_PROGRESS","STREAM_READY","STREAM_ERROR"].includes(message.type)) {
    work = jobs.fromEngine(message);
  } else if (sender.url === panelUrl || sender.url === panelUrl + "?view=side") {
    work = fromPanel(message);
  } else {
    return false;
  }
  work.then(data => respond({ok: true, data})).catch(error => respond({ok: false, error: error.message}));
  return true;
});

function contextMenu(enabled) {
  chrome.contextMenus.removeAll(() => {
    if (enabled) chrome.contextMenus.create({id: "save-media", title: "Download with ReelCatch", contexts: ["video", "audio"], documentUrlPatterns: httpPages});
  });
}
chrome.runtime.onInstalled.addListener(async () => {
  chrome.action.setBadgeBackgroundColor({color: "#246351"});
  if (!privateContext) contextMenu((await readSettings()).contextMenu);
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "save-media" || tab?.id == null) return;
  (async () => {
    const source = mediaUrl(info.srcUrl);
    const state = await readCatalog(tab.id);
    const detected = state.items.find(item => item.url === source);
    let item = detected && catalogFor(state).byId.get(detected.id);
    if (!item && source) {
      const format = classifyMedia(source);
      if (format) [item] = mediaCatalog([{id: crypto.randomUUID(), url: source, ...format}]).items;
    }
    if (item) await addItems([item], {}, tab);
    else await chrome.action.openPopup();
  })().catch(console.error);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.preferences) return;
  if (!privateContext) {
    if (changes.preferences.oldValue?.contextMenu !== changes.preferences.newValue?.contextMenu) contextMenu(changes.preferences.newValue?.contextMenu !== false);
    if (changes.preferences.newValue?.history === false) jobs.forgetHistory().catch(console.error);
  }
  void jobs.pump();
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "save-first" || tab?.id == null) return;
  try {
    const {items} = catalogFor(await readCatalog(tab.id));
    const first = items.find(i => i.kind === "hls" || i.kind === "dash") || items[0];
    if (first) await addItems([await getItem(tab.id, first.id)], {}, tab);
    else await chrome.action.openPopup();
  } catch (error) { console.error(error); }
});
jobs.recover().catch(console.error);
