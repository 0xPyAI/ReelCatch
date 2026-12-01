import { outputDetails, preferredCaption, preferredVideoChoice } from "./preferences.js";
import { itemRequest } from "./media-request.js";
import {groupedAutoChoice, inspectCardQualities} from "./catalog.js";
import {inspectQualitySource} from "./quality.js";

import {createCheckpoint} from "./checkpoint.js";
import {audioMetadata} from "./audio-tags.js";
import {captureFile} from "./capture-store.js";
import {expectedOutput, verifyMedia} from "./verification.js";

const tasks = new Map();
const folderName = "reelcatch-output";
const storage = (async () => {
  const root = await navigator.storage.getDirectory();
  // A fresh media processor owns this extension's temporary files.
  for await (const name of root.keys()) {
    if (name === folderName || /^dash-input-[0-9a-f-]{36}$/.test(name)) {
      await root.removeEntry(name, {recursive: true});
    }
  }
  return root.getDirectoryHandle(folderName, {create: true});
})();
storage.catch(() => {});

async function backend(kind) {
  if (kind === "hls") {
    const {inspectHls, inspectHlsTracks, saveHls} = await import("./hls.js");
    return {inspect: inspectHls, tracks: inspectHlsTracks, save: saveHls};
  }
  if (kind === "dash") {
    const {inspectDash, inspectDashTracks, saveDash} = await import("./dash.js");
    return {inspect: inspectDash, tracks: inspectDashTracks, save: saveDash};
  }
  throw new Error("Unrecognized stream format.");
}

async function dispose(id) {
  const task = tasks.get(id);
  if (!task) return;
  if (task.blobUrl) URL.revokeObjectURL(task.blobUrl);
  tasks.delete(id);
  if (!task.files.length) return;
  const dir = await storage;
  await Promise.all(task.files.map(name => dir.removeEntry(name).catch(() => {})));
}

function progressReporter(id, publish) {
  let fraction = 0, activity, rate = 0, lastBytes = 0, lastSample = performance.now();
  let sent = 0, lastPhase = "", timer;
  function send() {
    clearTimeout(timer);
    timer = undefined;
    sent = performance.now();
    lastPhase = activity?.phase;
    publish({type: "STREAM_PROGRESS", id, value: fraction, activity}).catch(() => {});
  }
  function schedule() {
    if (!sent || activity?.phase !== lastPhase || performance.now() - sent >= 1000) send();
    else if (!timer) timer = setTimeout(send, 1000 - (performance.now() - sent));
  }
  return {
    onProgress(value) {
      if (!Number.isFinite(value) || value <= fraction) return;
      fraction = Math.min(1, value);
      schedule();
    },
    onActivity(update) {
      const bytes = Math.max(0, Number(update.bytes) || 0);
      const now = performance.now(), elapsed = now - lastSample;
      if (elapsed >= 1000) {
        const sample = Math.max(0, bytes - lastBytes) * 1000 / elapsed;
        rate = rate ? rate * 0.5 + sample * 0.5 : sample;
        lastBytes = bytes;
        lastSample = now;
      }
      activity = {phase: update.phase, completed: update.completed, total: update.total, elapsedSeconds: update.elapsedSeconds,
        bytes, rate: Math.round(rate), updated: Date.now()};
      schedule();
    },
    stop() { clearTimeout(timer); }
  };
}

async function pickCaption(item, options, signal, fetchMedia) {
  if (!options.caption || options.caption === "none") return null;
  const {listCaptions, readCaption} = await import("./captions.js");
  const tracks = await listCaptions(item, signal, fetchMedia);
  const selected = options.caption === "preferred" ? preferredCaption(tracks, options.subtitleLanguage) : tracks.find(t => t.id === options.caption);
  if (!selected && options.caption !== "preferred") throw new Error("That subtitle track is no longer available.");
  return selected ? readCaption(selected, signal, fetchMedia) : null;
}

async function closeTarget(writable) {
  try { await writable.close(); } catch (error) { if (!(error instanceof TypeError)) throw error; }
}

