import {extensionApi, hasOffscreenDocument} from "./platform.js";
import { classifyMedia, fromResponse, isMediaFragment, safeFilename, segmentFamily } from "./discovery.js";
import {captureFile, pruneCaptures} from "./capture-store.js";
import {scanFacts} from "./diagnostics.js";
import {renewedRecipe} from "./renewal.js";
import { defaultTitle, downloadPath, hostOf, normalizeOptions, outputDetails, readSettings, siteSettings } from "./preferences.js";
import {outputKey} from "./output-key.js";
import { createJobs } from "./jobs.js";
import {importPlaylist, playlistItem} from "./playlist.js";
import {youtubePlaylistEntries, youtubePlaylistId} from "./youtube-playlist.js";
import {checkLink} from "./link-check.js";
import {recordWatchTab} from "./watch-recording.js";
import { mediaRequest, sessionFor } from "./media-request.js";
import { availableQualities, downloadSource, mediaCatalog, signedResource, watchedCard, xMediaSource } from "./catalog.js";
import {publishedYoutubeMedia, youtubeVideoId} from "./youtube.js";
import {publishedVimeoMedia, vimeoPlayerId} from "./vimeo.js";
import {publishedPlayerSources} from "./published-players.js";
import {publicMediaSite, publishedSiteData, siteMediaItems, tiktokMediaHost} from "./site-media.js";
import {publicResolverPage, knownVideoPage, samePublishedPage, resolvedSiteItem, reconcileSiteItem} from "./site-downloads.js";
import {youtubePlaybackItems, youtubeDownloadResolver} from "./youtube-downloads.js";
import {instagramPostCode, publishedInstagramMedia} from "./instagram.js";
import {pornhubVideoKey, publishedPornhubPlayer, pornhubItem} from "./pornhub.js";
import {runPlayerCommand} from "./player-request.js";
import {epornerWatchId, epornerPlaceholderId, epornerLinkSet, epornerRateMessage, epornerResolver, recoverEporner} from "./eporner.js";
import {identifyPlayingMedia} from "./player-format.js";
import {networkManifestDetector} from "./network-manifests.js";

const api = extensionApi();
const resolveYoutube = youtubeDownloadResolver(api);
const youtubeTabs = new Map();
const siteLookups = new Map();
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
const networkManifests = networkManifestDetector(async (tabId, frameId) => {
  const state = await readCatalog(tabId);
  const facts = state.scanFrames?.[frameId];
  if (!facts?.player || facts.protected) return;
  const frame = await api.webNavigation.getFrame({tabId, frameId}).catch(() => null);
  if (frame && mediaUrl(frame.url) && (!frame.documentLifecycle || frame.documentLifecycle === "active")) {
    return {url:frame.url, documentId:frame.documentId, since:state.since || 0};
  }
}, identifyPlayingMedia, record);
let creatingDocument;

function inOrder(key, operation, signal) {
  const result = (queues.get(key) || Promise.resolve()).then(operation);
  const tail = result.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  if (!signal) return result;
  return new Promise((resolve,reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, {once:true});
    result.then(resolve,reject).finally(() => signal.removeEventListener("abort", abort));
  });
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

function declaredSources(values, previous = [], playerIds = false) {
  const sources = new Map();
  const priorIds = new Map(previous.map(s => [signedResource(s.url) || s.url, s.id]));
  for (const entry of values) {
    const url = mediaUrl(entry?.url), format = url && classifyMedia(url, entry.mime);
    if (!format || sources.has(url)) continue;
    const id = (playerIds && entry.id) || priorIds.get(signedResource(url) || url) || crypto.randomUUID();
    sources.set(url, {id, url, kind:format.kind, ext:format.ext, audio:format.mediaType === "audio" || entry.audio === true,
      ...(entry.mime ? {mime:entry.mime} : {}), ...(entry.language ? {language:entry.language} : {}),
      ...(entry.inlineDash && format.kind === "dash" ? {inlineDash:entry.inlineDash} : {}),
      ...(entry.inlineHls && format.kind === "hls" ? {inlineHls:entry.inlineHls} : {}),
      ...(entry.inlineHlsChildren && format.kind === "hls" ? {inlineHlsChildren:entry.inlineHlsChildren} : {}),
      ...(playerIds && entry.codec ? {codec:entry.codec} : {}),
      width:Number(entry.width) > 0 ? Number(entry.width) : undefined, height:Number(entry.height) > 0 ? Number(entry.height) : undefined});
  }
  return [...sources.values()];
}

