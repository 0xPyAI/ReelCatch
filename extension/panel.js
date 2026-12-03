import {extensionApi, openSidePanel} from "./platform.js";
import { hostOf, normalizeSettings, readSettings, siteSettings } from "./preferences.js";
import {createClipEditor} from "./clip-editor.js";
import {setupPlaylist} from "./panel-playlist.js";
import {youtubePlaylistId} from "./youtube-playlist.js";
import {youtubeVideoId} from "./youtube.js";
import { setupDialogs } from "./panel-options.js";
import { createPreviews } from "./previews.js";
import { mediaCatalog, watchedCard } from "./catalog.js";
import {explainEmpty} from "./diagnostics.js";
import { createQualityPicker, renderQualitySelect } from "./quality.js";

const api = extensionApi();
const $ = id => document.getElementById(id);
const isSide = new URLSearchParams(location.search).get("view") === "side";
document.documentElement.classList.toggle("side", isSide);
$("side").hidden = isSide || !(api.sidePanel?.open || api.sidebarAction?.open);
let settings = normalizeSettings(), selecting = false, canOpenFiles = false, deleteTarget;
const selected = new Set();
let pageState = {};
const mediaRows = new Map();
const previews = createPreviews(id => send("PREVIEW_ART", {itemId:id}), notify,
  frameId => api.tabs.connect(tab.id, {name:"reelcatch-page-preview",frameId}),
  createClipEditor((tile, clips) => send("SAVE_CLIPS", {itemId:tile.item.id, options:tile.quality.downloadOptions(), clips})));
const dialogs = setupDialogs(send, () => show("jobs"), id => mediaRows.get(id)?.preview.open(), notify, async id => {
  await send("RESCAN_TAB", {fresh:true}); await refreshMedia();
  const fresh = list.find(item => item.id === id) || await send("REFRESH_ITEM", {itemId:id});
  if (!fresh) throw new Error("This source has left the page.");
  return fresh;
}, value => playlist.open(value));
let tab, windowId, mode = "media", jobs = [], list = [], listRevision = 0, jobRevision = 0, noticeTimer, mediaFrame;

const playlist = setupPlaylist(send, () => siteSettings(settings, hostOf(tab?.url)), () => show("jobs"), notify);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function send(type, data = {}) {
  const response = await api.runtime.sendMessage({type, tabId: tab?.id, ...data});
  if (!response?.ok) throw new Error(response?.error || "Reopen ReelCatch to reconnect.");
  return response.data;
}

function notify(message) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").hidden = !message;
  if (message) noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 6500);
}

function appearance() {
  const data = document.documentElement.dataset;
  data.theme = settings.theme; data.textSize = settings.textSize; data.width = settings.width;
}

function button(label, style, action) {
  const node = el("button", style, label);
  node.type = "button";
  node.addEventListener("click", async () => {
    node.disabled = true;
    try { await action(node); } catch (error) { notify(error.message); } finally { node.disabled = false; }
  });
  return node;
}

let showOthers = false;
const othersToggle = button("", "text-button more-media", () => { showOthers = !showOthers; renderMedia(); });

function empty(title, description) {
  const node = el("div", "empty");
  node.append(el("h2", "", title), el("p", "help", description));
  return node;
}

function heading(article, format, title, meta) {
  const head = el("div", "entry-head"), info = el("div", "details");
  const metaLine = el("p", "meta", meta);
  info.append(el("h2", "", title), metaLine);
  head.append(el("span", "filetype", format), info);
  article.append(head);
  return metaLine;
}

function readableBytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + " GB";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + " MB";
  return Math.max(1, Math.round(n / 1000)) + " kB";
}

function duration(n) {
  const seconds = Math.floor(n);
  if (seconds >= 3600) return [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60]
    .map((part, index) => index ? String(part).padStart(2, "0") : part).join(":");
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function basename(url) {
  try { return decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || ""); }
  catch { return ""; }
}

// A lookup that has not reported back for this long has failed without a message.
const lookupLimit = 75000;
let lookupTimer;
function lookupRunning(entry) {
  return entry?.phase === "loading" && Date.now() - entry.at < lookupLimit;
}