function transferGate() {
  let waiting, wake;
  return {
    wait: () => waiting,
    pause() { if (!waiting) waiting = new Promise(resolve => { wake = resolve; }); },
    resume() { wake?.(); wake = undefined; waiting = undefined; }
  };
}

async function inspectDetails(item, sessionOrigin, tracksOnly, choice) {
  const signal = AbortSignal.timeout(18000);
  const fetchMedia = itemRequest(item, sessionOrigin);
  const stream = item.kind === "file" ? null : await backend(item.kind);
  const {listCaptions} = await import("./captions.js");
  const [qualities, audio, captions] = await Promise.allSettled([
    !tracksOnly ? inspectCardQualities(item,source => inspectQualitySource(source,sessionOrigin,signal),signal) : [],
    stream ? stream.tracks(item.url, signal, fetchMedia, choice) : directAudioTracks(item.url, signal, fetchMedia),
    listCaptions(item, signal, fetchMedia)
  ]);
  const value = result => result.status === "fulfilled" ? result.value : [];
  return {qualities: value(qualities), audio: value(audio),
    captions: value(captions).map(({id, language, label, default: isDefault}) => ({id, language, label, default: isDefault})),
    qualityError: qualities.status === "rejected" ? qualities.reason.message : "",
    captionError: captions.status === "rejected" ? captions.reason.message : ""};
}

async function directAudioTracks(url, signal, fetchMedia) {
  const {inspectMediaTracks} = await import("./export-media.js");
  return inspectMediaTracks(url, signal, fetchMedia);
}

async function copyOriginal(url, file, request, task, report) {
  const {signal} = task.controller;
  const response = await request(url, {signal});
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("The file request returned HTTP " + response.status + ".");
  }
  if (/^(?:text\/html|application\/(?:json|xhtml\+xml))/i.test(response.headers.get("content-type") || "")) {
    await response.body.cancel();
    throw new Error("The server returned a page instead of media.");
  }
  if (response.status === 206 && !/^bytes 0-(\d+)\/(\d+)$/i.test(response.headers.get("content-range") || "")) {
    await response.body.cancel();
    throw new Error("The server supplied a partial file.");
  }
  const span = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get("content-range") || "");
  if (span && Number(span[1]) + 1 !== Number(span[2])) {
    await response.body.cancel();
    throw new Error("The server supplied a partial file.");
  }
  let bytes = 0;
  const total = !response.headers.has("content-encoding") && Number(response.headers.get("content-length"));
  const reader = response.body.getReader();
  let sink;
  task.phase = "copying";
  try {
    sink = await file.createWritable();
    for (;;) {
      await task.gate.wait();
      signal.throwIfAborted();
      const {done,value} = await reader.read();
      if (done) break;
      await sink.write(value);
      bytes += value.byteLength;
      report.onActivity({phase:"copying", bytes});
      if (total > 0) report.onProgress(bytes / total);
    }
    await sink.close();
  } catch (error) {
    await sink?.abort().catch(() => {});
    throw error;
  } finally { await reader.cancel().catch(() => {}); }
}

// MediaRecorder can leave WebM without a seek index or append a tail after the player ended.
async function finalizePlayback(item, output, signal, onProgress) {
  const raw = await (await captureFile(item.captureId)).getFile();
  const {duration} = await verifyMedia(raw, {}, signal);
  const end = duration > item.duration + 0.1 ? item.duration : undefined;
  const {exportMedia} = await import("./export-media.js");
  async function write(end) {
    const sink = await output.createWritable();
    try {
      await exportMedia(raw, sink, {format:"webm", end, signal, onProgress});
      await closeTarget(sink);
    } catch (error) {
      await sink.abort().catch(() => {});
      throw error;
    }
  }
  try {
    if (end) {
      try { await write(end); return; }
      catch (error) {
        signal.throwIfAborted();
        if (error.name === "QuotaExceededError") return raw;
      }
    }
    await write();
  } catch {
    signal.throwIfAborted();
    // Some native Firefox recordings are playable but cannot be remuxed. The saved original still gets a track check.
    return raw;
  }
}

