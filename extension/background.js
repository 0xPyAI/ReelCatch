import {extensionApi, hasOffscreenDocument} from "./platform.js";
import { classifyMedia, fromResponse, isMediaFragment, safeFilename } from "./discovery.js";
import {captureFile, pruneCaptures} from "./capture-store.js";
import {scanFacts} from "./diagnostics.js";
import {renewedRecipe} from "./renewal.js";
import { defaultTitle, downloadPath, hostOf, normalizeOptions, outputDetails, readSettings, siteSettings } from "./preferences.js";
import {outputKey} from "./output-key.js";
import { createJobs } from "./jobs.js";
import {importPlaylist, playlistItem} from "./playlist.js";
import { mediaRequest, sessionFor } from "./media-request.js";
import { availableQualities, downloadSource, mediaCatalog, signedResource, xMediaSource } from "./catalog.js";
import {publishedYoutubeMedia, youtubeMediaSource, youtubeVideoId} from "./youtube.js";
import {instagramPostCode, publishedInstagramMedia} from "./instagram.js";
import {identifyPlayingMedia} from "./player-format.js";

const api = extensionApi();
const action = api.action ?? api.browserAction;
const backgroundPage = Boolean(api.runtime.getManifest?.().background?.page);
let pageEngine;
const httpPages = ["http://*/*", "https://*/*"];
const embeddedDocument = /^(?:about:(?:blank|srcdoc)(?:[?#]|$)|blob:https?:\/\/|data:text\/html(?:[;,]|$))/i;
const panelUrl = api.runtime.getURL("panel.html");
const recorderUrl = api.runtime.getURL("recorder.html");
const workerUrl = api.runtime.getURL("offscreen.html");
const queues = new Map();
const upcomingMedia = new Map();
const fragmentTabs = new Set();
const pendingFormats = new Map();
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
  return (await api.storage.session.get(key))[key] || {items: []};
}

function catalogFor(state) { return mediaCatalog(state.items, state.pageUrl, state.documentId); }

async function updateBadge(id, state) {
  const count = catalogFor(state).items.length;
  await action.setBadgeText({tabId: id, text: count ? String(count) : ""}).catch(() => {});
}

async function storeCatalog(id, state) {
  await api.storage.session.set({[catalogKey(id)]: state});
  await updateBadge(id, state);
}

function captionSources(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).filter(t => t && mediaUrl(t.url)).map(t => ({url: mediaUrl(t.url),
    language: String(t.language || "").slice(0, 48), label: String(t.label || "").slice(0, 120),
    format: String(t.format || "").slice(0, 24), default: t.default === true}));
}

function declaredSources(values, previous = []) {
  const sources = new Map();
  const priorIds = new Map(previous.map(s => [signedResource(s.url) || s.url, s.id]));
  for (const entry of values) {
    const url = mediaUrl(entry?.url), format = url && classifyMedia(url, entry.mime);
    if (!format || sources.has(url)) continue;
    const id = priorIds.get(signedResource(url) || url) || crypto.randomUUID();
    sources.set(url, {id, url, kind:format.kind, ext:format.ext, audio:format.mediaType === "audio",
      width:Number(entry.width) > 0 ? Number(entry.width) : undefined, height:Number(entry.height) > 0 ? Number(entry.height) : undefined});
  }
  return [...sources.values()];
}

function addCandidate(state, data, frame) {
  const url = mediaUrl(data.url);
  if (!url) return false;
  let current = data.instagramId && state.items.find(item => item.instagramId === data.instagramId);
  current ||= state.items.find(item => item.url === url && (!data.instagramId || !item.instagramId));
  if (!current) {
    const identity = signedResource(url);
    if (identity) current = state.items.find(item => item.frame === frame && signedResource(item.url) === identity);
  }
  const format = data.kind ? {kind: data.kind, ext: data.ext, mediaType: data.mediaType} : classifyMedia(url, data.mime);
  if (!current && !format) return false;
  const item = current || {id: data.instagramId || crypto.randomUUID(), url, ...format};
  let dirty = !current;
  const previousSources = item.declaredSources;
  if (item.url !== url) { item.url = url; delete item.manifestChildren; delete item.declaredSources; dirty = true; }
  if (frame && item.frame !== frame) { item.frame = frame; dirty = true; }
  if (data.instagramId) {
    for (const key of ["instagramId","hasMaster","inlineDash","renditions","manifestChildren"]) {
      if (JSON.stringify(item[key]) === JSON.stringify(data[key])) continue;
      if (data[key] === undefined) delete item[key]; else item[key] = data[key];
      dirty = true;
    }
  }
  if (Array.isArray(data.alternatives) && !item.instagramId) {
    const alternatives = declaredSources(data.alternatives, previousSources);
    if (alternatives.length > 1 && alternatives.some(s => s.url === url)) {
      if (JSON.stringify(alternatives) !== JSON.stringify(item.declaredSources)) { item.declaredSources = alternatives; dirty = true; }
    } else if (item.declaredSources) { delete item.declaredSources; dirty = true; }
  }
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
    youtubeId:data.youtubeId, youtubeFrameId:data.youtubeFrameId, bitrate:data.bitrate, language:data.language
  };
  if (data.hasAudio === true && !item.hasAudio) { item.hasAudio = true; dirty = true; }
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

function record(id, items, source, pageCaptions, facts) {
  return inOrder(catalogKey(id), async () => {
    const state = await readCatalog(id);
    if (source.tab && source.frameId === 0) {
      state.pageUrl ||= mediaUrl(source.tab.url || source.url);
      state.documentId ||= source.documentId;
    }
    if (source.frameId === 0 && items.some(i => i.youtubeId && i.youtubeId !== youtubeVideoId(state.pageUrl))) return;
    if (source.frameId === 0 && items.some(i => i.instagramId) && instagramPostCode(source.url) !== instagramPostCode(state.pageUrl)) return;
    if (source.timeStamp && state.since && source.timeStamp < state.since) return;
    if (source.frameId === 0 && source.documentId && state.documentId && source.documentId !== state.documentId) return;
    if ((source.frameId > 0 && source.documentId) || source.verifyDocument) {
      const frame = await api.webNavigation.getFrame({tabId: id, frameId: source.frameId}).catch(() => null);
      if (frame) {
        if ((source.documentId && frame.documentId !== source.documentId) || (!source.documentId && frame.url !== source.url) ||
            (frame.documentLifecycle && frame.documentLifecycle !== "active")) return;
      } else {
        // Chromium can deliver a blob frame's content script while omitting the frame from webNavigation.
        if (!source.tab || !source.documentId || !embeddedDocument.test(source.url)) return;
        const reply = await api.tabs.sendMessage(id, {type:"SCANNER_DOCUMENT"}, {documentId:source.documentId}).catch(() => null);
        if (!reply?.active) return;
      }
    }
    let changed = false;
    const frame = source.documentId || ("frame-" + (source.frameId || 0));
    if (facts) {
      state.scanFrames ||= {};
      const next = scanFacts(facts);
      if (JSON.stringify(state.scanFrames[source.frameId || 0]) !== JSON.stringify(next) || state.scanUnavailable) {
        state.scanFrames[source.frameId || 0] = next;
        delete state.scanUnavailable;
        changed = true;
      }
    }
    if (Array.isArray(pageCaptions)) {
      state.frameCaptions ||= {};
      const refs = captionSources(pageCaptions);
      if (JSON.stringify(state.frameCaptions[frame] || []) !== JSON.stringify(refs)) {
        state.frameCaptions[frame] = refs;
        changed = true;
      }
    }
    const unknown = [];
    for (const item of items) {
      if (item && addCandidate(state, item, frame)) changed = true;
      else if (item?.playingType && !state.items.some(source => source.url === item.url)) unknown.push(item);
    }
    if (changed) await storeCatalog(id, state);
    return unknown;
  });
}

async function discover(sender, items, captions, facts) {
  const tabId = sender.tab.id, source = {...sender,timeStamp:Date.now()};
  const unknown = await record(tabId, items, source, captions, facts);
  if (!unknown?.length) return;
  await Promise.all(unknown.map(async item => {
    const key = JSON.stringify([tabId,sender.documentId || sender.frameId,item.url,item.playingType]);
    let pending = pendingFormats.get(key);
    if (!pending) {
      pending = identifyPlayingMedia(item.url, item.playingType, AbortSignal.timeout(4500)).catch(() => null);
      pendingFormats.set(key, pending);
      pending.finally(() => pendingFormats.delete(key));
    }
    const format = await pending;
    if (format) await record(tabId, [{...item,...format}], {...source,verifyDocument:true});
  }));
}

function navigate(details, sameDocument) {
  if (details.tabId < 0) return;
  if (details.frameId !== 0) {
    inOrder(catalogKey(details.tabId), async () => {
      const state = await readCatalog(details.tabId);
      if (state.scanFrames?.[details.frameId]) {
        delete state.scanFrames[details.frameId];
        await storeCatalog(details.tabId, state);
      }
    }).catch(console.error);
    return;
  }
  inOrder(catalogKey(details.tabId), async () => {
    const url = mediaUrl(details.url);
    const previous = await readCatalog(details.tabId);
    if (sameDocument && url === previous.pageUrl) return;
    fragmentTabs.delete(details.tabId);
    const state = {pageUrl: url, documentId: details.documentId, since: details.timeStamp, items: []};
    // Main-frame headers arrive before commit, including on extensionless media URLs.
    const upcoming = upcomingMedia.get(details.tabId);
    upcomingMedia.delete(details.tabId);
    if (url) addCandidate(state, !sameDocument && upcoming?.url === url ? upcoming : {url});
    await storeCatalog(details.tabId, state);
  }).catch(console.error);
}

api.webNavigation.onCommitted.addListener(d => navigate(d, false));
api.webNavigation.onHistoryStateUpdated.addListener(d => navigate(d, true));
api.tabs.onRemoved.addListener(id => {
  fragmentTabs.delete(id);
  upcomingMedia.delete(id);
  inOrder(catalogKey(id), () => api.storage.session.remove(catalogKey(id))).catch(console.error);
});
api.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.method !== "GET" || details.documentLifecycle && details.documentLifecycle !== "active") return;
  const item = fromResponse(details);
  if (details.type === "main_frame") {
    if (item) upcomingMedia.set(details.tabId, item);
    else upcomingMedia.delete(details.tabId);
    return;
  }
  if (item) record(details.tabId, [item], details).catch(console.error);
  else if (!fragmentTabs.has(details.tabId) && !["script","stylesheet","image","font"].includes(details.type) &&
      details.statusCode >= 200 && details.statusCode < 300 && isMediaFragment(details.url, details.responseHeaders?.find(h => h.name.toLowerCase() === "content-type")?.value)) {
    fragmentTabs.add(details.tabId);
    inOrder(catalogKey(details.tabId), async () => {
      const state = await readCatalog(details.tabId);
      if (details.timeStamp < state.since || state.fragments) return;
      state.fragments = true;
      await storeCatalog(details.tabId, state);
    }).catch(console.error);
  }
}, {urls: httpPages}, ["responseHeaders"]);