// The desktop resolver is still reading this card's complete quality list.
function resolverPending(item) {
  if (item.youtubeId && !item.youtubeResolved) {
    const watch = pageState.youtubeResolution;
    return (watch?.videoId === item.youtubeId && lookupRunning(watch)) || lookupRunning(pageState.youtubeEmbeds?.[item.youtubeId]);
  }
  const site = pageState.siteResolution;
  return !!(item.siteMediaId && !item.siteDesktop && site && !site.quiet && site.page === tab?.url?.split("#")[0] && lookupRunning(site));
}

function mediaCard(item) {
  const url = new URL(item.url);
  const title = item.title || (item.pagePreviewId && tab?.title?.replace(/ - YouTube$/, "")) || item.filename || basename(url) || tab?.title || "Media";
  let row = mediaRows.get(item.id);
  if (!row) {
    const article = el("article", "source-card"), body = el("div", "source-info");
    const qualityText = el("span", "download-quality");
    qualityText.id = "quality-" + item.id;
    const image = el("div", "source-image");
    const checkbox = el("input", "pick-source"); checkbox.type = "checkbox";
    checkbox.onchange = () => {
      if (checkbox.checked) selected.add(item.id); else selected.delete(item.id);
      article.classList.toggle("selected", checkbox.checked); updateBatch();
    };
    const name = el("h2"), format = el("span", "source-format"), facts = el("span", "source-facts"), meta = el("div", "source-meta");
    meta.append(format, facts);
    const download = button("", "primary quick-save", async () => {
      await send("SAVE", {itemId:item.id, options:quality.downloadOptions()});
      show("jobs");
    });
    const picker = el("span", "quality-picker"), select = el("select");
    picker.append(qualityText, select);
    const more = button("···", "more-source", () => {
      previews.stop();
      return dialogs.open(row.item, row.prefs, tab?.title, quality, tab?.url);
    });
    download.setAttribute("aria-describedby", qualityText.id);
    more.setAttribute("aria-haspopup","dialog");
    more.title = "More download options";
    const quality = createQualityPicker(state => {
      qualityText.textContent = state.label;
      renderQualitySelect(select, state);
      select.title = state.entries.find(q => q.id === state.value)?.label || state.label;
      const label = state.format && state.format !== "source" ? "Download " + state.format.toUpperCase() : "Download";
      download.textContent = label;
      download.setAttribute("aria-label", label + " — " + name.textContent);
    }, (master, children) => { void send("MANIFEST_MEMBERS", {itemId:master.id, url:master.url, children}).catch(() => {}); });
    select.onchange = () => quality.choose(select.value);
    select.onfocus = select.onpointerdown = () => quality.retry();
    const preview = previews.create(item, title, quality);
    image.append(preview.button, checkbox);
    const actions = el("div", "source-actions"); actions.append(download, picker, more);
    body.append(name, meta, actions); article.append(image, body);
    row = {article, preview, quality, name, format, facts, checkbox, select, more, download};
    mediaRows.set(item.id, row);
  }
  row.item = item;
  row.prefs = siteSettings(settings, hostOf(tab?.url) || url.hostname);
  const format = item.kind === "file" ? item.ext : item.kind;
  row.name.textContent = title; row.name.title = title;
  row.download.title = item.pornhubPage || item.siteTransfer ? "Keep the video tab open until the download finishes." : "";
  row.select.setAttribute("aria-label", "Video quality and audio for " + title);
  row.more.setAttribute("aria-label", "More download options for " + title);
  row.format.textContent = format.toUpperCase();
  const facts = [];
  if (item.bytes) facts.push(readableBytes(item.bytes));
  if (!facts.length || url.hostname !== hostOf(tab?.url)) facts.push(url.hostname);
  row.facts.textContent = facts.join(" · "); row.facts.title = row.facts.textContent;
  row.quality.update(resolverPending(item) ? {...item, resolving:true} : item, row.prefs, tab?.url);
  row.preview.update(item, title, item.duration ? duration(item.duration) : "");
  row.checkbox.hidden = !selecting; row.checkbox.checked = selected.has(item.id);
  row.checkbox.setAttribute("aria-label", "Select " + title);
  row.article.classList.toggle("selected", row.checkbox.checked);
  return row.article;
}

