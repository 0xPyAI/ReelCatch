import { availableQualities, downloadSource } from "./catalog.js";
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

function shortLabel(choice) {
  return choice.audio ? "Audio" : resolution(choice.height) || bitrateLabel(choice.bitrate) || choice.label?.split(" · ")[0] || "Original";
}

// Keep the open native menu intact when previews or unrelated catalog entries update.
export function renderQualitySelect(select, state) {
  const entries = state.entries;
  if (select.length !== entries.length || entries.some((entry, i) => {
    const option = select.options[i];
    return option.value !== entry.id || option.text !== entry.label || option.disabled !== !!entry.disabled;
  })) {
    select.replaceChildren(...entries.map(entry => {
      const option = new Option(entry.label, entry.id);
      option.disabled = !!entry.disabled;
      return option;
    }));
  }
  if (select.value !== state.value) select.value = state.value;
}

export function createQualityPicker(onChange) {
  const listeners = new Set([onChange]);
  let item, prefs, origin, inspected, previewHeight, pending, selected, state, error = "", visible = false;

  function updateProbe() {
    const needsProbe = item.kind !== "file" || !(item.height || previewHeight || item.mediaType === "audio");
    if (!needsProbe || (!visible && listeners.size === 1)) {
      pending?.abort();
      pending = null;
      return;
    }
    if (inspected || pending || error) return;
    const request = new AbortController();
    pending = request;
    inspect(item, origin, AbortSignal.any([request.signal, AbortSignal.timeout(15000)])).then(
      result => { if (!request.signal.aborted) inspected = result; },
      failure => { if (!request.signal.aborted) error = failure.message || "Could not read qualities."; }
    ).finally(() => {
      if (pending === request) { pending = null; refresh(); }
    });
  }

  function refresh() {
    if (!item) return;
    updateProbe();
    const automatic = downloadQuality(item, prefs, inspected, previewHeight) || (item.kind === "file" ? "Original" : "Auto");
    const fixed = item.kind === "file" || inspected?.[0]?.id === "source";
    const qualities = availableQualities(item, inspected).filter(q => q.id !== "source");
    const current = selected && (qualities.find(q => q.id === selected.id)
      || qualities.find(q => q.observedId === selected.id || (!item.hasMaster && q.id === selected.observedId)));
    if (current) selected = current;
    const prefer = prefs.qualityHeight ? "Prefer " + prefs.qualityHeight + "p or lower" : "Highest available";
    let autoLabel = "Automatic · " + (automatic === "Auto" ? prefer : automatic);
    if (fixed && !qualities.length) autoLabel = automatic === "Original" ? "Original quality" : automatic + " · Original";
    const entries = [{id:"auto", label:autoLabel}, ...qualities];
    if (selected && !current) {
      entries.push({...selected, label:selected.label + (pending ? " · checking availability" : " · unavailable"), disabled:true});
    }
    if (pending && item.kind !== "file") entries.push({id:"loading",label:"Loading qualities…",disabled:true});
    if (error && item.kind !== "file") entries.push({id:"error",label:"Could not read the playlist qualities",disabled:true});
    state = {entries, value:selected?.id || "auto", label:selected ? shortLabel(selected) : automatic,
      live:!!inspected?.length && inspected.every(q => q.live), error, unavailable:!!selected && !current};
    for (const listener of listeners) listener(state);
  }
  return {
    update(next, settings, pageUrl) {
      const nextOrigin = sessionFor(pageUrl, next.url, settings.sessionMedia);
      if (item?.url !== next.url || item?.kind !== next.kind || origin !== nextOrigin) {
        pending?.abort();
        pending = null;
        inspected = undefined;
        previewHeight = 0;
        error = "";
      }
      item = next; prefs = settings; origin = nextOrigin;
      refresh();
    },
    setVisible(value) { visible = value; refresh(); },
    retry() { if (error) { error = ""; refresh(); } },
    subscribe(listener) {
      listeners.add(listener); refresh();
      return () => { listeners.delete(listener); refresh(); };
    },
    choose(id) {
      if (id === "auto") selected = undefined;
      else {
        const choice = state.entries.find(q => q.id === id && !q.disabled);
        if (!choice) return;
        selected = choice;
      }
      refresh();
    },
    downloadOptions() {
      if (state.unavailable) throw new Error(pending ? "Checking whether this quality is still available. Try again in a moment." : "This quality is unavailable. Choose another quality to download.");
      return selected ? {choice:selected.id, qualityLabel:shortLabel(selected)} : {};
    },
    noteHeight(url, height) {
      if (url === item?.url && height > 0 && height !== previewHeight) { previewHeight = height; refresh(); }
    }
  };
}
