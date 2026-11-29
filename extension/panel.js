const $ = id => document.getElementById(id);
const isSide = new URLSearchParams(location.search).get("view") === "side";
document.documentElement.classList.toggle("side", isSide);
$("side").hidden = isSide || !chrome.sidePanel?.open;
const qualities = new Map(), selection = new Map();
let tab, windowId, mode = "media", jobs = [], list = [], listRevision = 0, jobRevision = 0, noticeTimer;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function send(type, data = {}) {
  const response = await chrome.runtime.sendMessage({type, tabId: tab?.id, ...data});
  if (!response?.ok) throw new Error(response?.error || "Reopen ReelCatch to reconnect.");
  return response.data;
}

function notify(message) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").hidden = !message;
  if (message) noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 6500);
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
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function basename(url) {
  try { return decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || ""); }
  catch { return ""; }
}

function mediaCard(item) {
  const article = el("article"), actions = el("div", "actions"), url = new URL(item.url);
  const title = item.title || item.filename || basename(url) || tab?.title || "Media";
  const meta = [url.hostname];
  if (item.height) meta.push(Math.round(item.height) + "p");
  if (item.duration) meta.push(duration(item.duration));
  if (item.bytes) meta.push(readableBytes(item.bytes));
  const isStream = item.kind !== "file";
  heading(article, (isStream ? item.kind : item.ext).toUpperCase(), title, meta.join(" · "));
  const key = tab.id + "/" + item.id;
  const download = button(isStream ? "Download MP4" : "Download", "primary", async () => {
    await send("SAVE", {itemId: item.id, choice: selection.get(key) || "auto"});
    show("jobs");
  });
  download.setAttribute("aria-label", (isStream ? "Download as MP4" : "Download") + " — " + title);
  actions.append(download);
  if (isStream) {
    const data = qualities.get(key);
    if (Array.isArray(data)) {
      const select = el("select");
      select.setAttribute("aria-label", "Quality for " + title);
      for (const {id, label} of data) select.add(new Option(label, id));
      if (selection.has(key)) select.value = selection.get(key);
      select.onchange = () => selection.set(key, select.value);
      actions.append(select);
    } else {
      const pick = button(data?.loading ? "Reading qualities…" : "Choose quality", "secondary", async () => {
        qualities.set(key, {loading: true});
        renderMedia();
        try {
          const choices = await send("INSPECT", {itemId: item.id});
          if (!choices?.length) throw new Error("This stream has no available qualities.");
          qualities.set(key, choices);
        } catch (error) {
          qualities.set(key, {error: error.message});
        }
        renderMedia();
      });
      pick.disabled = !!data?.loading;
      actions.append(pick);
    }
  }
  actions.append(button("Copy link", "text-button", async () => {
    await navigator.clipboard.writeText(item.url);
    notify("Media link copied.");
  }));
  article.append(actions);
  const error = qualities.get(key)?.error;
  if (error) article.append(el("p", "error", error));
  return article;
}

function renderMedia() {
  $("media-count").textContent = list.length;
  const supported = /^https?:\/\//.test(tab?.url || "");
  $("scan").hidden = !supported;
  if (!list.length) {
    $("media-list").replaceChildren(supported
      ? empty("No media detected yet", "Play a video on this page. Available files and streams will appear here.")
      : empty("Open a page with a video", "ReelCatch finds media on HTTP and HTTPS pages."));
    return;
  }
  const sorted = [...list].sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file"));
  $("media-list").replaceChildren(...sorted.map(mediaCard));
}

const statusLabels = {preparing: "Reading playlist", saving: "Saving to Downloads", complete: "Saved", failed: "Failed", canceled: "Canceled"};
const jobRows = new Map();
function createJobRow(job) {
  const article = el("article");
  const meta = heading(article, job.filename.split(".").pop().toUpperCase(), job.filename, "");
  const details = el("p", "transfer-details"), bar = el("progress"), error = el("p", "error"), actions = el("div", "actions");
  bar.setAttribute("aria-label", "Download progress");
  const cancel = button("Cancel", "secondary", () => send("CANCEL", {id: job.id}));
  const reveal = button("Show in folder", "secondary", () => send("SHOW", {id: job.id}));
  const row = {article, meta, details, bar, error, actions, cancel, reveal};
  actions.append(cancel, reveal);
  article.append(details, bar, error, actions);
  jobRows.set(job.id, row);
  return row;
}

