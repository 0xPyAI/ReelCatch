import {extensionApi} from "./platform.js";
import { safeFilename } from "./discovery.js";

export const formats = ["source", "mp4", "mkv", "webm", "m4a", "mp3"];
export const formatLabels = {source: "Original file / MP4 stream", mp4: "MP4 video", mkv: "Matroska video (.mkv)", webm: "WebM video", m4a: "M4A audio", mp3: "MP3 audio"};
export const mp3Rates = [128, 192, 320];
export const heights = [0, 2160, 1440, 1080, 720, 480, 360];
const defaults = {
  format: "source", qualityHeight: 0, audioLanguage: "", subtitleLanguage: "", includeSubtitles: false,
  folder: "", template: "{title}", selector: "", saveAs: false, maxConcurrent: 3, history: true,
  sort: "streams", theme: "system", rules: []
};
const enumValue = (v, choices, fallback) => choices.includes(v) ? v : fallback;
const text = (v, max = 180) => typeof v === "string" ? v.trim().slice(0, max) : "";
const bool = (v, fallback) => typeof v === "boolean" ? v : fallback;
export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

export function folderPath(input) {
  const value = text(input, 200).replaceAll("\\", "/");
  if (!value) return "";
  const parts = value.split("/");
  if (parts.length > 5 || parts.some(p => !p || p.length > 60 || /^\.+$/.test(p) || /[. ]$|[<>:"|?*\x00-\x1f]/.test(p)
    || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p))) {
    throw new Error("Choose a relative Downloads subfolder, such as Videos/Courses.");
  }
  return parts.join("/");
}

export function normalizeSettings(input = {}) {
  const concurrency = Number(input.maxConcurrent);
  const ruleList = Array.isArray(input.rules) ? input.rules : [];
  const rules = ruleList.map(rule => {
    const host = text(rule?.host).toLowerCase().replace(/^\*\./, "");
    if (!host || !/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
      throw new Error("Enter a hostname for each site rule, such as example.com.");
    }
    return {host, folder: folderPath(rule.folder), template: text(rule.template), selector: text(rule.selector), sessionMedia: rule.sessionMedia === true,
      format: enumValue(rule.format, formats, ""), qualityHeight: heights.includes(Number(rule.qualityHeight)) && rule.qualityHeight !== "" && rule.qualityHeight != null ? Number(rule.qualityHeight) : null};
  });
  return {
    format: enumValue(input.format, formats, defaults.format),
    qualityHeight: enumValue(Number(input.qualityHeight), heights, 0),
    audioLanguage: text(input.audioLanguage), subtitleLanguage: text(input.subtitleLanguage),
    includeSubtitles: bool(input.includeSubtitles, false), folder: folderPath(input.folder),
    template: text(input.template) || defaults.template, selector: "", saveAs: bool(input.saveAs, false),
    maxConcurrent: Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : defaults.maxConcurrent,
    restartStreams: bool(input.restartStreams, false), history: bool(input.history, true), historyLimit: enumValue(Number(input.historyLimit), [0,10,40,80,200], 0),
    notifications: bool(input.notifications, false), contextMenu: bool(input.contextMenu, true),
    prepareQualities: bool(input.prepareQualities, true),
    sort: enumValue(input.sort, ["streams", "size", "name", "newest", "oldest"], "streams"),
    theme: enumValue(input.theme, ["system", "light", "dark"], "system"),
    textSize: enumValue(input.textSize, ["normal","large","larger"],"normal"), width: enumValue(input.width, ["compact","standard","wide"],"standard"), rules
  };
}

export async function readSettings() {
  return normalizeSettings((await extensionApi().storage.local.get("preferences")).preferences || {});
}

export function siteSettings(settings, host) {
  const rule = settings.rules.filter(r => host === r.host || host.endsWith("." + r.host)).sort((a,b) => b.host.length - a.host.length)[0];
  if (!rule) return settings;
  return {...settings, folder: [settings.folder, rule.folder].filter(Boolean).join("/"), template: rule.template || settings.template,
    selector: rule.selector, sessionMedia: rule.sessionMedia, format: rule.format || settings.format, qualityHeight: rule.qualityHeight ?? settings.qualityHeight};
}