function updateBatch() {
  $("batch-bar").hidden = !selecting;
  $("select-mode").hidden = !list.length;
  $("select-mode").textContent = selecting ? "Done selecting" : "Select";
  $("save-selection").disabled = !selected.size;
  $("save-selection").textContent = selected.size ? "Download selected (" + selected.size + ")" : "Download selected";
}
function renderMedia() {
  $("eporner-notice").hidden = !pageState.epornerNotice;
  $("eporner-notice").textContent = pageState.epornerNotice || "";
  const videoId = youtubeVideoId(tab?.url);
  const resolver = videoId ? pageState.youtubeResolution : pageState.siteResolution;
  const matchesPage = resolver && (videoId ? resolver.videoId === videoId : resolver.page === tab?.url?.split("#")[0]);
  // An automatic lookup on an unlisted site stays silent unless it is still running.
  const showResolver = matchesPage && resolver.phase !== "ready" && (resolver.phase === "loading" ||
    (!resolver.quiet && (videoId ? !list.some(item => item.youtubeId === videoId && item.hasMaster) : !list.length)));
  $("youtube-formats").hidden = !showResolver;
  if (showResolver) {
    $("youtube-format-status").textContent = resolver.phase === "loading" ?
      (videoId ? "Finding downloadable YouTube qualities…" : resolver.quiet ? "Looking for media sources on this page…" : "Checking this video’s available formats…") :
      resolver.phase === "missing" ? "Run the setup included in your ReelCatch download to find more media sources." : resolver.message;
    $("youtube-setup").hidden = resolver.phase !== "missing";
  }
  clearTimeout(lookupTimer);
  const lookups = [pageState.youtubeResolution, pageState.siteResolution, ...Object.values(pageState.youtubeEmbeds || {})].filter(lookupRunning);
  if (lookups.length) lookupTimer = setTimeout(renderMedia, Math.min(...lookups.map(entry => entry.at + lookupLimit - Date.now())) + 50);
  const ids = new Set(list.map(i => i.id));
  for (const id of selected) if (!ids.has(id)) selected.delete(id);
  for (const [id, row] of mediaRows) {
    if (!ids.has(id)) { row.preview.destroy(); row.article.remove(); mediaRows.delete(id); }
  }
  updateBatch();
  $("media-count").textContent = list.length;
  const supported = /^https?:\/\//.test(tab?.url || "");
  $("scan").hidden = !supported;
  if (!list.length) {
    if (youtubePlaylistId(tab?.url)) {
      const info = empty("YouTube playlist", "Choose the videos and quality to download.");
      info.append(button("Choose playlist videos", "primary", () => playlist.open()));
      $("media-list").replaceChildren(info);
      return;
    }
    // While a lookup runs, the page's changing player state is not reported as the reason for an empty list.
    $("media-list").replaceChildren(!supported ? empty("Open a page with a video", "ReelCatch finds media on HTTP and HTTPS pages.")
      : (showResolver && resolver.phase === "loading") || lookups.length ? empty("Reading this page’s media", "The list appears in a few seconds.")
      : empty(...explainEmpty(pageState)));
    return;
  }
  const sorted = [...list];
  // A card that lists other sources comes first. Only a card on screen is read, and reading this one
  // gathers its playlists under it. A lone playlist comes next, a plain file last.
  const rank = card => card.kind === "file" ? 2 : card.declaredSources?.length || card.siteMediaId || card.youtubeResolved ? 0 : 1;
  if (settings.sort === "streams") sorted.sort((a,b) => rank(a) - rank(b));
  if (settings.sort === "size") sorted.sort((a,b) => (b.bytes || 0) - (a.bytes || 0));
  if (settings.sort === "name") sorted.sort((a,b) => String(a.title || a.filename || a.url).localeCompare(String(b.title || b.filename || b.url)));
  if (settings.sort === "oldest") sorted.reverse();
  // One card for the video that the person watches. The page's other media stay one click away.
  // Selection shows every card, so that each one can be chosen.
  const watched = watchedCard(list, pageState.scanFrames);
  const fold = !!watched && sorted.length > 1 && !selecting;
  const shown = fold ? [watched, ...(showOthers ? sorted.filter(item => item !== watched) : [])] : sorted;
  const container = $("media-list");
  container.querySelector(".empty")?.remove();
  const shownIds = new Set(shown.map(item => item.id));
  for (const [id, row] of mediaRows) if (!shownIds.has(id)) row.article.remove();
  if (fold) {
    othersToggle.textContent = showOthers ? "Hide the other media" : "More media on this page (" + (sorted.length - 1) + ")";
    othersToggle.setAttribute("aria-expanded", String(showOthers));
  } else othersToggle.remove();
  let next = container.firstElementChild;
  for (const item of shown) {
    const card = mediaCard(item);
    if (card !== next) container.insertBefore(card, next);
    next = card.nextElementSibling;
    if (fold && item === watched) {
      if (othersToggle !== next) container.insertBefore(othersToggle, next);
      next = othersToggle.nextElementSibling;
    }
  }
}

