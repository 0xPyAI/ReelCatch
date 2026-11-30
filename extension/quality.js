import {byteCount} from "./discovery.js";
import { availableQualities, downloadSource } from "./catalog.js";
import { itemRequest, sessionFor } from "./media-request.js";
import { mp3Rates, preferredCaption, preferredVideoChoice } from "./preferences.js";

const audioExports = [{id:"export/m4a", format:"m4a", label:"Audio only · M4A"},
  ...mp3Rates.map(kbps => ({id:kbps === 192 ? "export/mp3" : "export/mp3/" + kbps, format:"mp3", mp3Kbps:kbps, label:"Audio only · MP3 · " + kbps + " kbps"}))];
const isAudioFormat = format => format === "mp3" || format === "m4a";

export function sizeLabel(bytes, estimate = false) {
  if (!(bytes > 0) || !Number.isFinite(bytes)) return "";
  const exp = Math.min(3, Math.max(0, Math.floor(Math.log10(bytes) / 3)));
  const size = Number((bytes / 1000 ** exp).toFixed(exp ? 1 : 0));
  return (estimate ? "~" : "") + size + " " + ["B","kB","MB","GB"][exp];
}

function resolution(height) {
  return Number.isFinite(height) && height > 0 ? Math.round(height) + "p" : "";
}

function bitrateLabel(bitrate) {
  if (!Number.isFinite(bitrate) || bitrate <= 0) return "";
  return bitrate >= 1e6 ? Number((bitrate / 1e6).toFixed(2)) + " Mbps" : Math.round(bitrate / 1000) + " kbps";
}

export function downloadQuality(item, prefs, choices, previewHeight) {
  if (item.mediaType === "audio" || ["mp3", "m4a"].includes(prefs.format)) return "Audio";
  if (item.youtubeExtra?.length) {
    const automatic = downloadSource(item, {choice:"auto", qualityHeight:prefs.qualityHeight}).item;
    if (automatic.youtubeExact) return resolution(automatic.youtubeExact.height);
  }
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
  const fetchMedia = itemRequest(item, origin);
  if (item.kind === "hls") return (await import("./hls.js")).inspectHls(item.url, signal, fetchMedia, {duration:item.duration});
  if (item.kind === "dash") return (await import("./dash.js")).inspectDash(item.url, signal, fetchMedia);
  let bytes;
  const readFile = async (url, init) => {
    const res = await fetchMedia(url, init);
    if (res.ok && !res.headers.has("content-encoding")) bytes ||= byteCount(res.headers, res.status);
    return res;
  };
  const choices = await (await import("./export-media.js")).inspectFileQuality(item.url, signal, readFile);
  return choices.map(q => ({...q, bytes}));
}

function sameQuality(choices, selected) {
  if (!selected.height || selected.id.startsWith("observed/")) return;
  const matches = choices.filter(q => q.height === selected.height && q.width === selected.width && q.bitrate === selected.bitrate && q.label === selected.baseLabel);
  if (matches.length === 1) return matches[0];
}

