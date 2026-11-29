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
    const {inspectHls, saveHls} = await import("./hls.js");
    return {inspect: inspectHls, save: saveHls};
  }
  if (kind === "dash") {
    const {inspectDash, saveDash} = await import("./dash.js");
    return {inspect: inspectDash, save: saveDash};
  }
  throw new Error("Unrecognized stream format.");
}

async function dispose(id) {
  const task = tasks.get(id);
  if (!task) return;
  if (task.blobUrl) URL.revokeObjectURL(task.blobUrl);
  tasks.delete(id);
  const dir = await storage;
  await dir.removeEntry(id + ".mp4").catch(() => {});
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
      activity = {phase: update.phase, completed: update.completed, total: update.total,
        bytes, rate: Math.round(rate), updated: Date.now()};
      schedule();
    },
    stop() { clearTimeout(timer); }
  };
}

async function save(message, task) {
  const {id, kind, url, choice} = message;
  const {signal} = task.controller;
  let writable;
  const report = progressReporter(id);
  try {
    const [{save}, dir] = await Promise.all([backend(kind), storage]);
    signal.throwIfAborted();
    const file = await dir.getFileHandle(id + ".mp4", {create: true});
    writable = await file.createWritable();
    await save(url, choice, writable, {signal, onProgress: report.onProgress, onActivity: report.onActivity});
    signal.throwIfAborted();
    // The muxer normally closes its target itself.
    try { await writable.close(); } catch (error) { if (!(error instanceof TypeError)) throw error; }
    const result = await file.getFile();
    if (!result.size) throw new Error("The stream contained no downloadable video or audio.");
    task.blobUrl = URL.createObjectURL(result);
    const response = await chrome.runtime.sendMessage({type: "STREAM_READY", id, url: task.blobUrl});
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
  if (message.action === "active") return [...tasks.keys()];
  if (message.action === "inspect") {
    const {inspect} = await backend(message.kind);
    return inspect(message.url, AbortSignal.timeout(30000));
  }
  if (message.action === "start") {
    if (!/^[a-f0-9-]{36}$/.test(message.id)) throw new Error("Invalid download identifier.");
    if (!tasks.has(message.id)) {
      const task = {controller: new AbortController()};
      tasks.set(message.id, task);
      void save(message, task);
    }
    return;
  }
  if (message.action === "cancel") {
    const task = tasks.get(message.id);
    if (task) {
      task.controller.abort();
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