const statusLabels = {queued: "Queued", paused: "Paused", preparing: "Reading playlist", saving: "Saving to Downloads", complete: "Saved", skipped:"Already saved", failed: "Failed", canceled: "Canceled"};
const jobRows = new Map();
function verificationText(report) {
  const facts = [];
  if (report.width && report.height) facts.push(report.width + " × " + report.height);
  if (Number.isFinite(report.audio)) facts.push(report.audio ? report.audio + (report.audio === 1 ? " audio track" : " audio tracks") : "No audio track");
  if (report.duration > 0) facts.push(Number(report.duration.toFixed(1)) + " s");
  const label = report.status === "checked" ? "File checked" : report.status === "warning" ? "File needs attention" : "File check incomplete";
  return [label, ...facts, ...(report.issues || [])].join(" · ");
}
function createJobRow(job) {
  const article = el("article");
  const meta = heading(article, job.filename.split(".").pop().toUpperCase(), job.filename, "");
  const details = el("p", "transfer-details"), bar = el("progress"), error = el("p", "error"), actions = el("div", "actions");
  const result = el("p", "file-check");
  const fileInput = el("input"); fileInput.type = "file"; fileInput.hidden = true;
  const check = button("Check saved file", "secondary", () => fileInput.click());
  fileInput.onchange = async () => {
    const file = fileInput.files[0], current = row.current;
    fileInput.value = "";
    if (!file) return;
    try {
      const [entry] = await api.downloads.search({id:current.downloadId});
      const name = (entry?.filename || current.filename).split(/[\\/]/).pop();
      if (file.name !== name) throw new Error("Choose the file named " + name + ".");
      check.disabled = true;
      const {verifyMedia} = await import("./verification.js");
      const expected = current.verification?.expected || {};
      const verification = await verifyMedia(file, expected);
      await send("FILE_CHECK",{id:current.id,verification:{...verification,expected}});
    } catch (e) { notify(e.message); } finally { check.disabled = false; }
  };
  bar.setAttribute("aria-label", "Download progress");
  const cancel = button("Cancel", "secondary", () => send("CANCEL", {id: job.id}));
  const reveal = button("Show in folder", "secondary", () => send("SHOW", {id: job.id}));
  const finish = button("Finish & save", "primary", () => send("FINISH", {id: job.id}));
  const pause = button("Pause", "secondary", () => send("PAUSE", {id: job.id}));
  const resume = button("Resume", "primary", () => send("RESUME", {id: job.id}));
  const retry = button("Retry", "secondary", () => send("RETRY", {id: job.id}));
  const more = el("details","job-tools"), extras = el("div","actions");
  const open = button("Open file","secondary", async () => {
    if (!canOpenFiles) {
      canOpenFiles = await api.permissions.request({permissions:["downloads.open"]});
      if (canOpenFiles) notify("Permission granted. Click Open file to play it.");
      return;
    }
    await api.downloads.open(row.current.downloadId);
  });
  const source = button("Source page","secondary",() => send("SOURCE_PAGE",{id:job.id}));
  const again = button("Download again","secondary",() => send("RETRY",{id:job.id}));
  const copy = button("Copy details","text-button",async () => {
    const j = row.current;
    await navigator.clipboard.writeText([j.filename,j.site,j.kind?.toUpperCase(),statusLabels[j.status],j.error || j.warning].filter(Boolean).join("\n"));
    notify("Download details copied.");
  });
  const remove = button("Delete file","text-button",() => { deleteTarget = job.id; $("delete-name").textContent = job.filename; $("delete-dialog").showModal(); });
  extras.append(open,source,again,check,fileInput,copy,remove); more.append(el("summary","","More actions"),extras);
  const row = {article, meta, details, bar, error, result, check, actions, cancel, reveal, finish, pause, resume, retry, open, source, again, remove, current:job};
  actions.append(finish, resume, pause, cancel, retry, reveal);
  article.append(details, bar, error, result, actions, more);
  jobRows.set(job.id, row);
  return row;
}