function shortLabel(choice) {
  if (choice.mp3Kbps) return choice.mp3Kbps + " kbps";
  if (choice.format) return choice.format.toUpperCase();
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

export function createQualityPicker(onChange, onMembers) {
  const listeners = new Set([onChange]);
  let item, prefs, origin, inspected, previewHeight, previewDuration, pending, selected, state, error = "", visible = false, fileDetails = false;

  function updateProbe() {
    const needsProbe = item.kind !== "file" || !(item.height || previewHeight || item.mediaType === "audio") || (fileDetails && (!item.bytes || !item.duration));
    if (!needsProbe || (!visible && listeners.size === 1)) {
      pending?.abort();
      pending = null;
      return;
    }
    if (inspected || pending || error) return;
    const request = new AbortController();
    pending = request;
    request.finished = inspect(item, origin, AbortSignal.any([request.signal, AbortSignal.timeout(15000)])).then(
      result => {
        if (request.signal.aborted) return;
        inspected = result;
        if (item.kind !== "file" && (!item.renditions || item.declaredSources) && onMembers) {
          const children = result.map(q => q.url).filter(url => url && url !== item.url);
          onMembers(item, [...new Set(children)]);
        }
      },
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
    const current = selected && (audioExports.find(q => q.id === selected.id) || qualities.find(q => q.id === selected.id)
      || qualities.find(q => q.observedId === selected.id || (!item.hasMaster && q.id === selected.observedId))
      || sameQuality(qualities, selected));
    if (current) selected = {...current, baseLabel:current.baseLabel || current.label};
    const prefer = prefs.qualityHeight ? "Prefer " + prefs.qualityHeight + "p or lower" : "Highest available";
    let autoLabel = "Automatic · " + (automatic === "Auto" ? prefer : automatic);
    if (fixed && !qualities.length) autoLabel = automatic === "Original" ? "Original quality" : automatic + " · Original";
    const duration = inspected?.find(q => q.duration > 0)?.duration || item.duration || previewDuration;
    const videos = qualities.filter(q => !q.audio);
    const auto = qualities.length ? preferredVideoChoice(videos.length ? videos : qualities, prefs.qualityHeight) : inspected?.[0];
    const live = inspected?.some(q => q.live);
    const locked = (item.epornerLoginHeights || []).map(h => ({id:"site-login/"+h,label:h+"p · Sign in on Eporner to download there",disabled:true}));
    const entries = [{id:"auto", label:autoLabel}, ...qualities, ...locked, ...audioExports].map(q => {
      const choice = q.id === "auto" ? auto : q;
      const format = q.format || (q.id === "auto" && prefs.format);
      const bitrate = format === "mp3" ? (q.mp3Kbps || 192) * 1000
        : format === "m4a" ? preferredCaption(qualities.filter(t => t.audio), prefs.audioLanguage)?.bitrate
        : choice?.outputBitrate || choice?.bitrate;
      const exact = q.id === "auto" && item.kind === "file" && !item.renditions?.length && prefs.format === "source" && !prefs.includeSubtitles && !prefs.audioLanguage && (item.bytes || auto?.bytes);
      const size = exact ? sizeLabel(exact) : !live && sizeLabel((q.duration || duration) * bitrate / 8, true);
      return size ? {...q, baseLabel:q.label, label:q.label + " · " + size} : q;
    });
    if (selected && !current) {
      entries.push({...selected, label:selected.label + (pending ? " · checking availability" : " · unavailable"), disabled:true});
    }
    if (pending && item.kind !== "file") entries.push({id:"loading",label:"Loading qualities…",disabled:true});
    if (error && item.kind !== "file") entries.push({id:"error",label:"Could not read the playlist qualities",disabled:true});
    let format = prefs.format;
    if (selected?.format) format = selected.format;
    else if (selected?.audio) format = isAudioFormat(format) ? format : "m4a";
    else if (selected && isAudioFormat(format)) format = "source";
    state = {entries, format, audioSelected:!!(selected?.audio || selected?.format), value:selected?.id || "auto", label:selected ? shortLabel(selected) : automatic,
      live:!!inspected?.length && inspected.every(q => q.live), error, unavailable:!!selected && !current};
    for (const listener of listeners) listener(state);
  }
  return {
    update(next, settings, pageUrl) {
      const nextOrigin = sessionFor(pageUrl, next.url, settings.sessionMedia);
      if (item?.url !== next.url || item?.kind !== next.kind || item?.inlineDash !== next.inlineDash || origin !== nextOrigin) {
        pending?.abort();
        pending = null;
        inspected = undefined;
        previewHeight = 0; previewDuration = 0; fileDetails = false;
        error = "";
      }
      item = next; prefs = settings; origin = nextOrigin;
      refresh();
    },
    setVisible(value) { visible = value; refresh(); },
    retry() { fileDetails = true; error = ""; refresh(); },
    async reinspect() { pending?.abort(); pending = null; inspected = undefined; error = ""; refresh(); await pending?.finished; },
    subscribe(listener) {
      listeners.add(listener); refresh();
      return () => { listeners.delete(listener); refresh(); };
    },
    choose(id) {
      if (id === "auto") selected = undefined;
      else {
        const choice = state.entries.find(q => q.id === id && !q.disabled);
        if (!choice) return;
        selected = {...choice, baseLabel:choice.baseLabel || choice.label};
      }
      refresh();
    },
    downloadOptions(format = state.format, language = prefs.audioLanguage) {
      if (state.unavailable) throw new Error(pending ? "Checking whether this quality is still available. Try again in a moment." : "This quality is unavailable. Choose another quality to download.");
      if (isAudioFormat(format)) {
        const tracks = state.entries.filter(q => q.audio && !q.disabled);
        const track = selected && !selected.format ? selected : preferredCaption(tracks, language || "");
        return {choice:track?.id || "auto", format, qualityLabel:format.toUpperCase(), ...(format === "mp3" ? {mp3Kbps:selected?.mp3Kbps || 192} : {})};
      }
      if (!selected || selected.format) return {};
      return {choice:selected.id, qualityLabel:shortLabel(selected), ...(format !== prefs.format ? {format} : {})};
    },
    noteHeight(url, height, duration) {
      if (url !== item?.url) return;
      let changed = false;
      if (height > 0 && height !== previewHeight) { previewHeight = height; changed = true; }
      if (duration > 0 && Number.isFinite(duration) && duration !== previewDuration) { previewDuration = duration; changed = true; }
      if (changed) refresh();
    }
  };
}