async function rescan(id, reportSources = false) {
  const frames = await api.webNavigation.getAllFrames({tabId:id}).catch(() => []);
  const message = {type:"RESCAN",token:crypto.randomUUID(),reportSources};
  async function scan(address) {
    const reply = await api.tabs.sendMessage(id, message, address);
    if (!reply?.ok) throw new Error("The frame could not finish scanning.");
    return Array.isArray(reply.observed) ? reply.observed : [];
  }
  const webFrames = (frames || []).filter(f => mediaUrl(f.url) || (f.parentFrameId >= 0 && embeddedDocument.test(f.url)));
  const visits = webFrames.map(async frame => {
    const address = frame.documentId ? {documentId:frame.documentId} : {frameId:frame.frameId};
    try { return await scan(address); } catch { /* This frame may predate installation. */ }
    const target = frame.documentId ? {tabId:id,documentIds:[frame.documentId]} : {tabId:id,frameIds:[frame.frameId]};
    await api.scripting.executeScript({target, files:["youtube-page.js","scan.js"]});
    return scan(address);
  });
  // The broadcast also reaches already-injected frames absent from getAllFrames().
  const results = await Promise.allSettled([scan(), ...visits]);
  if (!results.some(r => r.status === "fulfilled")) {
    await inOrder(catalogKey(id), async () => {
      const state = await readCatalog(id);
      state.scanUnavailable = true;
      await storeCatalog(id, state);
    });
    throw new Error("ReelCatch couldn’t scan this page. Check site access and try again.");
  }
  if (reportSources) return new Set(results.flatMap(r => r.status === "fulfilled" ? r.value : []));
}