function jobCard(job) {
  const row = jobRows.get(job.id) || createJobRow(job);
  row.current = job;
  row.article.querySelector("h2").textContent = job.filename;
  row.article.querySelector(".filetype").textContent = job.kind === "watch" ? "VIDEO" : job.filename.split(".").pop().toUpperCase();
  const running = ["preparing", "saving"].includes(job.status);
  const activity = job.status === "preparing" && job.activity;
  const fetching = activity?.phase === "fetching";
  let pct = Math.floor((job.progress || 0) * 100);
  let status = statusLabels[job.status];
  if (job.status === "complete" && job.fileRemoved) status = "File deleted";
  if (job.status === "preparing" && job.kind === "file") status = "Opening media";
  if (job.status === "preparing" && job.kind === "watch") status = "Finding video source";
  if (fetching) {
    status = "Downloading segments";
    pct = activity.total ? Math.floor(activity.completed / activity.total * 100) : 0;
  } else if (activity?.phase === "assembling") {
    status = job.kind === "capture" ? "Writing WebM" : "Writing MP4";
  } else if (activity?.phase === "converting") {
    status = "Exporting " + job.filename.split(".").pop().toUpperCase();
  } else if (activity?.phase === "recording") {
    status = "Recording live"; pct = 0;
  } else if (activity?.phase === "playback") {
    status = "Recording playback · " + duration(activity.elapsedSeconds) + " of " + duration(activity.duration);
  } else if (activity?.phase === "waiting-playback") {
    status = "Waiting for the playback tab";
  } else if (activity?.phase === "advertisement" || activity?.phase === "player") {
    status = activity.phase === "advertisement" ? "Waiting for YouTube’s ad to finish" : "Waiting for video playback";
  } else if (activity?.phase === "refreshing") {
    status = "Looking for a fresh link"; pct = 0;
  } else if (activity?.phase === "verifying") {
    status = "Checking the finished file"; pct = 0;
  } else if (activity?.phase === "copying") {
    status = "Downloading the original file";
  }
  if (job.linkRefreshed && job.status === "complete") status += " · Link refreshed";
  if (running && pct > 0) status += " · " + pct + "%";
  row.meta.textContent = status;
  const recording = activity?.phase === "recording";
  row.details.hidden = !fetching && !recording && activity?.phase !== "copying";
  if (!row.details.hidden) {
    const details = [];
    if (recording && Number.isFinite(activity.elapsedSeconds)) details.push(duration(activity.elapsedSeconds) + " recorded");
    if (!recording && activity.total > 0) details.push(activity.completed.toLocaleString() + " of " + activity.total.toLocaleString() + " segments");
    if (activity.bytes > 0) details.push(readableBytes(activity.bytes) + " received");
    const stalled = Date.now() - activity.updated >= 15000;
    if (activity.rate > 0 && !stalled) details.push(readableBytes(activity.rate) + "/s");
    if (stalled) details.push("Waiting for data");
    else if (fetching && job.startedAt && activity.completed >= 5 && activity.total > activity.completed) {
      const elapsed = (Date.now() - job.startedAt) / 1000;
      if (elapsed >= 5) details.push("~" + duration(elapsed * (activity.total - activity.completed) / activity.completed) + " left");
    }
    row.details.textContent = details.join(" · ");
  }
  row.bar.hidden = !running;
  if (running) {
    if (fetching && activity.total > 0) {
      row.bar.max = activity.total;
      row.bar.value = activity.completed;
    } else {
      row.bar.max = 100;
      if (pct) row.bar.value = pct;
      else row.bar.removeAttribute("value");
    }
  }
  row.error.hidden = !((job.error && job.status === "failed") || job.warning);
  row.error.textContent = row.error.hidden ? "" : job.warning || job.error;
  const report = job.status === "complete" && job.verification;
  row.result.hidden = !report;
  if (report) {
    row.result.dataset.status = report.status;
    row.result.textContent = verificationText(report);
  }
  row.check.hidden = job.status !== "complete" || !!job.fileRemoved || job.intent === "subtitle";
  row.cancel.hidden = !(running || job.status === "queued" || job.status === "paused");
  row.reveal.hidden = row.open.hidden = row.remove.hidden = job.status !== "complete" || !!job.fileRemoved;
  row.source.hidden = !job.hasSource; row.again.hidden = job.status !== "complete" || !job.canRetry;
  row.finish.hidden = !recording;
  row.pause.hidden = !(job.status === "saving" && job.downloadId != null || (fetching || activity?.phase === "copying") && job.intent !== "record");
  row.resume.hidden = job.status !== "paused";
  row.retry.hidden = !job.canRetry || !["failed","canceled"].includes(job.status);
  row.retry.textContent = job.retryOriginal ? "Retry original MP4" : "Retry";
  row.actions.hidden = [...row.actions.children].every(b => b.hidden);
  return row.article;
}

