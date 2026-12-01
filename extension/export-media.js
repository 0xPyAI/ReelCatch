import {
  ALL_FORMATS, HLS, BlobSource, Conversion, Input, MkvOutputFormat, Mp3OutputFormat,
  Mp4OutputFormat, Output, StreamTarget, TextSubtitleSource, UrlSource, WebMOutputFormat, canEncodeAudio,
} from "./vendor/mediabunny.mjs";

// MP4 and Matroska track metadata use ISO 639-2/T. Intl canonicalizes these to the corresponding BCP 47 tags.
const isoCodes = (
  "aar abk ave afr aka amh ara arg asm ava aym aze bak bam bel ben bis bod bos bre bul cat ces cha che chu chv " +
  "cor cos cre cym dan deu div dzo ell eng epo est eus ewe fao fas fij fin fra fry ful gla gle glg glv grn guj " +
  "hat hau heb her hin hmo hrv hun hye ibo ido iii iku ile ina ind ipk isl ita jav jpn kal kan kas kat kau kaz " +
  "khm kik kin kir kom kon kor kua kur lao lat lav lim lin lit ltz lub lug mah mal mar mkd mlg mlt mon mri msa " +
  "mya nau nav nbl nde ndo nep nld nno nob nor nya oci oji ori orm oss pan pli pol por pus que roh ron run rus " +
  "sag san sin slk slv sme smo sna snd som sot spa sqi srd srp ssw sun swa swe tah tam tat tel tgk tgl tha tir " +
  "ton tsn tso tuk tur twi uig ukr urd uzb ven vie vol wln wol xho yid yor zha zho zul"
).split(" ");
const isoByTag = new Map(isoCodes.map(code => [new Intl.Locale(code).language, code]));
const outputFormats = { mp4: Mp4OutputFormat, mkv: MkvOutputFormat, webm: WebMOutputFormat, m4a: Mp4OutputFormat, mp3: Mp3OutputFormat };
const encoders = new Map();

function canonicalTag(value) {
  const token = String(value || "").trim().replaceAll("_", "-");
  if (!token) return "";
  try { return new Intl.Locale(token).baseName.toLowerCase(); }
  catch { return ""; }
}

export function languagePreferences(value) {
  return [...new Set(String(value || "").split(",").map(canonicalTag).filter(Boolean))];
}

export function languageRank(value, preferences) {
  const tag = canonicalTag(value);
  if (!tag) return Infinity;
  const language = tag.split("-")[0];
  for (const [index, target] of preferences.entries()) {
    if (tag === target) return index * 2;
    if (language === target.split("-")[0]) return index * 2 + 1;
  }
  return Infinity;
}

export function isoLanguage(value) {
  const lang = canonicalTag(value).split("-")[0];
  return isoByTag.get(lang) || (/^[a-z]{3}$/.test(lang) ? lang : "und");
}

export async function preferredAudioTrack(input, preferences) {
  let best = await input.getPrimaryAudioTrack();
  if (!best || !preferences.length) return best;
  let bestRank = languageRank(await best.getLanguageCode(), preferences);
  for (const track of await input.getAudioTracks()) {
    const rank = languageRank(await track.getLanguageCode(), preferences);
    if (rank < bestRank) {
      best = track;
      bestRank = rank;
    }
  }
  return best;
}

async function registerAudioFallback(codec) {
  if (!encoders.has(codec)) {
    const loading = (async () => {
      if (await canEncodeAudio(codec)) return;
      const workerUrl = new URL("./vendor/" + codec + "-encoder.worker.js", import.meta.url);
      globalThis[Symbol.for("@mediabunny/" + codec + "-encoder:workerUrl")] = workerUrl.href;
      if (codec === "mp3") (await import("./vendor/mp3-encoder.mjs")).registerMp3Encoder();
      else (await import("./vendor/aac-encoder.mjs")).registerAacEncoder();
    })().catch(error => { encoders.delete(codec); throw error; });
    encoders.set(codec, loading);
  }
  await encoders.get(codec);
}

function sourceFor(value, fetchMedia) {
  if (value instanceof Blob) return new BlobSource(value);
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Export needs an HTTP or HTTPS media file.");
  }
  const requestInit = {referrerPolicy: "no-referrer"};
  if (!fetchMedia) requestInit.credentials = "omit";
  return new UrlSource(url, {
    requestInit, fetchFn: fetchMedia,
    getRetryDelay: attempt => attempt <= 2 ? 0.25 * attempt : null,
  });
}