async function readYoutube(sender) {
  const expected = youtubeVideoId(sender.url || (sender.frameId === 0 && sender.tab.url));
  if (!expected) return;
  const target = sender.documentId ? {tabId:sender.tab.id,documentIds:[sender.documentId]} : {tabId:sender.tab.id,frameIds:[sender.frameId ?? 0]};
  const [page] = await api.scripting.executeScript({target,world:"MAIN",func:publishedYoutubeMedia,args:[expected]});
  const items = (page?.result || []).filter(item => youtubeMediaSource(item.url)?.asset)
    .map(item => ({...item,youtubeId:expected,youtubeFrameId:sender.frameId}));
  if (items.length) await record(sender.tab.id, items, sender);
}

async function readInstagram(sender, message) {
  const source = mediaUrl(sender.url);
  if (!source) return;
  const origin = new URL(source).origin;
  if (!/^https:\/\/(?:(?:www|m)\.)?instagram\.com$/.test(origin)) return;
  const current = instagramPostCode(source);
  const codesFor = links => [...new Set((Array.isArray(links) ? links : []).map(link => {
    const url = mediaUrl(link);
    return url && new URL(url).origin === origin && instagramPostCode(url);
  }).filter(Boolean))];
  const codes = current ? [current] : codesFor(message.permalinks);
  if (!codes.length) return;
  const lookup = message.lookup === true ? (current ? [current] : codesFor(message.videoLinks)) : [];
  const target = sender.documentId ? {tabId:sender.tab.id, documentIds:[sender.documentId]} : {tabId:sender.tab.id, frameIds:[sender.frameId ?? 0]};
  const [page] = await api.scripting.executeScript({target, func:publishedInstagramMedia, args:[codes, lookup]});
  if (page?.result?.length) await record(sender.tab.id, page.result, sender);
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
  const result = await api.tabs.sendMessage(tabId, {type: "PREVIEW_ART", url: item.url, soleStream}, target).catch(() => null);
  return (Array.isArray(result?.pictures) ? result.pictures : []).slice(0, 3).map(art => {
    if (typeof art === "string" && art.length < 120000 && /^data:image\/(?:jpeg|png|webp|avif);base64,[a-z0-9+/]+=*$/i.test(art)) return art;
    return mediaUrl(art);
  }).filter(Boolean);
}

