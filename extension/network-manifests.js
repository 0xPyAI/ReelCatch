import {isMediaFragment} from "./discovery.js";

// Some MSE players fetch /manifest or /playlist as plain text or a generic binary.
// Keep only successful GETs that the browser actually saw in a frame.
function manifestCandidate(details) {
  if (!["xmlhttprequest","media","other"].includes(details.type) || details.method !== "GET" ||
      ![200,206].includes(details.statusCode) || details.tabId < 0 || details.frameId < 0) return false;
  const mime = details.responseHeaders?.find(h => h.name.toLowerCase() === "content-type")?.value?.split(";")[0].trim().toLowerCase() || "";
  if (mime && !["text/plain","text/xml","application/xml","application/octet-stream","binary/octet-stream"].includes(mime)) return false;
  let url;
  try { url = new URL(details.url); } catch { return false; }
  if (!["https:","http:"].includes(url.protocol) || url.username || url.password || details.url.length > 8192 ||
      isMediaFragment(details.url, "video/mp4") || /\.[a-z0-9]{2,6}\/?$/i.test(url.pathname)) return false;
  return /\/(?:manifest|playlist|master)(?:\/|$)/i.test(url.pathname) ||
    /\/(?:hls|dash)\/(?:[^/]+\/)*index\/?$/i.test(url.pathname);
}

export function networkManifestDetector(frameContext, identify, save) {
  const tabs = new Map();
  function clear(tabId, frameId) {
    if (frameId === undefined) tabs.delete(tabId);
    else tabs.get(tabId)?.delete(frameId);
  }
  async function check(tabId, frameId) {
    const entries = tabs.get(tabId)?.get(frameId);
    if (!entries?.size) return;
    const frame = await frameContext(tabId, frameId);
    if (!frame) return;
    for (const hit of entries.values()) {
      if (entries !== tabs.get(tabId)?.get(frameId)) return;
      if (hit.checked || hit.timeStamp < frame.since || hit.documentId && frame.documentId && hit.documentId !== frame.documentId ||
          hit.documentUrl && hit.documentUrl !== frame.url.split("#")[0]) continue;
      hit.checked = true;
      const format = await identify(hit.url, "manifest", AbortSignal.timeout(4500)).catch(() => null);
      if (format && entries === tabs.get(tabId)?.get(frameId) && entries.get(hit.url) === hit) {
        await save(tabId, [{url:hit.url, ...format}], {tab:{id:tabId}, frameId, documentId:frame.documentId,
          url:frame.url, timeStamp:hit.timeStamp, verifyDocument:true});
      }
    }
  }
  function observe(details) {
    if (!manifestCandidate(details)) return;
    const {tabId, frameId, url, documentId, timeStamp} = details;
    if (!tabs.has(tabId)) tabs.set(tabId, new Map());
    const frames = tabs.get(tabId);
    if (!frames.has(frameId)) frames.set(frameId, new Map());
    const entries = frames.get(frameId);
    const previous = entries.get(url);
    if (previous && previous.documentId === documentId && timeStamp - previous.timeStamp < 30000) return;
    entries.delete(url);
    entries.set(url, {url, documentId, timeStamp, documentUrl:details.documentUrl?.split("#")[0]});
    if (entries.size > 16) entries.delete(entries.keys().next().value);
    return check(tabId, frameId);
  }
  return {observe, check, clear};
}
