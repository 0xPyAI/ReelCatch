import {ALL_FORMATS, BlobSource, EncodedPacketSink, HLS, Input} from "./vendor/mediabunny.mjs";
import {languagePreferences, languageRank} from "./export-media.js";

export function expectedOutput(item, options, selected = {}, copyOriginal = false) {
  const audioOnly = ["m4a","mp3"].includes(options.format) || item.mediaType === "audio" || selected.video === false;
  const total = selected.duration || item.duration;
  const end = Math.min(total || Infinity, options.end || Infinity);
  return {
    video: !audioOnly && (selected.video ?? (item.mediaType === "video" || !!item.height)),
    audio: audioOnly || !!selected.audio || !!options.audioLanguage || !!item.hasAudio,
    width: audioOnly ? 0 : selected.width || item.width,
    height: audioOnly ? 0 : selected.height || item.height || Number(/^(\d+)p$/i.exec(options.qualityLabel || "")?.[1]) || undefined,
    duration: options.intent === "record" ? undefined : Number.isFinite(end) ? end - (options.start || 0) : undefined,
    language: selected.language && selected.language !== "und" ? selected.language : options.audioLanguage,
    bytes: copyOriginal ? item.bytes : undefined
  };
}

// Read actual packets at both ends. A header can still advertise the full duration after a truncated transfer.
export async function verifyMedia(file, expected = {}, signal) {
  const input = new Input({source:new BlobSource(file), formats:ALL_FORMATS.filter(format => format !== HLS)});
  const abort = () => input.dispose();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, {once:true});
  const issues = [];
  const report = {status:"checked", bytes:file.size, issues};
  let recognized = false;
  if (expected.bytes > 0 && file.size !== expected.bytes) issues.push("File size differs from the source.");
  try {
    recognized = !!await input.getFormat();
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getAudioTracks();
    report.audio = audio.length;
    if (!video && !audio.length) issues.push("No video or audio track found.");
    if (expected.video && !video) issues.push("The video track is missing.");
    if (expected.audio && !audio.length) issues.push("The requested soundtrack is missing.");
    if (video) {
      report.width = await video.getDisplayWidth();
      report.height = await video.getDisplayHeight();
      if ((expected.height && expected.height !== report.height) || (expected.width && expected.width !== report.width)) {
        issues.push("Resolution differs from the selected rendition.");
      }
    }
    const languages = await Promise.all(audio.map(track => track.getLanguageCode()));
    const prefs = languagePreferences(expected.language);
    if (prefs.length && audio.length && !languages.some(tag => Number.isFinite(languageRank(tag, prefs)))) {
      issues.push(languages.some(tag => tag && tag !== "und") ? "The requested audio language is missing." : "The audio language is unlabeled.");
    }
    let duration = 0;
    for (const track of [video, ...audio].filter(Boolean)) {
      const sink = new EncodedPacketSink(track);
      const first = await sink.getFirstPacket(), last = await sink.getPacket(Infinity);
      if (!first?.data.byteLength || !last?.data.byteLength) {
        issues.push("A track has unreadable media samples.");
        continue;
      }
      const span = last.timestamp + last.duration - first.timestamp;
      if (track !== video && expected.audio && expected.duration > 0 && expected.duration - span > Math.max(2, Math.min(5, expected.duration * 0.03))) {
        issues.push("The requested soundtrack ends early.");
      }
      duration = Math.max(duration, span);
    }
    if (duration > 0) report.duration = duration;
    // Allow timestamp rounding, encoder padding and small keyframe-boundary differences.
    // Sites such as TikTok and YouTube publish whole seconds, so a whole-number length can be up to one second short.
    const rounding = Number.isInteger(expected.duration) ? 1 : 0.35;
    if (expected.duration > 0 && Math.abs(duration - expected.duration) > Math.min(3, Math.max(rounding, expected.duration * 0.02))) {
      issues.push("Duration differs from the expected " + Number(expected.duration.toFixed(2)) + " s.");
    }
    if (issues.length) report.status = "warning";
  } catch {
    signal?.throwIfAborted();
    report.status = recognized || issues.length ? "warning" : "unverified";
    issues.push(recognized ? "Media samples could not be read to the end of the file." : "ReelCatch couldn’t read the tracks in this file.");
  } finally {
    signal?.removeEventListener("abort", abort);
    input.dispose();
  }
  return report;
}