async function ensureOffscreen() {
  if (creatingDocument) return creatingDocument;
  creatingDocument = (async () => {
    if (!await hasOffscreenDocument(api)) {
      await api.offscreen.createDocument({
        url: "offscreen.html", reasons: ["BLOBS"],
        justification: "Write video streams to a local file and keep its download URL alive until the browser finishes saving it."
      });
    }
  })().finally(() => { creatingDocument = null; });
  return creatingDocument;
}

async function engine(message) {
  if (backgroundPage) {
    pageEngine ??= import("./media-engine.js");
    return (await pageEngine).handleMedia(message, event => jobs.fromEngine(event));
  }
  await ensureOffscreen();
  const result = await api.runtime.sendMessage({target: "engine", ...message});
  if (!result?.ok) throw new Error(result?.error || "The stream processor is unavailable.");
  return result.data;
}

async function release(id) {
  if (backgroundPage) {
    if (pageEngine) await engine({action:"release", id});
    return;
  }
  await api.runtime.sendMessage({target: "engine", action: "release", id}).catch(() => {});
}
const privateContext = api.extension?.inIncognitoContext === true;
async function refreshRecipe(recipe, choice) {
  async function scanSource() {
    const tab = await pageContext(recipe.sourceTabId);
    if (!recipe.pageUrl || mediaUrl(tab.url) !== recipe.pageUrl || !!tab.incognito !== !!recipe.private) {
      throw new Error("Reopen the original video page to get a fresh link.");
    }
    const observed = await rescan(tab.id, true);
    if (youtubeVideoId(tab.url)) {
      const state = await readCatalog(tab.id);
      await readYoutube({tab, frameId:0, documentId:state.documentId});
    }
    const currentTab = await pageContext(tab.id);
    if (mediaUrl(currentTab.url) !== recipe.pageUrl) throw new Error("The original tab changed during recovery.");
    return {catalog:catalogFor(await readCatalog(tab.id)), observed};
  }
  const first = await scanSource();
  try {
    const next = renewedRecipe(recipe, first.catalog, choice, first.observed);
    if (next.item.url !== recipe.item.url || next.item.inlineDash !== recipe.item.inlineDash) return next;
  } catch { /* The player may still be replacing an expired address. */ }
  // Background tabs can publish their replacement on a throttled player timer.
  await new Promise(resolve => setTimeout(resolve, 2000));
  const last = await scanSource();
  return renewedRecipe(recipe, last.catalog, choice, last.observed);
}
const jobs = createJobs(engine, release, privateContext, () => backgroundPage ? Boolean(pageEngine) : hasOffscreenDocument(api), refreshRecipe);
api.downloads.onChanged.addListener(delta => jobs.nativeChanged(delta).catch(console.error));

