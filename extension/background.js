import { classifyMedia, fromResponse, safeFilename } from "./discovery.js";

const httpPages = ["http://*/*", "https://*/*"];
const panelUrl = chrome.runtime.getURL("panel.html");
const workerUrl = chrome.runtime.getURL("offscreen.html");
const queues = new Map();
const upcomingMedia = new Map();
const active = job => job.status === "preparing" || job.status === "saving";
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

async function storeCatalog(id, state) {
  await chrome.storage.session.set({[catalogKey(id)]: state});
  await chrome.action.setBadgeText({tabId: id, text: state.items.length ? String(state.items.length) : ""}).catch(() => {});
}

function addCandidate(state, data) {
  const url = mediaUrl(data.url);
  if (!url) return false;
  const current = state.items.find(item => item.url === url);
  const format = data.kind ? {kind: data.kind, ext: data.ext, mediaType: data.mediaType} : classifyMedia(url, data.mime);
  if (!current && !format) return false;
  const item = current || {id: crypto.randomUUID(), url, ...format};
  let dirty = !current;
  const properties = {
    // Response MIME and filenames carry more information than a URL suffix.
    ...(data.kind ? format : {}), title: data.title, filename: data.filename,
    bytes: data.bytes, width: data.width, height: data.height, duration: data.duration
  };
  for (const [key, val] of Object.entries(properties)) {
    const value = typeof val === "string" ? val.trim().slice(0, 240) : val;
    if ((typeof value === "string" && value || typeof value === "number" && Number.isFinite(value) && value > 0)
        && value !== item[key]) {
      item[key] = value;
      dirty = true;
    }
  }
  if (!current) {
    state.items.unshift(item);
    if (state.items.length > 48) state.items.pop();
  }
  return dirty;
}