async function inspectFile(source, signal, fetchMedia, inspect) {
  signal?.throwIfAborted();
  const input = new Input({ formats: ALL_FORMATS.filter(item => item !== HLS), source: sourceFor(source, fetchMedia) });
  const abort = () => input.dispose();
  signal?.addEventListener("abort", abort, {once: true});
  try {
    const result = await inspect(input);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    input.dispose();
  }
}

export function inspectMediaTracks(source, signal, fetchMedia) {
  return inspectFile(source, signal, fetchMedia, async input => {
    const result = new Map();
    const names = new Intl.DisplayNames(undefined, {type: "language"});
    for (const track of await input.getAudioTracks()) {
      const language = canonicalTag(await track.getLanguageCode()) || "und";
      if (result.has(language)) continue;
      const name = await track.getName();
      const label = name && !/^(soundhandler|audiohandler)$/i.test(name) ? name : names.of(language);
      result.set(language, {language, label: label || language});
    }
    return [...result.values()];
  });
}

export function inspectFileQuality(source, signal, fetchMedia) {
  return inspectFile(source, signal, fetchMedia, async input => {
    // Some servers ignore byte ranges. Keep an automatic label lookup from reading a whole movie.
    let bytesRead = 0;
    input.source.on("read", ({start, end}) => {
      bytesRead += end - start;
      if (bytesRead > 2 * 1024 * 1024) input.dispose();
    });
    const video = await input.getPrimaryVideoTrack();
    if (video) {
      const height = await video.getDisplayHeight(), duration = await input.getDurationFromMetadata([video]).catch(() => null);
      const hasAudio = await input.getPrimaryAudioTrack().then(track => !!track, () => undefined);
      return [{id:"source",height,duration,hasAudio}];
    }
    const audio = await input.getPrimaryAudioTrack();
    return audio ? [{id:"source", audio:true, duration:await input.getDurationFromMetadata([audio]).catch(() => null)}] : [];
  });
}

const timestamp = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;

function cueTime(word) {
  const match = timestamp.exec(word);
  if (!match) throw new Error("Invalid WebVTT cue timestamp.");
  return (+match[1] || 0) * 3600 + (+match[2]) * 60 + (+match[3]) + (+match[4]) / 1000;
}

function formatTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const pad = n => String(n).padStart(2, "0");
  return pad(Math.floor(ms / 3600000)) + ":" + pad(Math.floor(ms / 60000) % 60) + ":" +
    pad(Math.floor(ms / 1000) % 60) + "." + String(ms % 1000).padStart(3, "0");
}

function subtitleText(value, start, end) {
  if (typeof value !== "string" || value.length > 8 * 1024 * 1024) throw new Error("Invalid or oversized WebVTT captions.");
  const blocks = value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim().split(/\n[ \t]*\n/);
  if (!/^WEBVTT(?:[ \t\n]|$)/.test(blocks[0])) throw new Error("The captions are not a WebVTT file.");
  const result = [blocks[0]];
  let count = 0;
  for (const block of blocks.slice(1)) {
    if (/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(block)) { result.push(block); continue; }
    const lines = block.split("\n");
    const index = lines[0]?.includes("-->") ? 0 : 1;
    const match = /^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$/.exec(lines[index] || "");
    if (!match) throw new Error("Invalid WebVTT cue.");
    const from = Math.max(cueTime(match[1]), start);
    const to = Math.min(cueTime(match[2]), end);
    if (to <= from) continue;
    lines[index] = formatTime(from - start) + " --> " + formatTime(to - start) + match[3];
    if (start) {
      for (let i = index + 1; i < lines.length; i++) {
        lines[i] = lines[i].replace(/<((?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3})>/g,
          (_, time) => "<" + formatTime(Math.max(0, cueTime(time) - start)) + ">");
      }
    }
    result.push(lines.join("\n"));
    count++;
  }
  if (!count) throw new Error("No subtitle cues fall inside the selected clip.");
  return result.join("\n\n") + "\n\n";
}