async function pageContext(tabId) {
  return Number.isInteger(tabId) ? api.tabs.get(tabId).catch(() => ({})) : {};
}

async function makeRecipe(card, input, settings, tab, pageText, batch) {
  const site = hostOf(mediaUrl(tab.url)) || hostOf(card.url);
  const prefs = siteSettings(settings, site);
  const requested = normalizeOptions(input, prefs);
  const selected = downloadSource(card, requested);
  const {manifestChildren, ...item} = selected.item;
  if (requested.audioTags && !item.poster && tab.id != null) {
    const pictures = await pageArtwork(tab.id, card.id).catch(() => []);
    item.poster = pictures.find(url => mediaUrl(url));
  }
  if (card.pagePreviewId && !item.title && tab.title) item.title = tab.title.replace(/ - YouTube$/, "");
  const options = {...selected.options, sessionOrigin:sessionFor(tab.url, item.url, prefs.sessionMedia)};
  if (options.intent === "record" && item.kind !== "hls") throw new Error("Live recording requires an HLS source.");
  let selectedText = "";
  if (!options.name && prefs.selector && tab.id != null && mediaUrl(tab.url) && prefs.template.includes("{selector}")) {
    selectedText = await pageText(prefs.selector);
  }
  const filename = downloadPath(item, options, prefs, {host: site, pageTitle: tab.title, selectedText});
  const {process} = outputDetails(item, options);
  // An X master may arrive after its rendition was queued. Compare the user's requested output across both URLs.
  let identity = [item.url, options, filename];
  if (card.renditions) {
    const destination = {folder:prefs.folder, template:prefs.template, selectedText};
    if (/\{(?:site|hostname)\}/.test(prefs.template)) destination.site = site;
    identity = [card.id, requested, options.sessionOrigin, destination];
  }
  const {name, saveAs, qualityLabel, choice, qualityHeight, ...transform} = requested;
  const asset = card.renditions ? card.id : signedResource(item.url) || item.url;
  const route = card.renditions?.find(r => r.url === item.url)?.id || "";
  const [sourceKey, outputGroup] = await Promise.all([outputKey(identity), outputKey([asset, route, transform])]);
  const savedKey = await outputKey([outputGroup, choice, choice === "auto" && item.kind !== "file" ? qualityHeight : 0]);
  let resolved = item.kind === "file" ? "source" : options.choice !== "auto" ? options.choice : "";
  if (!resolved && batch?.previousGroups.has(outputGroup)) {
    resolved = await engine({action:"resolution", item, options}).catch(() => "");
  }
  const renditionKey = resolved ? await outputKey([outputGroup, resolved]) : "";
  const legacyKey = batch?.skipSaved && !options.audioTags && options.format !== "mp3" ? await outputKey(identity, true) : "";
  return {item, options, filename, site, process:true, copyOriginal:!process, cardId:card.id, routeId:route, sourceKey, savedKey, outputGroup, renditionKey, legacyKey, sourceTabId: tab.id, pageUrl: mediaUrl(tab.url),
    private: !!tab.incognito, sessionOnly: !prefs.history || !!tab.incognito};
}