function renderJobs() {
  const count = jobs.filter(j => ["queued", "preparing", "saving", "paused"].includes(j.status)).length;
  $("job-count").textContent = count;
  $("job-count").hidden = !count;
  if (mode !== "jobs") return;
  const container = $("jobs-list");
  const query = $("history-search").value.trim().toLowerCase();
  const visible = query ? jobs.filter(j => (j.filename + " " + (j.site || "") + " " + j.status).toLowerCase().includes(query)) : jobs;
  const ids = new Set(visible.map(job => job.id));
  $("clear-jobs").hidden = !jobs.some(j => ["failed","complete","canceled"].includes(j.status));
  for (const [id, row] of jobRows) {
    if (!ids.has(id)) { row.article.remove(); jobRows.delete(id); }
  }
  if (!visible.length) {
    container.replaceChildren(query ? empty("No matching downloads", "Try another filename or site.") : empty("No downloads yet", "Choose a file or stream from On this page to save it here."));
    return;
  }
  container.querySelector(".empty")?.remove();
  // Leave existing controls attached while transfer data updates under the pointer.
  let next = container.firstElementChild;
  for (const job of visible) {
    const card = jobCard(job);
    if (card !== next) container.insertBefore(card, next);
    next = card.nextElementSibling;
  }
}

async function refreshJobs() {
  const version = ++jobRevision;
  const next = await send("JOBS");
  if (version === jobRevision) { jobs = next; renderJobs(); }
}

async function refreshMedia() {
  const version = ++listRevision;
  const key = "media:" + tab?.id;
  const state = tab?.id != null ? (await api.storage.session.get(key))[key] : null;
  if (version === listRevision) { pageState = state || {}; list = mediaCatalog(pageState.items || [], tab?.url, pageState.documentId).items; renderMedia(); }
}

function show(section) {
  mode = section;
  const onMedia = mode === "media";
  if (!onMedia) previews.stop();
  $("media-tab").setAttribute("aria-pressed", String(onMedia));
  $("jobs-tab").setAttribute("aria-pressed", String(!onMedia));
  $("media-view").hidden = !onMedia;
  $("jobs-view").hidden = onMedia;
  if (!onMedia) { renderJobs(); refreshJobs().catch(err => notify(err.message)); }
}

let tabRevision = 0;
async function updateTab() {
  const version = ++tabRevision;
  const [next] = await api.tabs.query({active: true, windowId});
  if (tab && next?.url?.startsWith(api.runtime.getURL("panel.html"))) return;
  if (version !== tabRevision) return;
  const changed = next?.id !== tab?.id || next?.url !== tab?.url;
  tab = next;
  const supported = /^https?:\/\//.test(tab?.url || "");
  $("site").textContent = supported ? new URL(tab.url).hostname : "Current tab";
  if (changed) { dialogs.invalidate(); playlist.close(); selecting = false; showOthers = false; selected.clear(); pageState = {}; list = []; renderMedia(); }
  await refreshMedia();
  if (changed && supported) send("RESCAN_TAB").catch(() => {});
}

