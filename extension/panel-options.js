import { defaultTitle, formatLabels, formats, preferredCaption } from "./preferences.js";

const $ = id => document.getElementById(id);
const reset = (id, entries) => $(id).replaceChildren(...entries.map(([value,label]) => new Option(label,value)));

export function setupDialogs(send, showJobs, openPlayer, notify) {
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
      message("option-status", current.notes || missing);
    }
    labels();
  }
  function labels() {
    if (!current) return;
    const intent = $("intent").value, only = intent === "subtitle", recording = intent === "record";
    const audioOnly = ["m4a","mp3"].includes($("format").value);
    $("label-format").hidden = only;
    $("label-quality").hidden = only || (current.item.kind === "file" && !(current.item.renditions?.length > 1));
    $("label-audio").hidden = only || $("audio-track").options.length < 2 && !current.prefs.audioLanguage;
    $("label-captions").hidden = !only && (recording || audioOnly);
    $("label-caption-format").hidden = !only;
    $("label-duration").hidden = !recording;
    $("clip-fields").hidden = recording || only;
    $("confirm-download").textContent = only ? "Save subtitles" : recording ? "Start recording" : "Download";
    $("confirm-download").disabled = only && ["none","preferred",""].includes($("captions").value);
  }
  const open = async (item, prefs, pageTitle) => {
    const seq = ++revision;
    current = {item,prefs};
    $("download-form").reset();
    $("option-source").textContent = defaultTitle(item, pageTitle);
    $("filename").placeholder = defaultTitle(item, pageTitle);
    $("filename").value = "";
    reset("intent", [["download","Download media"],...(item.kind === "hls" ? [["record","Record live HLS"]] : []),["subtitle","Save subtitles separately"]]);
    $("format").value = prefs.format; $("save-as").checked = prefs.saveAs;
    reset("quality", [["auto",prefs.qualityHeight ? "Prefer " + prefs.qualityHeight + "p or lower" : "Highest available"]]);
    reset("audio-track", [["",prefs.audioLanguage ? "Preferred · " + prefs.audioLanguage : "Original / default"]]);
    reset("captions", [["none","Off"],["preferred","Use subtitle preferences"]]);
    $("captions").value = prefs.includeSubtitles ? "preferred" : "none";
    $("clip-fields").open = false;
    message("option-status","Looking for tracks…");
    labels(); dialog.showModal();
    try {
      const data = await send("DETAILS", {itemId: item.id});
      if (!dialog.open || seq !== revision) return;
      for (const q of data.qualities) $("quality").add(new Option(q.label, q.id));
      if (data.qualities.length && data.qualities.every(q => q.live) && $("intent").value === "download") $("intent").value = "record";
      for (const t of data.audio) $("audio-track").add(new Option(t.label || t.language,t.language));
      for (const t of data.captions) $("captions").add(new Option(t.label || t.language || "Subtitle track", t.id));
      current.preferred = preferredCaption(data.captions,prefs.subtitleLanguage)?.id;
      current.notes = [data.qualityError, data.captionError].filter(Boolean).join(" ");
      updateIntent();
    } catch (error) {
      if (seq === revision && dialog.open) {
        current.notes = error.message;
        updateIntent();
      }
    }
  };
  $("intent").onchange = updateIntent;
  $("format").onchange = labels; $("captions").onchange = labels;
  $("open-preview").onclick = () => {
    if (!current) return;
    const id = current.item.id;
    dialog.close(); openPlayer(id);
  };
  $("copy-source").onclick = async () => {
    if (!current) return;
    try { await navigator.clipboard.writeText(current.item.url); dialog.close(); notify("Media link copied."); }
    catch { message("option-status", "The media link could not be copied."); }
  };
  for (const close of document.querySelectorAll("[data-close]")) close.onclick = () => close.closest("dialog").close();
  dialog.onclose = () => { revision++; current = null; };
  $("download-form").onsubmit = async event => {
    event.preventDefault();
    if (!current) return;
    const intent = $("intent").value, choice = $("quality").value;
    const opts = {intent, choice, format: $("format").value, name: $("filename").value, saveAs: $("save-as").checked,
      qualityLabel: choice === "auto" ? "" : $("quality").selectedOptions[0].textContent.split(" · ")[0],
      audioLanguage: $("audio-track").value || current.prefs.audioLanguage, caption: $("captions").value,
      captionFormat: $("caption-format").value, start: intent === "download" ? $("clip-start").value : 0,
      end: intent === "download" ? $("clip-end").value : 0, maxDuration: intent === "record" ? Number($("record-minutes").value) * 60 : 0};
    $("confirm-download").disabled = true;
    try { await send("SAVE",{itemId:current.item.id,options:opts}); dialog.close(); showJobs(); }
    catch (error) { message("option-status",error.message); }
    finally { labels(); }
  };
  $("add-links").onclick = () => { message("links-error",""); $("links-dialog").showModal(); $("media-links").focus(); };
  $("links-form").onsubmit = async event => {
    event.preventDefault();
    const submit = $("links-form").querySelector("[type=submit]"); submit.disabled = true;
    try {
      await send("MANUAL",{urls:$("media-links").value,hint:$("link-type").value});
      $("links-form").reset(); $("links-dialog").close(); showJobs();
    } catch (error) { message("links-error",error.message); }
    finally { submit.disabled = false; }
  };
  return {open, invalidate() { if (dialog.open) dialog.close(); }};
}