async function addItems(items, options, tab, perItem, batch) {
  const settings = await readSettings();
  const matches = new Map(), recipes = [];
  function pageText(selector) {
    if (!matches.has(selector)) {
      const lookup = api.scripting.executeScript({target: {tabId: tab.id},
        func: value => document.querySelector(value)?.textContent?.trim().slice(0, 230) || "", args: [selector]});
      matches.set(selector, lookup.then(results => results[0]?.result || "").catch(() => ""));
    }
    return matches.get(selector);
  }
  // Keep large pastes responsive while hashing every requested source.
  for (let i = 0; i < items.length; i += 64) {
    const group = items.slice(i, i + 64);
    recipes.push(...await Promise.all(group.map((item, n) => makeRecipe(item, (Array.isArray(perItem) ? perItem[i+n] : perItem?.get(item.id)) || options, settings, tab, pageText, batch))));
  }
  return jobs.add(recipes, batch);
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
    if (message.fresh) {
      const tab = await pageContext(tabId), state = await readCatalog(tabId);
      if (youtubeVideoId(tab.url)) await readYoutube({tab, frameId:0, documentId:state.documentId});
    }
    await inOrder(catalogKey(tabId), async () => updateBadge(tabId, await readCatalog(tabId)));
    return true;
  }
  if (type === "REFRESH_ITEM") return getItem(tabId, itemId);
  if (type === "MANIFEST_MEMBERS") return inOrder(catalogKey(tabId), async () => {
    const state = await readCatalog(tabId);
    const master = state.items.find(item => item.id === itemId && item.url === message.url && item.kind !== "file");
    if (!master || !Array.isArray(message.children)) return;
    const children = [...new Set(message.children.map(mediaUrl).filter(url => url && url !== master.url))].sort();
    if (JSON.stringify(master.manifestChildren || []) === JSON.stringify(children)) return;
    master.manifestChildren = children;
    await storeCatalog(tabId, state);
  });
  if (type === "CHECK_LINK") {
    const item = await getItem(tabId, itemId), tab = await pageContext(tabId);
    const prefs = siteSettings(await readSettings(), hostOf(tab.url));
    const selected = downloadSource(item, normalizeOptions(message.options, prefs));
    return engine({action:"check", item:selected.item, options:{...selected.options, sessionOrigin:sessionFor(tab.url, selected.item.url, prefs.sessionMedia)}});
  }
  if (type === "PREVIEW_ART") return pageArtwork(tabId, itemId);
  if (type === "JOBS") return jobs.list();
  if (type === "FILE_CHECK") return jobs.fileCheck(message.id, message.verification);
  if (["CANCEL","SHOW","FINISH","PAUSE","RESUME","RETRY","SOURCE_PAGE","DELETE_FILE"].includes(type)) {
    return jobs.control(type, message.id);
  }
  if (type === "CLEAR_HISTORY") return jobs.clear();
  if (type === "MANUAL") {
    const items = manualItems(message.urls, message.hint);
    const tab = await pageContext(tabId);
    return addItems(items, message.options || {}, {incognito: tab.incognito});
  }
  if (type === "PLAYLIST_ENTRIES") {
    const links = await api.tabs.sendMessage(tabId, {type:"PLAYLIST_ENTRIES"}, {frameId:0}).catch(() => []);
    if (Array.isArray(links) && links.length) return links.filter(e => youtubeVideoId(e.url));
    return catalogFor(await readCatalog(tabId)).items.map(item => ({itemId:item.id, title:item.title || item.filename, url:item.url}));
  }
  if (type === "IMPORT_PLAYLIST") {
    const tab = await pageContext(tabId), prefs = siteSettings(await readSettings(), hostOf(tab.url));
    return importPlaylist(message.value, mediaRequest(sessionFor(tab.url, tab.url, prefs.sessionMedia)));
  }
  if (type === "QUEUE_PLAYLIST") {
    if (!Array.isArray(message.entries) || !message.entries.length) throw new Error("Select at least one entry.");
    const tab = await pageContext(tabId), prefs = siteSettings(await readSettings(), hostOf(tab.url));
    const state = await readCatalog(tabId), catalog = catalogFor(state);
    const fetchMedia = mediaRequest(sessionFor(tab.url, tab.url, prefs.sessionMedia));
    const skipSaved = message.skipSaved !== false;
    const previousGroups = new Set(skipSaved ? (await jobs.list()).filter(j => j.status === "complete" && !j.fileRemoved).map(j => j.outputGroup) : []);
    const result = {queued:0, skipped:0, active:0, errors:[]};
    for (let i = 0; i < message.entries.length; i += 4) {
      const entries = message.entries.slice(i, i + 4);
      const resolved = await Promise.allSettled(entries.map(async e => {
        const existing = e.itemId ? catalog.byId.get(e.itemId) : catalog.byId.get("youtube/" + youtubeVideoId(e.url));
        if (e.itemId || existing) return withCaptions(existing, state);
        return playlistItem(e, fetchMedia);
      }));
      const items = [];
      for (const [n, r] of resolved.entries()) {
        if (r.status === "fulfilled") items.push(r.value);
        else result.errors.push({index:i+n, message:r.reason.message});
      }
      if (items.length) {
        const added = await addItems(items, {qualityHeight:message.height}, tab, null, {skipSaved, previousGroups});
        result.queued += added.ids.length;
        result.skipped += added.skipped || 0; result.active += added.active || 0;
      }
    }
    return result;
  }
  if (type === "SAVE_CLIPS") {
    if (!Array.isArray(message.clips) || !message.clips.length) throw new Error("Mark at least one highlight.");
    const item = await getItem(tabId, itemId), tab = await pageContext(tabId);
    const prefix = defaultTitle(item, tab.title).slice(0,90);
    const options = message.clips.map(clip => {
      if (!(Number.isFinite(clip.start) && clip.start >= 0 && Number.isFinite(clip.end) && clip.end > clip.start)) throw new Error("A highlight has an invalid time range.");
      return {...message.options, intent:"download", start:clip.start, end:clip.end, name:prefix + " - " + String(clip.name || "Highlight").slice(0,110)};
    });
    return addItems(options.map(() => item), {}, tab, options);
  }
  if (type === "BATCH") {
    const ids = Array.isArray(message.ids) ? [...new Set(message.ids)] : [];
    if (!ids.length) throw new Error("Select at least one source to download.");
    const tab = await pageContext(tabId);
    const state = await readCatalog(tabId);
    const {byId} = catalogFor(state);
    const items = [...new Set(ids.map(id => byId.get(id)))].map(item => withCaptions(item, state));
    const perItem = new Map();
    for (const {id, ...options} of message.qualities || []) {
      if (byId.has(id)) perItem.set(byId.get(id).id, options);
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
    return engine({action: "inspect", kind: item.kind, url: item.url, item});
  }
  throw new Error("Unknown panel action.");
}

