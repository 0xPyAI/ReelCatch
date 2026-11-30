import { outputDetails, preferredCaption, preferredVideoChoice } from "./preferences.js";
import { mediaRequest } from "./media-request.js";

import {createCheckpoint} from "./checkpoint.js";
import {audioMetadata} from "./audio-tags.js";

const tasks = new Map();
const folderName = "reelcatch-output";
const storage = (async () => {
  const root = await navigator.storage.getDirectory();
  // A fresh offscreen document owns this extension's temporary files.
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
  const dir = await storage;
  await Promise.all(task.files.map(name => dir.removeEntry(name).catch(() => {})));
}

function progressReporter(id) {
  let fraction = 0, activity, rate = 0, lastBytes = 0, lastSample = performance.now();
  let sent = 0, lastPhase = "", timer;
  function send() {
    clearTimeout(timer);
    timer = undefined;
    sent = performance.now();
    lastPhase = activity?.phase;
    chrome.runtime.sendMessage({type: "STREAM_PROGRESS", id, value: fraction, activity}).catch(() => {});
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

async function inspectDetails(item, sessionOrigin, tracksOnly) {
  const signal = AbortSignal.timeout(18000);
  const fetchMedia = mediaRequest(sessionOrigin);
  const stream = item.kind === "file" ? null : await backend(item.kind);
  const {listCaptions} = await import("./captions.js");
  const [qualities, audio, captions] = await Promise.allSettled([
    stream && !tracksOnly ? stream.inspect(item.url, signal, fetchMedia) : [],
    stream ? stream.tracks(item.url, signal, fetchMedia) : directAudioTracks(item.url, signal, fetchMedia),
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

async function save(message, task) {
  const {id, kind, url, choice, item, options} = message;
  const {signal} = task.controller;
  let writable;
  const report = progressReporter(id);
  try {
    const dir = await storage;
    const ext = outputDetails(item, options).ext;
    const outputName = id + "." + ext;
    task.files.push(outputName);
    const file = await dir.getFileHandle(outputName, {create: true});
    const fetchMedia = mediaRequest(options.sessionOrigin);
    const caption = await pickCaption(item, options, signal, fetchMedia);
    signal.throwIfAborted();
    if (options.intent === "subtitle") {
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
        await saveStream(url, choice, writable, {signal, fetchMedia, checkpoint:task.checkpoint, onChoice:id => { task.resolvedChoice = id; }, finishSignal: task.finish.signal,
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
        await exportMedia(source, writable, {format: ext, fetchMedia, audioLanguage: options.audioLanguage, subtitle: caption,
          tags:metadata.tags, mp3Kbps:options.mp3Kbps,
          start: options.start || undefined, end: options.end || undefined, signal,
          onProgress: v => report.onProgress(intermediate ? 0.65 + v * 0.35 : v)});
        await closeTarget(writable);
        if (intermediate) await dir.removeEntry(id + ".source.mp4").catch(() => {});
      }
    }
    signal.throwIfAborted();
    const result = await file.getFile();
    if (!result.size) throw new Error("The stream contained no downloadable video or audio.");
    task.blobUrl = URL.createObjectURL(result);
    const response = await chrome.runtime.sendMessage({type: "STREAM_READY", id, url: task.blobUrl, warning: task.warning, resolvedChoice:task.resolvedChoice});
    if (!response?.ok) throw new Error(response?.error || "The browser could not accept the finished video.");
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    await dispose(id).catch(() => {});
    if (!signal.aborted) {
      const description = error.name === "QuotaExceededError" ? "There is insufficient free disk space for this video." : error.message;
      await chrome.runtime.sendMessage({type: "STREAM_ERROR", id, error: description || "Could not read this stream."}).catch(() => {});
    }
  } finally {
    report.stop();
  }
}

async function handle(message) {
  if (message.action === "resolution") {
    const {item, options} = message, signal = AbortSignal.timeout(12000), request = mediaRequest(options.sessionOrigin);
    if (item.kind === "dash") return (await import("./dash.js")).resolveDashQuality(item.url, options, signal, request);
    const variants = await (await import("./hls.js")).inspectHls(item.url, signal, request);
    return preferredVideoChoice(variants.filter(v => !v.id.startsWith("audio-hls/")), options.qualityHeight).id;
  }
  if (message.action === "check") {
    const {checkLink} = await import("./link-check.js");
    return checkLink(message.item, message.options, AbortSignal.timeout(18000), mediaRequest(message.options.sessionOrigin));
  }
  if (message.action === "active") return [...tasks.keys()];
  if (message.action === "details") return inspectDetails(message.item, message.sessionOrigin, message.tracksOnly);
  if (message.action === "inspect") {
    const {inspect} = await backend(message.kind);
    return inspect(message.url, AbortSignal.timeout(30000));
  }
  if (message.action === "start") {
    if (!/^[a-f0-9-]{36}$/.test(message.id)) throw new Error("Invalid download identifier.");
    if (!tasks.has(message.id)) {
      const task = {controller: new AbortController(), finish: new AbortController(), files: [], gate: transferGate()};
      if (message.checkpoint && message.options.intent === "download" && ["hls","dash"].includes(message.kind)) task.checkpoint = createCheckpoint(message.id);
      tasks.set(message.id, task);
      void save(message, task);
    }
    return;
  }
  if (message.action === "finish") { tasks.get(message.id)?.finish.abort(); return; }
  if (message.action === "pause" || message.action === "resume") {
    const task = tasks.get(message.id);
    if (!task) throw new Error("The transfer is no longer active.");
    if (message.action === "pause") {
      if (task.phase !== "fetching") throw new Error("The transfer is already finishing.");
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

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "engine" || sender.id !== chrome.runtime.id || sender.tab) return false;
  handle(message).then(data => respond({ok: true, data})).catch(err => respond({ok: false, error: err.message}));
  return true;
});