/** Converts a single direct media URL or a completed local media file into the requested container. */
export async function exportMedia(source, writable, {
  format = "mp4", audioLanguage = "", mp3Kbps, tags, subtitle, start, end, signal, onProgress = () => {}, fetchMedia,
} = {}) {
  if (!Object.hasOwn(outputFormats, format)) throw new Error("Unsupported export format.");
  for (const time of [start, end]) {
    if (time != null && (!Number.isFinite(time) || time < 0)) throw new Error("Clip times must be nonnegative seconds.");
  }
  if (end != null && end <= (start ?? 0)) throw new Error("Clip end must follow clip start.");
  signal?.throwIfAborted();
  const audioOnly = format === "mp3" || format === "m4a";
  const bitrate = format === "mp3" && [128,192,320].includes(mp3Kbps) ? mp3Kbps * 1000 : 0;
  if (audioOnly && subtitle) throw new Error("Captions can be embedded in video exports.");
  const text = subtitle ? subtitleText(subtitle.vtt, start || 0, end ?? Infinity) : "";
  const preferences = languagePreferences(audioLanguage);
  const input = new Input({ formats: ALL_FORMATS.filter(item => item !== HLS), source: sourceFor(source, fetchMedia) });
  const Format = outputFormats[format];
  const output = new Output({ format: new Format(), target: new StreamTarget(writable, { chunked: true }) });
  if (tags) output.setMetadataTags(tags);
  let conversion;
  const abort = () => {
    input.dispose();
    if (conversion) void conversion.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const selected = await preferredAudioTrack(input, preferences);
    if (audioOnly && !selected) throw new Error("The source contains no audio track.");
    const video = !audioOnly && await input.getPrimaryVideoTrack();
    if (!audioOnly && !video) throw new Error("The source contains no video track.");
    const targetAudio = format === "mp3" ? "mp3" : format === "m4a" ? "aac" : null;
    if (targetAudio && (bitrate || await selected.getCodec() !== targetAudio || start || end != null)) {
      await registerAudioFallback(targetAudio);
    }
    if (start && start >= await input.computeDuration()) throw new Error("The clip starts after the media ends.");
    conversion = await Conversion.init({
      input, output, composable: true, showWarnings: false,
      trim: start != null || end != null ? { start: start ?? 0, end: end ?? undefined } : undefined,
      // Encoder priming can put an audio packet slightly before zero. A common shift preserves A/V sync
      // for whole-file exports. Explicit caption timing and exact clip boundaries keep their original clock.
      copy: start != null || end != null ? { boundaryTolerance: 0 } : subtitle ? undefined : { shiftTolerance: 0.5 },
      video: { discard: audioOnly },
      audio: async track => {
        if ((audioOnly || preferences.length) && track !== selected) return { discard: true };
        if (!targetAudio) return {};
        const options = bitrate ? {codec:targetAudio, bitrate, forceTranscode:true} : {codec:targetAudio};
        if (targetAudio === "mp3" && (bitrate || await track.getCodec() !== "mp3") && await track.getNumberOfChannels() > 2) {
          options.numberOfChannels = 2;
        }
        return options;
      },
    });
    signal?.throwIfAborted();
    const missing = conversion.discardedTracks.find(track => track.reason !== "discarded_by_user");
    if (missing || !conversion.utilizedTracks.length) {
      const name = missing?.track.type || "media";
      const codec = missing && await missing.track.getCodec();
      throw new Error("This browser cannot export the " + name + " track" + (codec ? " (" + codec + ")" : "") + " to " + format.toUpperCase() + ".");
    }
    let captions;
    if (subtitle) {
      captions = new TextSubtitleSource("webvtt");
      output.addSubtitleTrack(captions, { name: String(subtitle.label || "Subtitles"), languageCode: isoLanguage(subtitle.language) });
    }
    let lastProgress = -1;
    conversion.onProgress = value => {
      const progress = Math.min(0.99, Math.max(0, value));
      if (progress > lastProgress) { lastProgress = progress; onProgress(progress); }
    };
    await output.start();
    const addCaptions = async () => { if (captions) { await captions.add(text); captions.close(); } };
    await Promise.all([conversion.execute(), addCaptions()]);
    signal?.throwIfAborted();
    await output.finalize();
    onProgress(1);
    return {video:!!video, audio:!!selected, width:video && await video.getDisplayWidth(), height:video && await video.getDisplayHeight(),
      language:selected && await selected.getLanguageCode().catch(() => ""), duration:await input.getDurationFromMetadata().catch(() => null)};
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (output.state !== "finalized") {
      if (conversion) await conversion.cancel().catch(() => {});
      await output.cancel().catch(() => {});
    }
    input.dispose();
  }
}