async function saveCapture(message, sender) {
  const {captureId, width, height, duration, hasAudio, ext} = message;
  const existing = (await jobs.list()).find(job => job.captureId === captureId && captureId);
  if (existing) {
    if (existing.status === "failed" && existing.canRetry) await jobs.control("RETRY",existing.id);
    return existing.id;
  }
  if (!["webm","mp4"].includes(ext) || !(await (await captureFile(captureId)).getFile()).size) throw new Error("The recorded file is unavailable.");
  const prefs = await readSettings();
  const filename = [prefs.folder, safeFilename(message.name || "Recording",ext)].filter(Boolean).join("/");
  const item = {kind:"capture", mediaType:"video", captureId, ext, width, height, duration, hasAudio:hasAudio === true};
  const [id] = await jobs.add([{item, options:{intent:"capture", format:ext, saveAs:prefs.saveAs}, filename,
    sourceKey:"capture/" + captureId, process:true, sessionOnly:!prefs.history || !!sender.tab?.incognito, private:!!sender.tab?.incognito}]);
  return id;
}

api.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || message.target === "engine" || sender.id !== api.runtime.id) return false;
  let work;
  if (message.type === "INSTAGRAM_MEDIA" && sender.tab) {
    work = readInstagram(sender, message);
  } else if (message.type === "YOUTUBE_MEDIA" && sender.tab) {
    work = readYoutube(sender);
  } else if (message.type === "DISCOVER" && sender.tab && Array.isArray(message.items) && (mediaUrl(sender.url) ||
      (sender.frameId > 0 && embeddedDocument.test(sender.url) && mediaUrl(sender.tab.url)))) {
    const items = message.items.filter(item => item && typeof item === "object").map(({url, mime, title, width, height, duration, hasAudio, captions, poster, alternatives, playingType}) =>
      ({url, mime, title, width, height, duration, hasAudio, captions, poster, alternatives, playingType}));
    work = discover(sender, items, message.pageCaptions, message.facts);
  } else if (sender.url === workerUrl && ["STREAM_PROGRESS","STREAM_READY","STREAM_ERROR"].includes(message.type)) {
    work = jobs.fromEngine(message);
  } else if (sender.url === recorderUrl && message.type === "SAVE_CAPTURE") {
    work = saveCapture(message, sender);
  } else if (sender.url === panelUrl || sender.url === panelUrl + "?view=side") {
    work = fromPanel(message);
  } else {
    return false;
  }
  work.then(data => respond({ok: true, data})).catch(error => respond({ok: false, error: error.message}));
  return true;
});