async function save(message, task, publish) {
  const {id, kind, url, choice, item, options} = message;
  const {signal} = task.controller;
  let writable, originalPlayback;
  let selected = {}, expired = false, nativeFallback = !!message.copyOriginal && !item.pornhubPage && !item.siteTransfer && !item.epornerId;
  const report = progressReporter(id, publish);
  try {
    const dir = kind === "capture" && !item.playback ? null : await storage;
    const ext = kind === "capture" ? item.ext : outputDetails(item, options).ext;
    const outputName = id + "." + ext;
    if (dir) task.files.push(outputName);
    const file = dir ? await dir.getFileHandle(outputName, {create:true}) : await captureFile(item.captureId);
    const request = itemRequest(item, options.sessionOrigin);
    const fetchMedia = async (input, init) => {
      const response = await request(input, message.renewed ? {...init, cache:"no-store"} : init);
      if ([401,403,404,410].includes(response.status)) expired = true;
      return response;
    };
    const caption = kind === "capture" || message.copyOriginal ? null : await pickCaption(item, options, signal, fetchMedia);
    signal.throwIfAborted();
    if (message.copyOriginal) {
      await copyOriginal(url, file, fetchMedia, task, report);
      nativeFallback = false;
    } else if (kind === "capture") {
      selected = {video:true, audio:item.hasAudio, width:item.width, height:item.height, duration:item.duration};
      if (item.playback) {
        report.onActivity({phase:"assembling"});
        originalPlayback = await finalizePlayback(item, file, signal, report.onProgress);
      }
    } else if (options.intent === "subtitle") {
      if (!caption) throw new Error("No subtitle track was found.");
      const {toSrt} = await import("./captions.js");
      writable = await file.createWritable();
      await writable.write(ext === "srt" ? toSrt(caption.vtt) : caption.vtt);
      await writable.close();
    } else {
      const convert = kind === "file" || ext !== "mp4" || !!caption || !!(options.start || options.end);
      let source = url, intermediate;
      if (kind !== "file") {
        const {save: saveStream} = await backend(kind);
        if (convert) {
          const name = id + ".source.mp4";
          task.files.push(name);
          intermediate = await dir.getFileHandle(name, {create: true});
        }
        writable = await (intermediate || file).createWritable();
        selected = await saveStream(url, choice, writable, {signal, fetchMedia, checkpoint:task.checkpoint, onChoice:(id, variant) => {
          const locked = message.lockedQuality || item.youtubeExact;
          if (locked && ((locked.height && locked.height !== variant.height) || (locked.width && locked.width !== variant.width))) {
            throw new Error("The refreshed playlist changed the selected resolution.");
          }
          task.choice = {id, width:variant.width, height:variant.height};
        }, finishSignal: task.finish.signal,
          recordLive: options.intent === "record", maxDuration: options.maxDuration,
          qualityHeight: options.qualityHeight, audioLanguage: options.audioLanguage,
          waitIfPaused: task.gate.wait,
          onProgress: v => report.onProgress(convert ? v * 0.65 : v), onActivity: update => {
            task.phase = update.phase;
            if (update.warning) task.warning = update.warning;
            report.onActivity(update);
          }});
        await closeTarget(writable);
        if (intermediate) source = await intermediate.getFile();
      }
      if (convert) {
        signal.throwIfAborted();
        const {exportMedia} = await import("./export-media.js");
        report.onActivity({phase: "converting"});
        writable = await file.createWritable();
        const metadata = options.audioTags ? await audioMetadata(item, options.name, fetchMedia, signal) : {};
        if (metadata.warning) task.warning = [task.warning, metadata.warning].filter(Boolean).join(" ");
        const exported = await exportMedia(source, writable, {format: ext, fetchMedia, audioLanguage: options.audioLanguage, subtitle: caption,
          tags:metadata.tags, mp3Kbps:options.mp3Kbps,
          start: options.start || undefined, end: options.end || undefined, signal,
          onProgress: v => report.onProgress(intermediate ? 0.65 + v * 0.35 : v)});
        selected = {...exported, ...selected};
        await closeTarget(writable);
        if (intermediate) await dir.removeEntry(id + ".source.mp4").catch(() => {});
      }
    }
    signal.throwIfAborted();
    const result = originalPlayback || await file.getFile();
    if (!result.size) throw new Error("The stream contained no downloadable video or audio.");
    let verification;
    if (options.intent !== "subtitle") {
      task.phase = "verifying";
      report.onActivity({phase:"verifying"});
      const expected = expectedOutput(item, options, selected, message.copyOriginal);
      verification = {...await verifyMedia(result, expected, signal), expected};
    }
    signal.throwIfAborted();
    const output = kind === "capture" ? result.slice(0, result.size, "video/" + ext) : result;
    task.blobUrl = URL.createObjectURL(output);
    report.stop();
    await publish({type:"STREAM_READY", id, url:task.blobUrl, warning:task.warning, resolvedChoice:task.choice?.id, verification});
  } catch (error) {
    report.stop();
    if (writable) await writable.abort().catch(() => {});
    await dispose(id).catch(() => {});
    if (!signal.aborted) {
      const description = error.name === "QuotaExceededError" ? "There is insufficient free disk space for this video." : error.message;
      await publish({type:"STREAM_ERROR", id, expired, nativeFallback, choice:task.choice, error:description || "Could not read this stream."}).catch(() => {});
    }
  } finally {
    report.stop();
  }
}