// Manifest readers order video choices by descending height, then bitrate.
export function preferredVideoChoice(choices, ceiling) {
  if (!(ceiling > 0)) return choices[0];
  const measured = choices.filter(choice => choice.height > 0);
  return measured.find(choice => choice.height <= ceiling) || measured.at(-1) || choices[0];
}

export function normalizeOptions(input = {}, settings = defaults) {
  const intent = enumValue(input.intent, ["download", "record", "subtitle"], "download");
  const start = Number(input.start || 0), end = Number(input.end || 0), maxDuration = Number(input.maxDuration || 0);
  if ([start,end,maxDuration].some(n => !Number.isFinite(n) || n < 0) || (end && end <= start)) {
    throw new Error("Enter valid times. The end must be later than the start.");
  }
  if (intent !== "download" && (start || end)) throw new Error("Set clip times when downloading a finished video.");
  const format = enumValue(input.format, formats, settings.format);
  const handleSubs = !["m4a","mp3"].includes(format) && intent !== "record";
  const caption = text(input.caption, 1200) || (settings.includeSubtitles && handleSubs ? "preferred" : "none");
  if (intent === "subtitle" && ["none","preferred"].includes(caption)) throw new Error("Choose a subtitle track to export.");
  return {intent, format, choice: text(input.choice, 600) || "auto", qualityHeight: enumValue(Number(input.qualityHeight ?? settings.qualityHeight), heights, 0),
    audioLanguage: text(input.audioLanguage ?? settings.audioLanguage), subtitleLanguage: text(settings.subtitleLanguage),
    caption: intent === "subtitle" || handleSubs ? caption : "none", captionFormat: input.captionFormat === "srt" ? "srt" : "vtt",
    mp3Kbps: format === "mp3" ? enumValue(Number(input.mp3Kbps), mp3Rates, 192) : 0,
    audioTags: ["mp3","m4a"].includes(format) && input.audioTags === true,
    start, end, maxDuration, name: text(input.name, 230), saveAs: bool(input.saveAs, settings.saveAs), qualityLabel: text(input.qualityLabel, 45)};
}

export function outputDetails(item, opts) {
  if (opts.intent === "subtitle") return {ext: opts.captionFormat, process: true};
  if (opts.format === "source" && item.kind === "file" && item.mediaType === "audio") {
    if (!opts.start && !opts.end) return {ext: item.ext, process: false};
    return {ext: item.ext === "mp3" ? "mp3" : "m4a", process: true};
  }
  const editing = opts.start > 0 || opts.end > 0 || opts.caption !== "none" || !!opts.audioLanguage;
  const native = item.kind === "file" && opts.intent === "download" && opts.format === "source" && !editing;
  if (native) return {ext: item.ext, process: false};
  return {ext: opts.format === "source" ? "mp4" : opts.format, process: true};
}

export function defaultTitle(item, pageTitle) {
  if (item.title) return item.title;
  if (item.filename) return item.filename.replace(/\.[a-z0-9]{1,5}$/i, "");
  if (pageTitle) return pageTitle;
  try { return decodeURIComponent(new URL(item.url).pathname.split("/").pop()).replace(/\.[a-z0-9]{1,5}$/i, "") || "Video"; }
  catch { return "Video"; }
}

export function downloadPath(item, opts, settings, {host, pageTitle, selectedText = "", now = new Date()}) {
  const {ext} = outputDetails(item, opts);
  const vars = {title: defaultTitle(item, pageTitle), site: host, hostname: host, date: now.toLocaleDateString("sv-SE"),
    time: now.toTimeString().slice(0, 8).replaceAll(":", "-"), format: ext, quality: opts.qualityLabel || (opts.qualityHeight ? opts.qualityHeight + "p" : "source"), selector: selectedText};
  const name = opts.name || settings.template.replace(/\{(title|site|hostname|date|time|format|quality|selector)\}/g, (_, key) => vars[key]);
  return [settings.folder, safeFilename(name, ext)].filter(Boolean).join("/");
}

export function preferredCaption(tracks, languages = "") {
  for (const lang of languages.toLowerCase().split(",").map(s => s.trim()).filter(Boolean)) {
    const matched = tracks.find(t => t.language?.toLowerCase() === lang)
      || tracks.find(t => t.language?.toLowerCase().split("-")[0] === lang.split("-")[0]);
    if (matched) return matched;
  }
  return tracks.find(t => t.default) || tracks[0];
}