async function contextMenu(enabled) {
  await api.contextMenus.removeAll();
  if (enabled) api.contextMenus.create({id:"save-media", title:"Download with ReelCatch", contexts:["video","audio"], documentUrlPatterns:httpPages});
}
api.runtime.onInstalled.addListener(async () => {
  action.setBadgeBackgroundColor({color: "#246351"});
  if (!privateContext) await contextMenu((await readSettings()).contextMenu);
});
api.contextMenus.onClicked.addListener((info, tab) => {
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
    else await action.openPopup();
  })().catch(console.error);
});

api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.preferences) return;
  if (!privateContext) {
    if (changes.preferences.oldValue?.contextMenu !== changes.preferences.newValue?.contextMenu) contextMenu(changes.preferences.newValue?.contextMenu !== false).catch(console.error);
    if (changes.preferences.newValue?.history === false) jobs.forgetHistory().catch(console.error);
    else if (changes.preferences.oldValue?.restartStreams && !changes.preferences.newValue?.restartStreams) jobs.stopRecovery().catch(console.error);
  }
  void jobs.pump();
});

api.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "save-first" || tab?.id == null) return;
  try {
    const {items} = catalogFor(await readCatalog(tab.id));
    const first = items.find(i => i.kind === "hls" || i.kind === "dash") || items[0];
    if (first) await addItems([await getItem(tab.id, first.id)], {}, tab);
    else await action.openPopup();
  } catch (error) { console.error(error); }
});
// The listener wakes the worker on a clean browser launch even with no restored media tab.
api.runtime.onStartup?.addListener(async () => {
  const keep = new Set((await jobs.list()).filter(j => j.captureId && (j.restart || j.canRetry || ["queued","preparing","saving","paused"].includes(j.status))).map(j => j.captureId));
  await pruneCaptures(keep);
});
jobs.recover().catch(console.error);