function jobCard(job) {
  const row = jobRows.get(job.id) || createJobRow(job);
  const running = ["preparing", "saving"].includes(job.status);
  const activity = job.status === "preparing" && job.activity;
  const fetching = activity?.phase === "fetching";
  let pct = Math.floor((job.progress || 0) * 100);
  let status = statusLabels[job.status];
  if (fetching) {
    status = "Downloading segments";
    pct = activity.total ? Math.floor(activity.completed / activity.total * 100) : 0;
  } else if (activity?.phase === "assembling") {
    status = "Writing MP4";
  }
  if (running && pct > 0) status += " · " + pct + "%";
  row.meta.textContent = status;
  row.details.hidden = !fetching;
  if (fetching) {
    const details = [];
    if (activity.total > 0) details.push(activity.completed.toLocaleString() + " of " + activity.total.toLocaleString() + " segments");
    if (activity.bytes > 0) details.push(readableBytes(activity.bytes) + " received");
    const stalled = Date.now() - activity.updated >= 15000;
    if (activity.rate > 0 && !stalled) details.push(readableBytes(activity.rate) + "/s");
    if (stalled) details.push("Waiting for data");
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
  row.error.hidden = !job.error || job.status !== "failed";
  row.error.textContent = row.error.hidden ? "" : job.error;
  row.cancel.hidden = !running;
  row.reveal.hidden = job.status !== "complete";
  row.actions.hidden = !running && job.status !== "complete";
  return row.article;
}

function renderJobs() {
  const count = jobs.filter(j => ["preparing", "saving"].includes(j.status)).length;
  $("job-count").textContent = count;
  $("job-count").hidden = !count;
  if (mode !== "jobs") return;
  const container = $("jobs-list");
  const ids = new Set(jobs.map(job => job.id));
  for (const [id, row] of jobRows) {
    if (!ids.has(id)) { row.article.remove(); jobRows.delete(id); }
  }
  if (!jobs.length) {
    container.replaceChildren(empty("No downloads yet", "Choose a file or stream from On this page to save it here."));
    return;
  }
  container.querySelector(".empty")?.remove();
  // Leave existing controls attached while transfer data updates under the pointer.
  let next = container.firstElementChild;
  for (const job of jobs) {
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
  const next = tab?.id != null ? await send("LIST") : [];
  if (version === listRevision) { list = next; renderMedia(); }
}

function show(section) {
  mode = section;
  const onMedia = mode === "media";
  $("media-tab").setAttribute("aria-pressed", String(onMedia));
  $("jobs-tab").setAttribute("aria-pressed", String(!onMedia));
  $("media-view").hidden = !onMedia;
  $("jobs-view").hidden = onMedia;
  if (!onMedia) { renderJobs(); refreshJobs().catch(err => notify(err.message)); }
}

let tabRevision = 0;
async function updateTab() {
  const version = ++tabRevision;
  const [next] = await chrome.tabs.query({active: true, windowId});
  if (tab && next?.url?.startsWith(chrome.runtime.getURL("panel.html"))) return;
  if (version !== tabRevision) return;
  const changed = next?.id !== tab?.id || next?.url !== tab?.url;
  tab = next;
  const supported = /^https?:\/\//.test(tab?.url || "");
  $("site").textContent = supported ? new URL(tab.url).hostname : "Current tab";
  if (changed) { qualities.clear(); selection.clear(); list = []; renderMedia(); }
  await refreshMedia();
  if (changed && supported) send("RESCAN_TAB").catch(() => {});
}

$("media-tab").onclick = () => show("media");
$("jobs-tab").onclick = () => show("jobs");
$("scan").onclick = async () => {
  $("scan").disabled = true;
  try { await send("RESCAN_TAB"); await refreshMedia(); notify("Page scanned."); }
  catch (error) { notify(error.message); }
  finally { $("scan").disabled = false; }
};
$("side").onclick = () => {
  chrome.sidePanel.open({windowId}).then(() => window.close()).catch(err => notify(err.message));
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes["media:" + tab?.id]) refreshMedia().catch(err => notify(err.message));
  if (area === "local" && changes.jobs) refreshJobs().catch(err => notify(err.message));
});
chrome.tabs.onActivated.addListener(info => {
  if (info.windowId === windowId) updateTab().catch(err => notify(err.message));
});
chrome.tabs.onUpdated.addListener((id, info) => {
  if (id === tab?.id && info.url) updateTab().catch(err => notify(err.message));
});
setInterval(() => {
  if (mode !== "jobs") return;
  if (jobs.some(j => j.status === "saving")) refreshJobs().catch(() => {});
  else if (jobs.some(j => j.status === "preparing" && j.activity?.phase === "fetching" && Date.now() - j.activity.updated >= 15000)) renderJobs();
}, 1200);

try {
  windowId = (await chrome.windows.getCurrent()).id;
  await Promise.all([updateTab(), refreshJobs()]);
} catch (error) { notify(error.message); }