function record(id, items, source) {
  return inOrder(catalogKey(id), async () => {
    const state = await readCatalog(id);
    if (source.timeStamp && state.since && source.timeStamp < state.since) return;
    if (source.frameId === 0 && source.documentId && state.documentId && source.documentId !== state.documentId) return;
    if (source.frameId > 0 && source.documentId) {
      const frame = await chrome.webNavigation.getFrame({tabId: id, frameId: source.frameId}).catch(() => null);
      if (!frame || frame.documentId !== source.documentId || frame.documentLifecycle !== "active") return;
    }
    let changed = false;
    for (const item of items) {
      if (item && addCandidate(state, item)) changed = true;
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
    await chrome.scripting.executeScript({target, files: ["scan.js"]});
  }
}

async function getItem(tabId, itemId) {
  const item = (await readCatalog(tabId)).items.find(item => item.id === itemId);
  if (!item) throw new Error("This source has left the page. Scan again to find it.");
  return item;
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

async function readJobs() {
  return (await chrome.storage.local.get("jobs")).jobs || [];
}

function editJobs(operation) {
  return inOrder("jobs", async () => {
    const jobs = await readJobs();
    const result = await operation(jobs);
    if (result !== false) {
      const recent = jobs.filter(j => !active(j)).slice(0, 40);
      await chrome.storage.local.set({jobs: jobs.filter(j => active(j) || recent.includes(j))});
    }
    return result;
  });
}

function jobFilename(item, pageTitle) {
  const ext = item.kind === "file" ? item.ext : "mp4";
  const name = item.title || (item.filename && item.filename.replace(/\.[a-z0-9]{1,6}$/i, "")) || pageTitle || "Video";
  return safeFilename(name, ext);
}

async function browserSave(job, url) {
  job.downloadId = await chrome.downloads.download({url, filename: job.filename, conflictAction: "uniquify", saveAs: false});
  job.status = "saving";
  job.progress = 0;
  delete job.activity;
}

async function startJob(tabId, item, choice) {
  const tab = await chrome.tabs.get(tabId);
  const sourceKey = [tabId, item.id, choice || "auto"].join("/");
  return editJobs(async jobs => {
    const existing = jobs.find(j => j.sourceKey === sourceKey && active(j));
    if (existing) return existing.id;
    if (jobs.filter(j => active(j) && j.kind !== "file").length >= 3 && item.kind !== "file") {
      throw new Error("Three streams are already saving. Finish or cancel one, then try again.");
    }
    const job = {id: crypto.randomUUID(), sourceKey, filename: jobFilename(item, tab.title), kind: item.kind,
      status: "preparing", progress: 0, createdAt: Date.now()};
    jobs.unshift(job);
    try {
      if (item.kind === "file") await browserSave(job, item.url);
      else await engine({action: "start", id: job.id, kind: item.kind, url: item.url, choice});
    } catch (error) {
      job.status = "failed";
      job.error = error.message;
    }
    return job.id;
  });
}

function cancelJob(id) {
  return editJobs(async jobs => {
    const job = jobs.find(j => j.id === id);
    if (!job || !active(job)) return false;
    if (job.downloadId !== undefined) {
      const [entry] = await chrome.downloads.search({id: job.downloadId});
      if (entry?.state === "complete") { job.status = "complete"; job.progress = 1; return; }
      await chrome.downloads.cancel(job.downloadId);
    } else if (job.kind !== "file") {
      await engine({action: "cancel", id});
    }
    job.status = "canceled";
  });
}

function downloadState(job, state, error) {
  if (state === "complete") {
    job.status = "complete";
    job.progress = 1;
  } else if (error === "USER_CANCELED" || job.status === "canceled") {
    job.status = "canceled";
  } else {
    job.status = "failed";
    job.error = error ? "Browser download interrupted (" + error + ")." : "The browser download was interrupted.";
  }
}

async function release(id) {
  // Cleanup has no work to do when the offscreen document has already gone away.
  await chrome.runtime.sendMessage({target: "engine", action: "release", id}).catch(() => {});
}

chrome.downloads.onChanged.addListener(delta => {
  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") return;
  editJobs(async jobs => {
    const job = jobs.find(j => j.downloadId === delta.id);
    if (!job) return false;
    const [entry] = await chrome.downloads.search({id: delta.id});
    downloadState(job, state, entry?.error);
    if (job.kind !== "file") await release(job.id);
  }).catch(console.error);
});

async function listJobs() {
  const jobs = await readJobs();
  await Promise.all(jobs.filter(j => j.status === "saving" && j.downloadId !== undefined).map(async job => {
    const [entry] = await chrome.downloads.search({id: job.downloadId});
    if (entry?.totalBytes > 0) job.progress = entry.bytesReceived / entry.totalBytes;
  }));
  return jobs;
}

async function fromEngine(message) {
  return editJobs(async jobs => {
    const job = jobs.find(j => j.id === message.id);
    if (!job || job.status !== "preparing") {
      if (message.type === "STREAM_READY") await release(message.id);
      return false;
    }
    if (message.type === "STREAM_PROGRESS") {
      const fraction = Math.min(1, Math.max(0, Number(message.value) || 0));
      if (job.progress === fraction && !message.activity) return false;
      job.progress = fraction;
      if (message.activity) job.activity = message.activity;
    } else if (message.type === "STREAM_READY") {
      try {
        if (!message.url?.startsWith("blob:" + chrome.runtime.getURL(""))) throw new Error("Invalid local video file.");
        await browserSave(job, message.url);
      } catch (error) {
        job.status = "failed";
        job.error = error.message;
        await release(job.id);
      }
    } else if (message.type === "STREAM_ERROR") {
      job.status = "failed";
      job.error = message.error;
    }
  });
}

// A suspended service worker can reconnect to a running transfer. A browser
// restart can remove the offscreen document or interrupt a native download.
async function recover() {
  await editJobs(async jobs => {
    if (!jobs.some(active)) return false;
    const contexts = await chrome.runtime.getContexts({contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [workerUrl]});
    const ids = contexts.length ? (await engine({action: "active"})) : [];
    for (const job of jobs.filter(active)) {
      if (job.downloadId !== undefined) {
        const [entry] = await chrome.downloads.search({id: job.downloadId});
        if (entry?.state === "in_progress") continue;
        downloadState(job, entry?.state, entry?.error);
        if (job.kind !== "file") await release(job.id);
      } else if (!ids.includes(job.id)) {
        job.status = "failed";
        job.error = "The browser closed before the stream finished. Open the source page to download it again.";
      }
    }
  });
}

async function fromPanel(message) {
  const {type, tabId, itemId} = message;
  if (type === "LIST") return (await readCatalog(tabId)).items;
  if (type === "RESCAN_TAB") { await rescan(tabId); return true; }
  if (type === "JOBS") return listJobs();
  if (type === "CANCEL") return cancelJob(message.id);
  if (type === "SHOW") {
    const job = (await readJobs()).find(j => j.id === message.id && j.status === "complete");
    if (job?.downloadId !== undefined) chrome.downloads.show(job.downloadId);
    return;
  }
  if (type === "INSPECT" || type === "SAVE") {
    const item = await getItem(tabId, itemId);
    if (type === "SAVE") return startJob(tabId, item, message.choice);
    const choices = await engine({action: "inspect", kind: item.kind, url: item.url});
    return choices;
  }
  throw new Error("Unknown panel action.");
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || message.target === "engine" || sender.id !== chrome.runtime.id) return false;
  let work;
  if (message.type === "DISCOVER" && sender.tab && mediaUrl(sender.url) && Array.isArray(message.items)) {
    const items = message.items.slice(0, 64).filter(item => item && typeof item === "object").map(({url, mime, title, width, height, duration}) =>
      ({url, mime, title, width, height, duration}));
    work = record(sender.tab.id, items, sender);
  } else if (sender.url === workerUrl && ["STREAM_PROGRESS","STREAM_READY","STREAM_ERROR"].includes(message.type)) {
    work = fromEngine(message);
  } else if (sender.url === panelUrl || sender.url === panelUrl + "?view=side") {
    work = fromPanel(message);
  } else {
    return false;
  }
  work.then(data => respond({ok: true, data})).catch(error => respond({ok: false, error: error.message}));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeBackgroundColor({color: "#246351"});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({id: "save-media", title: "Download with ReelCatch", contexts: ["video", "audio"], documentUrlPatterns: httpPages});
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "save-media" || tab?.id == null) return;
  (async () => {
    const source = mediaUrl(info.srcUrl);
    const state = await readCatalog(tab.id);
    let item = state.items.find(item => item.url === source);
    if (!item && source) {
      const format = classifyMedia(source);
      if (format) item = {id: crypto.randomUUID(), url: source, ...format};
    }
    if (item) await startJob(tab.id, item);
    else await chrome.action.openPopup();
  })().catch(console.error);
});

recover().catch(console.error);