$("settings").onclick = () => api.runtime.openOptionsPage().catch(err => notify(err.message));
$("record-display").onclick = async () => {
  try {
    const url = api.runtime.getURL("recorder.html");
    const tabs = await api.tabs.query({windowId});
    const existing = tabs.find(t => t.url === url);
    if (existing) await api.tabs.update(existing.id, {active:true});
    else await api.tabs.create({url,windowId});
  } catch (error) { notify(error.message); }
};
$("delete-form").onsubmit = async e => {
  e.preventDefault();
  try { await send("DELETE_FILE",{id:deleteTarget}); $("delete-dialog").close(); notify("Downloaded file deleted."); }
  catch (error) { $("delete-dialog").close(); notify(error.message); }
};
$("open-folder").onclick = () => { try { api.downloads.showDefaultFolder(); } catch (e) { notify(e.message); } };
$("clear-jobs").onclick = () => send("CLEAR_HISTORY").catch(err => notify(err.message));
$("select-mode").onclick = () => { selecting = !selecting; selected.clear(); renderMedia(); };
$("select-all").onclick = () => { for (const item of list) selected.add(item.id); renderMedia(); };
$("save-selection").onclick = async () => {
  $("save-selection").disabled = true;
  try {
    const ids = [...selected];
    const qualities = ids.map(id => ({id, ...mediaRows.get(id).quality.downloadOptions()})).filter(q => q.choice);
    await send("BATCH", {ids, qualities});
    selecting = false; selected.clear(); renderMedia(); show("jobs");
  }
  catch (error) { notify(error.message); updateBatch(); }
};
$("history-search").oninput = renderJobs;
$("media-tab").onclick = () => show("media");
$("jobs-tab").onclick = () => show("jobs");
$("scan").onclick = async () => {
  $("scan").disabled = true;
  try { await send("RESCAN_TAB", {fresh:true}); await refreshMedia(); notify("Page scanned."); }
  catch (error) { notify(error.message); }
  finally { $("scan").disabled = false; }
};
$("side").onclick = () => {
  openSidePanel(api, windowId).then(() => window.close()).catch(err => notify(err.message));
};
api.storage.onChanged.addListener((changes, area) => {
  const catalog = area === "session" && changes["media:" + tab?.id];
  if (catalog) {
    pageState = catalog.newValue || {};
    listRevision++;
    list = mediaCatalog(catalog.newValue?.items || [], tab?.url, catalog.newValue?.documentId).items;
    if (!mediaFrame) mediaFrame = requestAnimationFrame(() => { mediaFrame = null; renderMedia(); });
  }
  if (area === "local" && changes.preferences) {
    settings = normalizeSettings(changes.preferences.newValue || {});
    appearance(); renderMedia();
  }
  const privateContext = api.extension?.inIncognitoContext === true;
  if ((area === "local" && !privateContext && changes.jobs) || (area === "session" && changes[privateContext ? "privateJobs" : "ephemeralJobs"])) {
    refreshJobs().catch(err => notify(err.message));
  }
});
api.tabs.onActivated.addListener(info => {
  if (info.windowId === windowId) updateTab().catch(err => notify(err.message));
});
api.tabs.onUpdated.addListener((id, info) => {
  if (id === tab?.id && info.url) updateTab().catch(err => notify(err.message));
});
setInterval(() => {
  if (mode !== "jobs") return;
  if (jobs.some(j => j.status === "saving")) refreshJobs().catch(() => {});
  else if (jobs.some(j => j.status === "preparing" && j.activity?.phase === "fetching" && Date.now() - j.activity.updated >= 15000)) renderJobs();
}, 1200);

try {
  settings = await readSettings();
  appearance();
  canOpenFiles = await api.permissions?.contains({permissions:["downloads.open"]}) || false;
  windowId = (await api.windows.getCurrent()).id;
  await Promise.all([updateTab(), refreshJobs()]);
} catch (error) { notify(error.message); }