function addCandidate(state, data, frame) {
  let siteMatch;
  if (data.siteMediaId) {
    siteMatch = reconcileSiteItem(state.items, data, frame, state.documentId);
    data = siteMatch.data;
  }
  const url = mediaUrl(data.url);
  if (!url) return false;
  let current = siteMatch?.current || (data.instagramId && state.items.find(item => item.instagramId === data.instagramId));
  const playerKey = ["pornhubId", "epornerId", "vimeoId", "siteMediaId"].find(key => data[key]);
  const playerId = playerKey && data[playerKey];
  if (playerId) current ||= state.items.find(item => item[playerKey] === playerId && item.frame === frame);
  if (data.youtubeResolved) {
    current = state.items.find(i => i.youtubeResolved && i.youtubeId === data.youtubeId);
    if (data.youtubePageTracks && current && !current.youtubePageTracks) return false;
  }
  if (!siteMatch) current ||= state.items.find(item => item.url === url && (!data.instagramId || !item.instagramId));
  if (!current && !siteMatch) {
    const identity = signedResource(url);
    if (identity) current = state.items.find(item => item.frame === frame && signedResource(item.url) === identity);
  }
  const format = data.kind ? {kind: data.kind, ext: data.ext, mediaType: data.mediaType} : classifyMedia(url, data.mime);
  if (!current && !format) return false;
  if (!current && data.fetched && format.kind === "file") {
    // A player that fetches three numbered siblings in one frame is reading a stream in pieces.
    // The pieces are not separate videos. Later pieces from the same server are recognized at once.
    const family = segmentFamily(url), server = frame + " " + new URL(url).origin;
    const known = family && (state.segmentFamilies?.includes(family) || state.segmentServers?.includes(server));
    const pieces = family && !known ? state.items.filter(i => i.fetched && i.frame === frame && segmentFamily(i.url) === family) : [];
    if (known || pieces.length >= 2) {
      const before = state.items.length;
      state.items = state.items.filter(i => !(i.fetched && i.frame === frame && segmentFamily(i.url) && server === frame + " " + new URL(i.url).origin));
      if (!known) {
        state.segmentFamilies = [...(state.segmentFamilies || []), family].slice(-24);
        state.segmentServers = [...new Set([...(state.segmentServers || []), server])].slice(-8);
      }
      const changed = !known || !state.fragments || state.items.length !== before;
      state.fragments = true;
      return changed;
    }
  }
  const item = current || {id: data.instagramId || crypto.randomUUID(), url, ...format};
  let dirty = !current;
  if (!current && data.fetched && format.kind === "file") item.fetched = true;
  else if (current?.fetched && !data.fetched) { delete item.fetched; dirty = true; }
  const previousSources = item.declaredSources;
  const previousAliases = item.sourceAliases;
  if (data.youtubeResolved) {
    if (!item.youtubeResolved) { item.youtubeResolved = true; dirty = true; }
    if (Boolean(data.youtubePageTracks) !== Boolean(item.youtubePageTracks)) {
      if (data.youtubePageTracks) item.youtubePageTracks = true; else delete item.youtubePageTracks;
      dirty = true;
    }
    if (item.inlineDash !== data.inlineDash) { item.inlineDash = data.inlineDash; dirty = true; }
    if (data.originalLanguage !== item.originalLanguage) { item.originalLanguage = data.originalLanguage; dirty = true; }
    for (const field of ["youtubeExtra", "youtubeHeights"]) {
      if (JSON.stringify(item[field]) !== JSON.stringify(data[field])) { item[field] = data[field]; dirty = true; }
    }
  }
  if (item.url !== url) {
    if (playerId) { delete item.bytes; delete item.filename; }
    item.url = url; delete item.manifestChildren; delete item.declaredSources; dirty = true;
  }
  const playerItem = item.pornhubId || item.epornerId || item.vimeoId || item.siteMediaId;
  if (frame && item.frame !== frame && (!playerItem || playerId)) { item.frame = frame; dirty = true; }
  if (siteMatch) {
    for (const key of ["siteMediaId","sitePage","siteDesktop","siteDesktopId","siteInputs","sourceAliases","inlineDash","inlineHls","inlineHlsChildren","originalLanguage","siteTransfer"]) {
      if (JSON.stringify(item[key]) === JSON.stringify(data[key])) continue;
      if (data[key] === undefined) delete item[key]; else item[key] = data[key];
      dirty = true;
    }
    if (format.kind !== "file" && (item.width || item.height)) { delete item.width; delete item.height; dirty = true; }
  }
  if (data.vimeoId) {
    if (item.vimeoId !== data.vimeoId) { item.vimeoId = data.vimeoId; dirty = true; }
    if (JSON.stringify(data.sourceAliases) !== JSON.stringify(item.sourceAliases)) { item.sourceAliases = data.sourceAliases; dirty = true; }
    if (format.kind !== "file" && (item.width || item.height)) { delete item.width; delete item.height; dirty = true; }
  }
  if (data.epornerId) {
    if (item.epornerId !== data.epornerId || JSON.stringify(item.epornerLoginHeights) !== JSON.stringify(data.epornerLoginHeights)) dirty = true;
    item.epornerId = data.epornerId;
    item.epornerLoginHeights = data.epornerLoginHeights;
    if (item.epornerCheckedUntil !== data.epornerCheckedUntil || item.epornerLinks !== data.epornerLinks) dirty = true;
    item.epornerCheckedUntil = data.epornerCheckedUntil;
    item.epornerLinks = data.epornerLinks;
  }
  // A file that only its page can read keeps the newest page that played it.
  if (data.siteTransfer && !siteMatch && JSON.stringify(item.siteTransfer) !== JSON.stringify(data.siteTransfer)) { item.siteTransfer = data.siteTransfer; dirty = true; }
  if (data.pornhubId) {
    if (item.pornhubId !== data.pornhubId || item.hasMaster !== data.hasMaster) dirty = true;
    item.pornhubId = data.pornhubId;
    item.hasMaster = data.hasMaster;
    if (JSON.stringify(item.pornhubPage) !== JSON.stringify(data.pornhubPage)) { item.pornhubPage = data.pornhubPage; dirty = true; }
    if (data.hasMaster && (item.width || item.height)) { delete item.width; delete item.height; dirty = true; }
  }
  if (data.instagramId) {
    for (const key of ["instagramId","hasMaster","inlineDash","renditions","manifestChildren"]) {
      if (JSON.stringify(item[key]) === JSON.stringify(data[key])) continue;
      if (data[key] === undefined) delete item[key]; else item[key] = data[key];
      dirty = true;
    }
  }
  if (Array.isArray(data.alternatives) && !item.instagramId && (!playerItem || playerId)) {
    const alternatives = declaredSources(data.alternatives, previousSources, !!playerId);
    if ((alternatives.length > 1 || playerId) && alternatives.some(s => s.url === url)) {
      if (JSON.stringify(alternatives) !== JSON.stringify(item.declaredSources)) { item.declaredSources = alternatives; dirty = true; }
      if (playerId && previousSources) {
        const retired = new Set([...previousSources.map(s => s.url), ...(previousAliases || [])]);
        for (const s of alternatives) retired.delete(s.url);
        for (const alias of data.sourceAliases || []) retired.delete(alias);
        state.items = state.items.filter(raw => raw === item || raw.frame !== frame || raw.declaredSources?.length || !retired.has(raw.url));
      }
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
  // The page scan tells whether an address is the hover preview of another page's video. A network sighting does not change it.
  if (data.thumbnailPreview === true && !item.thumbnailPreview) { item.thumbnailPreview = true; dirty = true; }
  else if (data.thumbnailPreview === false && item.thumbnailPreview) { delete item.thumbnailPreview; dirty = true; }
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
    if (source.frameId === 0 && items.some(i => i.pornhubId && i.pornhubId !== pornhubVideoKey(state.pageUrl))) return;
    if (source.frameId === 0 && items.some(i => i.epornerId && i.epornerId !== epornerWatchId(state.pageUrl))) return;
    if (source.frameId === 0 && items.some(i => i.vimeoId && i.vimeoId !== vimeoPlayerId(state.pageUrl))) return;
    if (source.frameId === 0 && items.some(i => i.siteMediaId) && state.pageUrl && mediaUrl(source.url) !== mediaUrl(state.pageUrl)) return;
    if (source.timeStamp && state.since && source.timeStamp < state.since) return;
    if (source.frameId === 0 && source.documentId && state.documentId && source.documentId !== state.documentId) return;
    if ((source.frameId > 0 && source.documentId) || source.verifyDocument) {
      const frame = await api.webNavigation.getFrame({tabId: id, frameId: source.frameId}).catch(() => null);
      if (frame) {
        if ((source.documentId && frame.documentId !== source.documentId) || (!source.documentId && frame.url !== source.url) ||
            (frame.documentLifecycle && frame.documentLifecycle !== "active")) return;
        if (items.some(i => i.vimeoId && i.vimeoId !== vimeoPlayerId(frame.url))) return;
        if (items.some(i => i.siteMediaId) && mediaUrl(source.url) !== mediaUrl(frame.url)) return;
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
      // The frame key matches the frame of this document's media items.
      const next = {...scanFacts(facts), frame};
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
  if (facts?.player && !facts.protected) await networkManifests.check(tabId, sender.frameId || 0);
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
    networkManifests.clear(details.tabId, details.frameId);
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
    networkManifests.clear(details.tabId);
    fragmentTabs.delete(details.tabId);
    const state = {pageUrl: url, documentId: details.documentId, since: details.timeStamp, items: []};
    // A page can rewrite its address while it stays on one video. A lookup that still runs for that video stays visible.
    const lookup = previous.youtubeResolution;
    if (lookup?.phase === "loading" && lookup.videoId === youtubeVideoId(url) && youtubeTabs.has(details.tabId + "/" + lookup.videoId)) {
      state.youtubeResolution = lookup;
    }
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
  networkManifests.clear(id);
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
  // Players read stream pieces with fetch or XMLHttpRequest. A media element reads a whole file itself.
  if (item && details.type === "xmlhttprequest") item.fetched = true;
  // TikTok's video servers answer only TikTok pages. A file its player read downloads through that page.
  if (item && tiktokMediaHost(item.url) && /^https:\/\/(?:www|m)\.tiktok\.com$/.test(details.initiator || "")) {
    item.siteTransfer = {key:"tiktok", tabId:details.tabId, frameId:details.frameId, documentId:details.documentId, origin:details.initiator};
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
  } else networkManifests.observe(details)?.catch(console.error);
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
    await api.scripting.executeScript({target, files:["player-page.js","scan.js"]});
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

function senderTarget({tab, documentId, frameId}) {
  return documentId ? {tabId:tab.id, documentIds:[documentId]} : {tabId:tab.id, frameIds:[frameId ?? 0]};
}

async function readYoutube(sender) {
  const expected = youtubeVideoId(sender.url || (sender.frameId === 0 && sender.tab.url));
  if (!expected) return;
  const target = senderTarget(sender);
  const [page] = await api.scripting.executeScript({target,world:"MAIN",func:publishedYoutubeMedia,args:[expected,null,true]});
  const items = youtubePlaybackItems(page?.result, expected).map(item => ({...item, youtubeFrameId:sender.frameId}));
  if (items.length) await record(sender.tab.id, items, sender);
}

function readYoutubeDownloads(tab, fresh = false) {
  const videoId = youtubeVideoId(tab.url);
  if (!videoId) return;
  const key = tab.id + "/" + videoId;
  if (youtubeTabs.has(key)) return youtubeTabs.get(key);
  const status = (phase, message = "") => inOrder(catalogKey(tab.id), async () => {
    const state = await readCatalog(tab.id);
    if (youtubeVideoId(state.pageUrl || tab.url) !== videoId) return;
    state.youtubeResolution = {videoId, phase, message, at:Date.now()};
    await storeCatalog(tab.id, state);
  });
  const run = async () => {
    const previous = (await readCatalog(tab.id)).youtubeResolution;
    if (!fresh && previous?.videoId === videoId && previous.phase !== "loading" &&
        Date.now() - previous.at < (previous.phase === "ready" ? 900000 : 30000)) return;
    await status("loading");
    try {
      const source = await resolveYoutube(videoId);
      if (youtubeVideoId((await pageContext(tab.id)).url) !== videoId) return;
      await record(tab.id, [{...source, youtubeFrameId:0}], {tab, frameId:0});
      await status("ready");
    } catch (error) {
      const missing = /native (?:messaging host|application)|specified native|no such application|host.*forbidden/i.test(error.message);
      await status(missing ? "missing" : "error", String(error.message).slice(0,200));
    }
  };
  const pending = run().finally(() => youtubeTabs.delete(key));
  youtubeTabs.set(key, pending);
  return pending;
}

// Any page can embed YouTube players. Each embed resolves through its own video ID and keeps its frame.
async function readYoutubeEmbeds(tab, fresh = false) {
  const frames = await api.webNavigation.getAllFrames({tabId:tab.id}).catch(() => null);
  const watch = youtubeVideoId(tab.url), embeds = new Map();
  for (const frame of frames || []) {
    const videoId = frame.frameId > 0 && (!frame.documentLifecycle || frame.documentLifecycle === "active") && youtubeVideoId(frame.url);
    if (videoId && videoId !== watch && !embeds.has(videoId)) embeds.set(videoId, frame.frameId);
    if (embeds.size === 4) break;
  }
  await Promise.all([...embeds].map(([videoId, frameId]) => {
    const key = tab.id + "/" + videoId;
    if (youtubeTabs.has(key)) return youtubeTabs.get(key);
    const embedded = async () => {
      const frame = await api.webNavigation.getFrame({tabId:tab.id, frameId}).catch(() => null);
      return frame && youtubeVideoId(frame.url) === videoId && (!frame.documentLifecycle || frame.documentLifecycle === "active") ? frame : null;
    };
    const mark = phase => inOrder(catalogKey(tab.id), async () => {
      const state = await readCatalog(tab.id);
      if (!await embedded()) return;
      state.youtubeEmbeds = {...state.youtubeEmbeds, [videoId]:{phase, at:Date.now()}};
      await storeCatalog(tab.id, state);
    });
    const run = async () => {
      const previous = (await readCatalog(tab.id)).youtubeEmbeds?.[videoId];
      if (!fresh && previous && previous.phase !== "loading" && Date.now() - previous.at < (previous.phase === "ready" ? 900000 : 30000)) return;
      await mark("loading");
      try {
        const source = await resolveYoutube(videoId);
        const frame = await embedded();
        if (!frame) return;
        await record(tab.id, [{...source, youtubeFrameId:frameId}], {tab, frameId, documentId:frame.documentId, url:frame.url});
        await mark("ready");
      } catch { await mark("error"); }
    };
    const pending = run().finally(() => youtubeTabs.delete(key));
    youtubeTabs.set(key, pending);
    return pending;
  }));
}

// A download that starts while a lookup is running waits for it, so it uses the complete quality list.
async function settleLookups(tabId, items) {
  const running = items.filter(item => item?.youtubeId && !item.youtubeResolved).map(item => youtubeTabs.get(tabId + "/" + item.youtubeId)).filter(Boolean);
  if (items.some(item => item?.siteMediaId && !item.siteDesktop)) {
    for (const [key, lookup] of siteLookups) if (JSON.parse(key)[0] === tabId) running.push(lookup);
  }
  if (!running.length) return false;
  await Promise.race([Promise.allSettled(running), new Promise(resolve => setTimeout(resolve, 70000))]);
  return true;
}

// The lookup takes several seconds. On a watch page it starts soon after the video loads,
// so the quality list is ready when the panel opens. A person can turn this off in Settings.
let resolverAbsent = false;
function prepareYoutube(tab) {
  const videoId = youtubeVideoId(tab?.url);
  if (!videoId || privateContext || resolverAbsent || new URL(tab.url).pathname !== "/watch") return;
  setTimeout(async () => {
    try {
      if (!(await readSettings()).prepareQualities) return;
      const current = await pageContext(tab.id);
      if (youtubeVideoId(current.url) !== videoId) return;
      await readYoutubeDownloads(current);
      if ((await readCatalog(tab.id)).youtubeResolution?.phase === "missing") resolverAbsent = true;
    } catch { /* The tab can close while the timer runs. */ }
  }, 2500);
}

async function readSiteDownloads(tab, fresh = false, whenEmpty = false) {
  const page = publicResolverPage(tab.url);
  if (!page || /(^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(new URL(page).hostname)) return;
  // The resolver's TikTok links belong to its own session. The browser cannot use them.
  if (publicMediaSite(page) === "tiktok") return;
  // Opening the panel on an unlisted site asks the resolver only when the page scan found nothing to download.
  const quiet = !fresh && !knownVideoPage(page);
  if (quiet && !whenEmpty) return;
  const state = await readCatalog(tab.id);
  if (state.scanFrames?.[0]?.protected || (quiet && catalogFor(state).items.length)) return;
  const vimeo = vimeoPlayerId(page), instagram = instagramPostCode(page);
  const pornhub = pornhubVideoKey(page), eporner = epornerWatchId(page);
  if (state.items.some(item => (item.frame === "frame-0" || item.frame === state.documentId) &&
      ((vimeo && item.vimeoId === vimeo) || (instagram && item.instagramId?.startsWith("instagram/" + instagram + "/")) ||
       (pornhub && item.pornhubId === pornhub) || (eporner && item.epornerId === eporner)))) return;
  const key = JSON.stringify([tab.id, state.documentId || state.since, page]);
  if (siteLookups.has(key)) return siteLookups.get(key);
  const previous = state.siteResolution;
  if (!fresh && previous?.page === page && previous.phase !== "loading" &&
      Date.now() - previous.at < (previous.phase === "ready" ? 900000 : previous.quiet ? 600000 : 30000)) return;
  const active = current => mediaUrl(current.pageUrl || tab.url) === page &&
    (!state.documentId || state.documentId === current.documentId) && state.since === current.since;
  const status = (phase, message = "") => inOrder(catalogKey(tab.id), async () => {
    const current = await readCatalog(tab.id);
    if (!active(current)) return;
    current.siteResolution = {page, phase, message, at:Date.now(), ...(quiet ? {quiet:true} : {})};
    await storeCatalog(tab.id, current);
  });
  const run = async () => {
    await status("loading");
    try {
      const result = await api.runtime.sendNativeMessage("org.reelcatch.youtube", {pageUrl:page});
      const source = resolvedSiteItem(result, page);
      const current = await readCatalog(tab.id);
      if (!active(current) || publicResolverPage((await pageContext(tab.id)).url) !== page) return;
      const observed = current.items.filter(i => i.siteMediaId && !i.siteDesktop &&
        (i.frame === "frame-0" || i.frame === current.documentId) && samePublishedPage(i.sitePage, page));
      // A gallery can have several independent videos under one permalink. Only attach a resolver result to an identified member.
      if (!observed.length || reconcileSiteItem(observed, source, current.documentId || "frame-0", current.documentId).current) {
        await record(tab.id, [source], {tab, frameId:0, url:page, documentId:current.documentId,
          timeStamp:Date.now(), verifyDocument:true});
      }
      await status("ready");
    } catch (error) {
      const missing = /native (?:messaging host|application)|specified native|no such application|host.*forbidden|included setup/i.test(error.message);
      await status(missing ? "missing" : "error", String(error.message).slice(0,200));
    }
  };
  const pending = run().finally(() => siteLookups.delete(key));
  siteLookups.set(key, pending);
  return pending;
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
  const target = senderTarget(sender);
  const [page] = await api.scripting.executeScript({target, func:publishedInstagramMedia, args:[codes, lookup]});
  if (page?.result?.length) await record(sender.tab.id, page.result, sender);
}

async function readVimeo(sender) {
  const expected = vimeoPlayerId(sender.url);
  if (!expected) return [];
  const timeStamp = Date.now();
  const target = senderTarget(sender);
  const [page] = await api.scripting.executeScript({target, world:"MAIN", func:publishedVimeoMedia, args:[expected]});
  const item = page?.result;
  const format = item && classifyMedia(item.url, item.mime);
  if (!format) return [];
  await record(sender.tab.id, [{...item, ...format}], {...sender, timeStamp, verifyDocument:true});
  return item.alternatives.map(s => s.url);
}

async function readPlayerSources(sender, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 32 || ids.some(id => typeof id !== "string" || !id)) return [];
  const target = senderTarget(sender);
  const [page] = await api.scripting.executeScript({target, world:"MAIN", func:publishedPlayerSources, args:[ids]});
  return page?.result || [];
}

async function readSiteMedia(sender) {
  const site = publicMediaSite(sender.url);
  if (!site) return [];
  const timeStamp = Date.now();
  const [page] = await api.scripting.executeScript({target:senderTarget(sender), world:"MAIN", func:publishedSiteData, args:[site]});
  const items = siteMediaItems(page?.result, sender.url);
  // TikTok's video servers answer only its own pages. Each download reads through this tab.
  if (site === "tiktok") for (const item of items) {
    item.siteTransfer = {key:"tiktok", tabId:sender.tab.id, frameId:sender.frameId ?? 0, documentId:sender.documentId, origin:new URL(sender.url).origin};
  }
  if (items.length) await record(sender.tab.id, items, {...sender, timeStamp, verifyDocument:true});
  return items.flatMap(item => [item.url, ...(item.alternatives || []).map(s => s.url)]);
}

const pendingPornhub = new Map();
function readPornhub(sender) {
  const pageUrl = sender.url, key = pornhubVideoKey(pageUrl);
  if (!key) return Promise.resolve([]);
  const tabId = sender.tab.id, frameId = sender.frameId ?? 0;
  const token = JSON.stringify([tabId, sender.documentId || frameId, key]);
  if (pendingPornhub.has(token)) return pendingPornhub.get(token);
  const target = senderTarget(sender);
  const run = api.scripting.executeScript({target, world:"MAIN", func:publishedPornhubPlayer, args:[key]}).then(async ([page]) => {
    const item = pornhubItem(pageUrl, page?.result);
    if (!item) return [];
    item.pornhubPage = {key, tabId, frameId, documentId:sender.documentId, origin:new URL(pageUrl).origin};
    await record(tabId, [item], {...sender, frameId, verifyDocument:true});
    return item.alternatives.map(s => s.url);
  }).finally(() => pendingPornhub.delete(token));
  pendingPornhub.set(token, run);
  return run;
}

const findEporner = epornerResolver(fetch, Date.now, until => { void api.storage.session.set({epornerRetryAt:until}).catch(() => {}); });
async function resolveEporner(key, links, fresh) {
  const {epornerRetryAt} = await api.storage.session.get("epornerRetryAt");
  if (epornerRetryAt > Date.now()) throw Error(epornerRateMessage(epornerRetryAt));
  return findEporner(key, links, fresh);
}
async function readEporner(sender, message) {
  const key = epornerWatchId(sender.url);
  if (!key) return [];
  const links = Array.isArray(message.links) ? message.links : [];
  const catalog = await readCatalog(sender.tab.id);
  const frame = sender.documentId || "frame-"+(sender.frameId || 0);
  const prior = catalog.items.find(item => item.epornerId === key && item.frame === frame);
  if (!catalog.epornerNotice && prior?.epornerCheckedUntil > Date.now() && prior.epornerLinks === epornerLinkSet(links)) {
    return prior.declaredSources.map(r=>r.url);
  }
  const notice = value => sender.frameId === 0 && inOrder(catalogKey(sender.tab.id),async () => {
    const state = await readCatalog(sender.tab.id);
    if (epornerWatchId(state.pageUrl) !== key || (sender.documentId && state.documentId && sender.documentId !== state.documentId) || state.epornerNotice === value) return;
    state.epornerNotice = value;
    await storeCatalog(sender.tab.id,state);
  });
  let source;
  try { source = await resolveEporner(key, links); }
  catch (error) { await notice(error.message); return []; }
  await record(sender.tab.id, [{...source,title:message.title,poster:message.poster}], {...sender,verifyDocument:true});
  await notice(source.notice || "");
  return source.alternatives.map(r=>r.url);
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
  const ep = epornerPlaceholderId(recipe.item.url) || recipe.item.epornerId;
  if (ep) return recoverEporner(recipe, await resolveEporner(ep, [], !epornerPlaceholderId(recipe.item.url)));
  if (recipe.watch) {
    const {card} = await findWatchSource(recipe, AbortSignal.timeout(25000));
    return renewedRecipe(recipe, {items:[card], byId:new Map([[card.id,card]])}, choice);
  }
  async function scanSource() {
    const tab = await pageContext(recipe.sourceTabId);
    if (!recipe.pageUrl || mediaUrl(tab.url) !== recipe.pageUrl || !!tab.incognito !== !!recipe.private) {
      throw new Error("Reopen the original video page to get a fresh link.");
    }
    const observed = await rescan(tab.id, true);
    if (recipe.item.siteDesktopId) await readSiteDownloads(tab, true);
    if (youtubeVideoId(tab.url)) {
      const state = await readCatalog(tab.id);
      await readYoutube({tab, frameId:0, documentId:state.documentId});
      if (recipe.item.youtubeResolved) await readYoutubeDownloads(tab, true);
    }
    const currentTab = await pageContext(tab.id);
    if (mediaUrl(currentTab.url) !== recipe.pageUrl) throw new Error("The original tab changed during recovery.");
    return {catalog:catalogFor(await readCatalog(tab.id)), observed};
  }
  const first = await scanSource();
  try {
    const next = renewedRecipe(recipe, first.catalog, choice, first.observed);
    if (next.item.url !== recipe.item.url || next.item.inlineDash !== recipe.item.inlineDash || next.item.inlineHls !== recipe.item.inlineHls ||
        JSON.stringify(next.item.inlineHlsChildren) !== JSON.stringify(recipe.item.inlineHlsChildren)) return next;
  } catch { /* The player may still be replacing an expired address. */ }
  // Background tabs can publish their replacement on a throttled player timer.
  await new Promise(resolve => setTimeout(resolve, 2000));
  const last = await scanSource();
  return renewedRecipe(recipe, last.catalog, choice, last.observed);
}
const jobs = createJobs(engine, release, privateContext, () => backgroundPage ? Boolean(pageEngine) : hasOffscreenDocument(api), refreshRecipe, prepareWatch);
api.downloads.onChanged.addListener(delta => jobs.nativeChanged(delta).catch(console.error));

async function pageContext(tabId) {
  return Number.isInteger(tabId) ? api.tabs.get(tabId).catch(() => ({})) : {};
}

async function listFromTab(tab, listId) {
  const [page] = await api.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]}, world:"MAIN", func:youtubePlaylistEntries, args:[listId]}).catch(() => []);
  return page?.result;
}

async function findWatchSource(recipe, signal, recordProgress) {
  const {watch, options, pageUrl} = recipe, id = youtubeVideoId(pageUrl);
  const fetchMedia = mediaRequest(watch.sessionOrigin);
  let problem = "YouTube only offered in-player playback. Select this video with playback recording enabled to save a WebM.";
  const checked = new Map();
  async function usable(card) {
    if (card?.youtubeId !== id) return false;
    const chosen = downloadSource(card, options).item;
    if (chosen.mediaType === "audio" && !["mp3","m4a"].includes(options.format)) return false;
    if (chosen.kind !== "file") return true;
    if (!checked.has(chosen.url)) {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
      checked.set(chosen.url, await checkLink(chosen, options, timeout, fetchMedia));
    }
    const result = checked.get(chosen.url);
    if (!result.ok) problem = result.message;
    return result.ok;
  }
  async function inTab(tab) {
    if (youtubeVideoId(tab.url) !== id || !!tab.incognito !== recipe.private) return;
    await readYoutube({tab, frameId:0}).catch(() => {});
    const state = await readCatalog(tab.id);
    const card = catalogFor(state).byId.get("youtube/" + id);
    if (await usable(card) && youtubeVideoId((await pageContext(tab.id)).url) === id) return card;
  }
  const open = await api.tabs.query({url:["https://*.youtube.com/*","https://youtube.com/*"]});
  let openSource;
  for (const tab of open.filter(t => youtubeVideoId(t.url) === id && !!t.incognito === recipe.private)) {
    signal.throwIfAborted();
    const card = await inTab(tab);
    if (card?.youtubeResolved && !card.youtubePageTracks) return {card, tab};
    if (card && (!openSource || card.hasMaster || (card.height || 0) > (openSource.card.height || 0))) openSource = {card, tab};
  }
  try {
    signal.throwIfAborted();
    const card = await playlistItem({url:pageUrl}, fetchMedia, signal, resolveYoutube);
    if (await usable(card)) {
      if (openSource && !card.youtubeResolved && (openSource.card.hasMaster || (openSource.card.height || 0) >= (card.height || 0))) return openSource;
      return {card};
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!openSource && !error.playerOnly) throw error;
  }
  if (openSource) return openSource;
  // A loaded player can publish complete files or manifests absent from the watch HTML.
  // An existing watch tab belongs to the user. Never navigate, mute or close it.
  const recordPlayback = watch.recordPlayback && recordProgress;
  if (!recordPlayback && (!watch.readPlayer || open.some(t => youtubeVideoId(t.url) === id && !!t.incognito === recipe.private))) throw new Error(problem);
  const windows = await api.windows.getAll({windowTypes:["normal"]});
  const matching = windows.filter(w => !!w.incognito === recipe.private);
  const host = matching.find(w => w.id === watch.windowId) || matching[0];
  if (!host) throw new Error(problem);
  signal.throwIfAborted();
  const temp = await api.tabs.create({windowId:host.id, active:false, url:"about:blank"});
  let recordingTab = false;
  try {
    await api.tabs.update(temp.id, {muted:true, url:pageUrl});
    const end = Date.now() + 9000;
    for (;;) {
      signal.throwIfAborted();
      const tab = await pageContext(temp.id);
      const destination = tab.pendingUrl || tab.url;
      if (tab.id == null || tab.active || (destination && destination !== "about:blank" && youtubeVideoId(destination) !== id)) break;
      const card = await inTab(tab);
      if (card) return {card};
      if (Date.now() >= end) {
        if (recordPlayback && youtubeVideoId(tab.url) === id) {
          recordProgress(0,0,"waiting-playback");
          const recording = await inOrder("playback:" + host.id, async () => {
            signal.throwIfAborted();
            const current = await pageContext(temp.id);
            if (youtubeVideoId(current.url) !== id) throw new Error("The playback tab changed before recording started.");
            // Both browsers defer starting a player in a tab that has never been foregrounded.
            await api.tabs.update(temp.id, {active:true});
            recordingTab = true;
            return recordWatchTab(api, temp.id, id, signal, recordProgress);
          }, signal);
          return {recording};
        }
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  } finally {
    const tab = await pageContext(temp.id);
    const destination = tab.pendingUrl || tab.url;
    if (tab.id != null && (recordingTab || !tab.active) && (!destination || destination === "about:blank" || youtubeVideoId(destination) === id)) await api.tabs.remove(tab.id).catch(() => {});
  }
  throw new Error(problem);
}

async function prepareWatch(recipe, signal, batch, recordProgress) {
  const {card, tab, recording} = await findWatchSource(recipe, signal, recordProgress);
  if (recording) {
    const item = {...recording,title:recipe.item.title};
    const options = {...recipe.options, format:"webm", intent:"capture", audioLanguage:"", qualityLabel:item.height + "p"};
    const filename = downloadPath(item, options, recipe.watch.settings, {host:recipe.site, pageTitle:item.title});
    return {...recipe, item, options, filename, copyOriginal:false, process:true,
      renditionKey:await outputKey([recipe.outputGroup,"playback",item.height,item.width])};
  }
  signal.throwIfAborted();
  const source = {id:tab?.id, url:recipe.pageUrl, title:recipe.watch.title || card.title, incognito:recipe.private};
  const resolved = await makeRecipe({...card, title:recipe.watch.title || card.title}, recipe.options, recipe.watch.settings, source,
    selector => readPageText(source.id, selector), batch);
  return {...resolved, watch:recipe.watch, playlistKey:recipe.playlistKey};
}

async function selectedDownload(card, requested, pageUrl, prefs) {
  let choice = requested.choice;
  if (choice === "auto" && card.declaredSources?.some(s => s.url !== card.url && (s.kind === "hls" || s.kind === "dash"))) {
    const selected = await engine({action:"group-choice", item:card, options:requested,
      sessionOrigin:sessionFor(pageUrl, pageUrl, prefs.sessionMedia)});
    if (typeof selected === "string" && selected) choice = selected;
  }
  return downloadSource(card, {...requested, choice});
}

async function makeRecipe(card, input, settings, tab, pageText, batch) {
  const placeholder = epornerPlaceholderId(card.url);
  if (placeholder) {
    const official = await resolveEporner(placeholder);
    [card] = mediaCatalog([{...card,...official,declaredSources:official.alternatives}]).items;
  }
  const site = hostOf(mediaUrl(tab.url)) || hostOf(card.url);
  const prefs = siteSettings(settings, site);
  const requested = normalizeOptions(input, prefs);
  const selected = await selectedDownload(card, requested, tab.url, prefs);
  const {manifestChildren, siteInputs, ...item} = selected.item;
  if (requested.audioTags && !item.poster && tab.id != null) {
    const pictures = await pageArtwork(tab.id, card.id).catch(() => []);
    item.poster = pictures.find(url => mediaUrl(url));
  }
  if (card.pagePreviewId && !item.title && tab.title) item.title = tab.title.replace(/ - YouTube$/, "");
  const options = {...selected.options, audioLanguage:selected.options.audioLanguage || item.originalLanguage || "",
    sessionOrigin:sessionFor(tab.url, item.url, prefs.sessionMedia)};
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
  const route = selected.routeId || (!card.hasMaster && card.renditions?.find(r => r.url === item.url)?.id) || "";
  const [sourceKey, outputGroup] = await Promise.all([outputKey(identity), outputKey([asset, route, transform])]);
  const savedKey = await outputKey([outputGroup, choice, choice === "auto" && item.kind !== "file" ? qualityHeight : 0]);
  let resolved = item.kind === "file" ? "source" : options.choice !== "auto" ? options.choice : "";
  if (!resolved && item.kind !== "watch" && batch?.previousGroups?.has(outputGroup)) {
    resolved = await engine({action:"resolution", item, options}).catch(() => "");
  }
  const renditionKey = resolved ? await outputKey([outputGroup, resolved]) : "";
  const legacyKey = batch?.skipSaved && !options.audioTags && options.format !== "mp3" ? await outputKey(identity, true) : "";
  const pageUrl = mediaUrl(tab.url) || (card.epornerId ? "https://www.eporner.com/video-"+card.epornerId+"/" : undefined);
  return {item, options, filename, site, process:true, copyOriginal:!process, cardId:card.id, routeId:route, sourceKey, savedKey, outputGroup, renditionKey, legacyKey, sourceTabId: tab.id, pageUrl,
    private: !!tab.incognito, sessionOnly: !prefs.history || !!tab.incognito};
}

async function readPageText(tabId, selector) {
  const result = await api.scripting.executeScript({target:{tabId},
    func:value => document.querySelector(value)?.textContent?.trim().slice(0,230) || "", args:[selector]}).catch(() => []);
  return result[0]?.result || "";
}

async function addItems(items, options, tab, perItem, batch) {
  const settings = await readSettings();
  const matches = new Map(), recipes = [];
  function pageText(selector) {
    if (!matches.has(selector)) matches.set(selector, readPageText(tab.id, selector));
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
    const tab = await pageContext(tabId);
    // The lookup does not depend on the page scan. Both run together.
    const watch = youtubeVideoId(tab.url) ? Promise.resolve(readYoutubeDownloads(tab, !!message.fresh)).catch(() => {}) : null;
    await rescan(tabId);
    if (message.fresh) {
      const state = await readCatalog(tabId);
      if (youtubeVideoId(tab.url)) await readYoutube({tab, frameId:0, documentId:state.documentId});
    }
    await Promise.all([
      watch || readSiteDownloads(tab, !!message.fresh, true),
      readYoutubeEmbeds(tab, !!message.fresh)]);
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
    const selected = await selectedDownload(item, normalizeOptions(message.options, prefs), tab.url, prefs);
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
    const tab = await pageContext(tabId), listId = youtubePlaylistId(tab.url);
    if (listId) {
      const visible = await listFromTab(tab, listId);
      if (visible?.entries.length && !visible.partial) return visible;
      const prefs = siteSettings(await readSettings(), hostOf(tab.url));
      const published = await importPlaylist(tab.url, mediaRequest(sessionFor(tab.url, tab.url, prefs.sessionMedia))).catch(error => {
        if (visible?.entries.length) return visible;
        throw error;
      });
      return visible?.entries.length > published.entries.length && published.partial ? visible : published;
    }
    return catalogFor(await readCatalog(tabId)).items.map(item => ({itemId:item.id, title:item.title || item.filename, url:item.url}));
  }
  if (type === "IMPORT_PLAYLIST") {
    const tab = await pageContext(tabId), prefs = siteSettings(await readSettings(), hostOf(tab.url));
    const listId = youtubePlaylistId(message.value);
    if (listId && listId === youtubePlaylistId(tab.url)) return fromPanel({type:"PLAYLIST_ENTRIES",tabId});
    return importPlaylist(message.value, mediaRequest(sessionFor(tab.url, tab.url, prefs.sessionMedia)));
  }
  if (type === "QUEUE_PLAYLIST") {
    if (!Array.isArray(message.entries) || !message.entries.length) throw new Error("Select at least one entry.");
    const tab = await pageContext(tabId), settings = await readSettings(), prefs = siteSettings(settings, hostOf(tab.url));
    const state = await readCatalog(tabId), catalog = catalogFor(state);
    const fetchMedia = mediaRequest(sessionFor(tab.url, tab.url, prefs.sessionMedia));
    const skipSaved = message.skipSaved !== false;
    const previousGroups = new Set(skipSaved ? (await jobs.list()).filter(j => j.status === "complete" && !j.fileRemoved).map(j => j.outputGroup) : []);
    const result = {queued:0, skipped:0, active:0, errors:[]};
    const batch = {skipSaved, previousGroups}, input = {qualityHeight:message.height};
    const recipes = [], matches = new Map();
    const pageText = selector => {
      if (!matches.has(selector)) matches.set(selector, readPageText(tab.id, selector));
      return matches.get(selector);
    };
    for (let i = 0; i < message.entries.length; i += 12) {
      const entries = message.entries.slice(i, i + 12);
      const resolved = await Promise.allSettled(entries.map(async e => {
        if (e.unavailable) throw new Error("YouTube marked this video unavailable.");
        const videoId = youtubeVideoId(e.url);
        if (videoId && !e.itemId) {
          const url = "https://www.youtube.com/watch?v=" + videoId;
          const title = String(e.title || "").trim().slice(0,300);
          const target = {url, title:title || videoId, incognito:!!tab.incognito};
          const item = {kind:"watch", id:"youtube/" + videoId, url, title:target.title};
          const recipe = await makeRecipe(item, input, settings, target, pageText);
          const {rules, ...effective} = siteSettings(settings, hostOf(url));
          recipe.watch = {title, windowId:tab.windowId, settings:{...effective,rules:[]}, sessionOrigin:sessionFor(url,url,effective.sessionMedia),
            readPlayer:message.readPlayer !== false, recordPlayback:message.recordPlayback === true, skipSaved};
          recipe.playlistKey = recipe.watch.recordPlayback ? await outputKey([recipe.savedKey,"allow-playback"]) : recipe.savedKey;
          recipe.sourceKey = recipe.savedKey = recipe.playlistKey;
          return recipe;
        }
        const item = e.itemId ? withCaptions(catalog.byId.get(e.itemId), state) : await playlistItem(e, fetchMedia, undefined, resolveYoutube);
        return makeRecipe(item, input, settings, tab, pageText, batch);
      }));
      for (const [n, r] of resolved.entries()) {
        if (r.status === "fulfilled") recipes.push(r.value);
        else result.errors.push({index:i+n, message:r.reason.message});
      }
    }
    const added = await jobs.add(recipes, batch);
    result.queued = added.ids.length; result.skipped = added.skipped; result.active = added.active;
    return result;
  }
  if (type === "SAVE_CLIPS") {
    if (!Array.isArray(message.clips) || !message.clips.length) throw new Error("Mark at least one highlight.");
    let item = await getItem(tabId, itemId);
    if (await settleLookups(tabId, [item])) item = await getItem(tabId, itemId);
    const tab = await pageContext(tabId);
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
    let state = await readCatalog(tabId);
    if (await settleLookups(tabId, ids.map(id => catalogFor(state).byId.get(id)))) state = await readCatalog(tabId);
    const {byId} = catalogFor(state);
    const items = [...new Set(ids.map(id => byId.get(id)))].map(item => withCaptions(item, state));
    const perItem = new Map();
    for (const {id, ...options} of message.qualities || []) {
      if (byId.has(id)) perItem.set(byId.get(id).id, options);
    }
    return addItems(items, {}, tab, perItem);
  }
  if (["INSPECT","DETAILS","SAVE"].includes(type)) {
    let item = await getItem(tabId, itemId);
    if (type === "SAVE") {
      if (await settleLookups(tabId, [item])) item = await getItem(tabId, itemId);
      const ids = await addItems([item], message.options || {choice: message.choice}, await pageContext(tabId));
      return ids[0];
    }
    const tab = await pageContext(tabId), prefs = siteSettings(await readSettings(), hostOf(tab.url));
    const allowedOrigin = sessionFor(tab.url, tab.url, prefs.sessionMedia);
    if (type === "DETAILS") {
      const selected = message.tracksOnly ? downloadSource(item, {choice:message.choice || "auto"}) : {item, options:{}};
      const details = await engine({action:"details", item:selected.item, choice:selected.options.choice, tracksOnly:message.tracksOnly,
        sessionOrigin:message.tracksOnly ? sessionFor(tab.url, selected.item.url, prefs.sessionMedia) : allowedOrigin});
      if (!message.tracksOnly) details.qualities = availableQualities(item, details.qualities);
      return details;
    }
    return engine({action:"inspect", kind:item.kind, url:item.url, item, sessionOrigin:allowedOrigin});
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
  } else if (message.type === "VIMEO_MEDIA" && sender.tab) {
    work = readVimeo(sender);
  } else if (message.type === "PUBLISHED_SITE_MEDIA" && sender.tab) {
    work = readSiteMedia(sender);
  } else if (message.type === "PUBLISHED_PLAYER_SOURCES" && sender.tab &&
      (mediaUrl(sender.url) || (sender.frameId > 0 && embeddedDocument.test(sender.url) && mediaUrl(sender.tab.url)))) {
    work = readPlayerSources(sender, message.ids);
  } else if (message.type === "EPORNER_MEDIA" && sender.tab) {
    work = readEporner(sender, message);
  } else if (message.type === "PORNHUB_MEDIA" && sender.tab) {
    work = readPornhub(sender);
  } else if (message.type === "YOUTUBE_MEDIA" && sender.tab) {
    work = readYoutube(sender);
    if (sender.frameId === 0) prepareYoutube(sender.tab);
  } else if (message.type === "DISCOVER" && sender.tab && Array.isArray(message.items) && (mediaUrl(sender.url) ||
      (sender.frameId > 0 && embeddedDocument.test(sender.url) && mediaUrl(sender.tab.url)))) {
    const items = message.items.filter(item => item && typeof item === "object").map(({url, mime, title, width, height, duration, hasAudio, captions, poster, alternatives, playingType, fetched, thumbnailPreview}) =>
      ({url, mime, title, width, height, duration, hasAudio, captions, poster, alternatives, playingType, ...(fetched === true ? {fetched:true} : {}),
        ...(typeof thumbnailPreview === "boolean" ? {thumbnailPreview} : {})}));
    work = discover(sender, items, message.pageCaptions, message.facts);
  } else if (sender.url === workerUrl && message.type === "PLAYER_TRANSFER") {
    work = runPlayerCommand(message.command);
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
    // The video that the person watches comes first, as in the panel.
    const pick = state => {
      const {items} = catalogFor(state);
      return watchedCard(items, state.scanFrames) || items.find(i => i.kind === "hls" || i.kind === "dash") || items[0];
    };
    let first = pick(await readCatalog(tab.id));
    if (first && await settleLookups(tab.id, [first])) first = pick(await readCatalog(tab.id));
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
