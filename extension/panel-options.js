import { defaultTitle, formatLabels, formats, preferredCaption } from "./preferences.js";
import { renderQualitySelect } from "./quality.js";
import {downloadSource} from "./catalog.js";

const $ = id => document.getElementById(id);
const reset = (id, entries) => $(id).replaceChildren(...entries.map(([value,label]) => new Option(label,value)));

import {youtubePlaylistId} from "./youtube-playlist.js";

export function setupDialogs(send, showJobs, openPlayer, notify, refreshSource, openPlaylist) {
  let current, revision = 0;
  const dialog = $("download-options");
  reset("format", formats.map(f => [f, formatLabels[f]]));
  function message(id, text) { $(id).textContent = text; $(id).hidden = !text; }
  function updateIntent() {
    if (!current) return;
    const subtitleOnly = $("intent").value === "subtitle";
    if (subtitleOnly && current.preferred && ["none","preferred"].includes($("captions").value)) {
      $("captions").value = current.preferred;
    }
    if (current.notes !== undefined) {
      const missing = subtitleOnly && !current.preferred ? "No downloadable text track was found." : "";
      message("option-status", [current.qualityError, current.notes, missing].filter(Boolean).join(" "));
    }
    labels();
  }
  function labels() {
    if (!current) return;
    const intent = $("intent").value, only = intent === "subtitle", recording = intent === "record";
    const audioOnly = ["m4a","mp3"].includes($("format").value);
    $("label-format").hidden = only;
    $("label-mp3").hidden = only || $("format").value !== "mp3";
    $("label-tags").hidden = only || !audioOnly;
    $("label-quality").hidden = (current.item.kind === "file" && !current.item.renditions?.length);
    $("label-audio").hidden = only || $("audio-track").options.length < 2 && !current.prefs.audioLanguage;
    $("label-captions").hidden = !only && (recording || audioOnly);
    $("label-caption-format").hidden = !only;
    $("label-duration").hidden = !recording;
    $("clip-fields").hidden = recording || only;
    $("confirm-download").textContent = only ? "Save subtitles" : recording ? "Start recording" : "Download";
    $("confirm-download").disabled = only && ["none","preferred",""].includes($("captions").value);
  }
  async function loadTracks(entry, choice) {
    const stamp = ++entry.trackRevision;
    const language = $("audio-track").value, caption = $("captions").value;
    entry.preferred = undefined; entry.notes = undefined;
    reset("audio-track", [["",entry.prefs.audioLanguage ? "Preferred · " + entry.prefs.audioLanguage : "Original / default"]]);
    reset("captions", [["none","Off"],["preferred","Use subtitle preferences"]]);
    $("captions").value = entry.prefs.includeSubtitles ? "preferred" : "none";
    message("option-status","Looking for tracks…");
    try {
      const data = await send("DETAILS", {itemId:entry.item.id, tracksOnly:true, choice});
      if (entry !== current || stamp !== entry.trackRevision || !dialog.open) return;
      for (const t of data.audio) $("audio-track").add(new Option(t.label || t.language,t.language));
      for (const t of data.captions) $("captions").add(new Option(t.label || t.language || "Subtitle track",t.id));
      if (language && data.audio.some(t => t.language === language)) $("audio-track").value = language;
      if (caption && [...$("captions").options].some(o => o.value === caption)) $("captions").value = caption;
      entry.preferred = preferredCaption(data.captions,entry.prefs.subtitleLanguage)?.id;
      entry.notes = [data.qualityError,data.captionError].filter(Boolean).join(" ");
    } catch (error) {
      if (entry !== current || stamp !== entry.trackRevision || !dialog.open) return;
      entry.notes = error.message;
    }
    updateIntent();
  }
  const open = async (item, prefs, pageTitle, picker, pageUrl) => {
    ++revision;
    current = {item,prefs,picker,pageUrl,trackRevision:0};
    $("check-link").disabled = $("recover-link").disabled = false;
    $("download-form").reset();
    $("option-source").textContent = defaultTitle(item, pageTitle);
    $("filename").placeholder = defaultTitle(item, pageTitle);
    $("filename").value = "";
    reset("intent", [["download","Download media"],...(item.kind === "hls" ? [["record","Record live HLS"]] : []),["subtitle","Save subtitles separately"]]);
    $("format").value = prefs.format; $("save-as").checked = prefs.saveAs;
    reset("audio-track", [["",prefs.audioLanguage ? "Preferred · " + prefs.audioLanguage : "Original / default"]]);
    reset("captions", [["none","Off"],["preferred","Use subtitle preferences"]]);
    $("captions").value = prefs.includeSubtitles ? "preferred" : "none";
    $("clip-fields").open = false;
    message("link-status", ""); $("recover-link").hidden = true;
    message("option-status","Looking for tracks…");
    labels(); dialog.showModal();
    picker.retry();
    current.unsubscribe = picker.subscribe(state => {
      if (current.selectedQuality === undefined) $("format").value = state.format;
      else if (current.selectedQuality !== state.value && (state.audioSelected || current.audioSelected)) {
        const keepAudioFormat = state.audioSelected && !state.value.startsWith("export/") && ["m4a","mp3"].includes($("format").value);
        if (!keepAudioFormat) $("format").value = state.format;
      }
      const rate = state.entries.find(e => e.id === state.value)?.mp3Kbps;
      if (rate && current.selectedQuality !== state.value) $("mp3-rate").value = rate;
      current.selectedQuality = state.value;
      current.audioSelected = state.audioSelected;
      renderQualitySelect($("quality"), state);
      for (const option of $("format").options) if (["m4a","mp3"].includes(option.value)) option.disabled = state.silent;
      if (state.silent && ["m4a","mp3"].includes($("format").value)) $("format").value = "source";
      current.qualityError = state.error;
      if (!state.unavailable) {
        const choice = picker.downloadOptions($("format").value,$("audio-track").value).choice || "auto";
        const route = downloadSource(current.item,{choice}).item;
        if (current.trackChoice !== choice || current.trackUrl !== route.url || current.trackBody !== (route.inlineDash || route.inlineHls)) {
          current.trackChoice = choice; current.trackUrl = route.url; current.trackBody = route.inlineDash || route.inlineHls;
          const intent = $("intent").value;
          reset("intent",[["download","Download media"],...(route.kind === "hls" ? [["record","Record live HLS"]] : []),["subtitle","Save subtitles separately"]]);
          if ([...$("intent").options].some(o => o.value === intent)) $("intent").value = intent;
          void loadTracks(current,choice);
        }
      }
      if (state.live && !current.seenLive && $("intent").value === "download") $("intent").value = "record";
      current.seenLive = state.live;
      updateIntent();
    });
  };
  $("quality").onchange = () => current?.picker.choose($("quality").value);
  $("intent").onchange = updateIntent;
  $("format").onchange = () => {
    const format = $("format").value;
    if (current?.audioSelected) {
      if (!["m4a","mp3"].includes(format)) current.picker.choose("auto");
      else if (current.selectedQuality.startsWith("export/")) current.picker.choose("export/" + format);
      $("format").value = format;
    }
    labels();
  };
  async function check(rescan) {
    const entry = current, seq = revision;
    if (!entry) return;
    $("check-link").disabled = $("recover-link").disabled = true;
    message("link-status", rescan ? "Scanning the page for a fresh link…" : "Checking the selected media…");
    try {
      if (rescan) {
        const fresh = await refreshSource(entry.item.id);
        if (seq !== revision) return;
        entry.item = fresh;
        entry.picker.update(fresh, entry.prefs, entry.pageUrl);
        await entry.picker.reinspect();
      }
      if (seq !== revision) return;
      const quality = entry.picker.downloadOptions($("format").value, $("audio-track").value);
      const result = await send("CHECK_LINK", {itemId:entry.item.id, options:{audioLanguage:$("audio-track").value || entry.prefs.audioLanguage,...quality}});
      if (seq !== revision) return;
      message("link-status", result.message); $("recover-link").hidden = result.ok;
    } catch (error) {
      if (seq === revision) { message("link-status", error.message); $("recover-link").hidden = false; }
    } finally { if (seq === revision) $("check-link").disabled = $("recover-link").disabled = false; }
  }
  $("check-link").onclick = () => check(false);
  $("recover-link").onclick = () => check(true);
  $("captions").onchange = labels;
  $("open-preview").onclick = () => {
    if (!current) return;
    const id = current.item.id;
    current.picker.setPreviewLanguage($("audio-track").value);
    dialog.close(); openPlayer(id);
  };
  $("copy-source").onclick = async () => {
    if (!current) return;
    try {
      const item = downloadSource(current.item,{choice:current.trackChoice || "auto"}).item;
      await navigator.clipboard.writeText((item.inlineDash && item.renditions?.[0]?.url) || item.url);
      dialog.close(); notify("Media link copied.");
    }
    catch { message("option-status", "The media link could not be copied."); }
  };
  for (const close of document.querySelectorAll("[data-close]")) close.onclick = () => close.closest("dialog").close();
  dialog.onclose = () => { revision++; current?.unsubscribe(); current = null; };
  $("download-form").onsubmit = async event => {
    event.preventDefault();
    if (!current) return;
    const intent = $("intent").value;
    const opts = {intent, format: $("format").value, name: $("filename").value, saveAs: $("save-as").checked,
      audioLanguage: $("audio-track").value || current.prefs.audioLanguage, caption: $("captions").value,
      captionFormat: $("caption-format").value, start: intent === "download" ? $("clip-start").value : 0,
      end: intent === "download" ? $("clip-end").value : 0, maxDuration: intent === "record" ? Number($("record-minutes").value) * 60 : 0};
    $("confirm-download").disabled = true;
    try {
      const quality = intent === "subtitle" ? {choice:current.trackChoice || "auto"} : current.picker.downloadOptions(opts.format, opts.audioLanguage);
      await send("SAVE",{itemId:current.item.id,options:{...opts,...quality, mp3Kbps:Number($("mp3-rate").value), audioTags:$("audio-tags").checked}});
      dialog.close(); showJobs();
    }
    catch (error) { message("option-status",error.message); }
    finally { labels(); }
  };
  $("add-links").onclick = () => { message("links-error",""); $("links-dialog").showModal(); $("media-links").focus(); };
  $("links-form").onsubmit = async event => {
    event.preventDefault();
    const submit = $("links-form").querySelector("[type=submit]"); submit.disabled = true;
    try {
      const value = $("media-links").value.trim();
      if (!/\s|,/.test(value) && youtubePlaylistId(value)) {
        $("links-form").reset(); $("links-dialog").close();
        await openPlaylist(value);
        return;
      }
      await send("MANUAL",{urls:$("media-links").value,hint:$("link-type").value});
      $("links-form").reset(); $("links-dialog").close(); showJobs();
    } catch (error) { message("links-error",error.message); }
    finally { submit.disabled = false; }
  };
  return {open, invalidate() { if (dialog.open) dialog.close(); }};
}