export async function handleMedia(message, publish) {
  if (message.action === "group-choice" || message.action === "inspect") {
    const signal = AbortSignal.timeout(18000), item = message.item || {kind:message.kind,url:message.url};
    const rows = await inspectCardQualities(item,source => inspectQualitySource(source,message.sessionOrigin,signal),signal);
    return message.action === "group-choice" ? groupedAutoChoice(item,rows,message.options) : rows;
  }
  if (message.action === "resolution") {
    const {item, options} = message, signal = AbortSignal.timeout(12000), request = itemRequest(item, options.sessionOrigin);
    if (item.kind === "dash") return (await import("./dash.js")).resolveDashQuality(item.url, options, signal, request);
    const variants = await (await import("./hls.js")).inspectHls(item.url, signal, request);
    const streams = variants.filter(v => !v.id.startsWith("audio-hls/")), videos = streams.filter(v => !v.audio);
    return preferredVideoChoice(videos.length ? videos : streams, options.qualityHeight).id;
  }
  if (message.action === "check") {
    const {checkLink} = await import("./link-check.js");
    return checkLink(message.item, message.options, AbortSignal.timeout(18000), itemRequest(message.item, message.options.sessionOrigin));
  }
  if (message.action === "active") return [...tasks.keys()];
  if (message.action === "details") return inspectDetails(message.item, message.sessionOrigin, message.tracksOnly,message.choice);
  if (message.action === "start") {
    if (!/^[a-f0-9-]{36}$/.test(message.id)) throw new Error("Invalid download identifier.");
    if (!tasks.has(message.id)) {
      const task = {controller: new AbortController(), finish: new AbortController(), files: [], gate: transferGate()};
      if (message.checkpoint && message.options.intent === "download" && ["hls","dash"].includes(message.kind)) task.checkpoint = createCheckpoint(message.id);
      tasks.set(message.id, task);
      void save(message, task, publish);
    }
    return;
  }
  if (message.action === "finish") { tasks.get(message.id)?.finish.abort(); return; }
  if (message.action === "pause" || message.action === "resume") {
    const task = tasks.get(message.id);
    if (!task) throw new Error("The transfer is no longer active.");
    if (message.action === "pause") {
      if (!["fetching","copying"].includes(task.phase)) throw new Error("The transfer is already finishing.");
      task.gate.pause();
    } else task.gate.resume();
    return;
  }
  if (message.action === "stop-checkpoint") return tasks.get(message.id)?.checkpoint?.stop();
  if (message.action === "cancel") {
    const task = tasks.get(message.id);
    if (task) {
      task.controller.abort();
      task.gate.resume();
      if (task.blobUrl) await dispose(message.id);
    }
    return;
  }
  if (message.action === "release") return dispose(message.id);
  throw new Error("Unknown stream operation.");
}
