import { downloadSource } from "./catalog.js";
import { mediaRequest, sessionFor } from "./media-request.js";
import { preferredVideoChoice } from "./preferences.js";

function resolution(height) {
  return Number.isFinite(height) && height > 0 ? Math.round(height) + "p" : "";
}

function bitrateLabel(bitrate) {
  if (!Number.isFinite(bitrate) || bitrate <= 0) return "";
  return bitrate >= 1e6 ? Number((bitrate / 1e6).toFixed(2)) + " Mbps" : Math.round(bitrate / 1000) + " kbps";
}

export function downloadQuality(item, prefs, choices, previewHeight) {
  if (item.mediaType === "audio" || ["mp3", "m4a"].includes(prefs.format)) return "Audio";
  if (!item.hasMaster && item.renditions?.length) {
    if (item.renditions.every(r => r.audio)) return "Audio";
    const selected = downloadSource(item, {choice: "auto", qualityHeight: prefs.qualityHeight}).item;
    if (selected.height) return resolution(selected.height);
  }
  // A player's current frame can describe a fixed source, but an adaptive download chooses its own rendition.
  if (item.kind === "file" || choices?.[0]?.id === "source") {
    if (choices?.[0]?.audio) return "Audio";
    return resolution(item.height || choices?.[0]?.height || previewHeight) || (choices?.length ? "Original" : "");
  }
  if (!choices?.length) return "";
  const selected = preferredVideoChoice(choices, prefs.qualityHeight);
  return selected.audio ? "Audio" : resolution(selected.height) || bitrateLabel(selected.bitrate);
}

async function inspect(item, origin, signal) {
  const fetchMedia = mediaRequest(origin);
  if (item.kind === "hls") return (await import("./hls.js")).inspectHls(item.url, signal, fetchMedia);
  if (item.kind === "dash") return (await import("./dash.js")).inspectDash(item.url, signal, fetchMedia);
  return (await import("./export-media.js")).inspectFileQuality(item.url, signal, fetchMedia);
}

export function createQualityLabel(showLabel) {
  let item, prefs, origin, choices, previewHeight, pending, visible = false;

  function refresh() {
    if (!item) return;
    const quality = downloadQuality(item, prefs, choices, previewHeight);
    showLabel(quality || (item.kind === "file" ? "Original" : "Auto"));
    if (!visible || quality) {
      pending?.abort();
      pending = null;
      return;
    }
    if (pending || choices) return;
    const request = new AbortController();
    pending = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    inspect(item, origin, signal).catch(() => []).then(result => {
      if (request.signal.aborted) return;
      pending = null;
      choices = result;
      refresh();
    });
  }

  return {
    update(next, settings, pageUrl) {
      const nextOrigin = sessionFor(pageUrl, next.url, settings.sessionMedia);
      if (item?.url !== next.url || item?.kind !== next.kind || origin !== nextOrigin) {
        pending?.abort();
        pending = null;
        choices = undefined;
        previewHeight = 0;
      }
      item = next; prefs = settings; origin = nextOrigin;
      refresh();
    },
    setVisible(value) { visible = value; refresh(); },
    noteHeight(url, height) {
      if (url === item?.url && height > 0 && height !== previewHeight) { previewHeight = height; refresh(); }
    }
  };
}
