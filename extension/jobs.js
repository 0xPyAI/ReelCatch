import {outputKey} from "./output-key.js";
import {discardParts, pruneParts} from "./checkpoint.js";
import { readSettings } from "./preferences.js";

const busy = job => ["preparing", "saving"].includes(job.status);
const pending = job => busy(job) || ["queued", "paused"].includes(job.status);
const processed = job => job.process ?? job.kind !== "file";
const key = id => "recipe:" + id;
const resumeKey = id => "resume:" + id;
const unchanged = Symbol("unchanged");

export function createJobs(engine, release, privateContext = false) {
  let tail = Promise.resolve();
  const sessionJobsKey = privateContext ? "privateJobs" : "ephemeralJobs";

  async function read() {
    const [disk, session] = await Promise.all([
      privateContext ? {} : chrome.storage.local.get("jobs"), chrome.storage.session.get(sessionJobsKey)
    ]);
    return [...new Map([...(disk.jobs || []), ...(session[sessionJobsKey] || [])].map(j => [j.id, j])).values()]
      .sort((a,b) => (b.order || b.createdAt || 0) - (a.order || a.createdAt || 0));
  }

  function edit(fn) {
    const operation = tail.then(async () => {
      const jobs = await read(), oldIds = jobs.map(j => j.id);
      const recovery = new Set(jobs.filter(j => j.restart).map(j => j.id)), durable = {};
      const value = await fn(jobs, durable);
      if (value === unchanged) return;
      const {historyLimit} = await readSettings();
      const recent = historyLimit ? new Set(jobs.filter(j => !pending(j)).slice(0, historyLimit)) : null;
      const retained = recent ? jobs.filter(j => pending(j) || recent.has(j)) : jobs;
      const local = retained.filter(j => !j.sessionOnly), ephemeral = retained.filter(j => j.sessionOnly);
      if (ephemeral.length || (await chrome.storage.session.get(sessionJobsKey))[sessionJobsKey]?.length) {
        await chrome.storage.session.set({[sessionJobsKey]: ephemeral});
      }
      if (!privateContext) {
        for (const j of retained) {
          if (!pending(j) || j.sessionOnly) delete j.restart;
          if (j.restart) recovery.delete(j.id);
        }
        await chrome.storage.local.set({...durable, jobs:local});
        if (recovery.size) {
          await chrome.storage.local.remove([...recovery].map(resumeKey));
          const hasEngine = (await chrome.runtime.getContexts({contextTypes:["OFFSCREEN_DOCUMENT"]})).length;
          await Promise.all([...recovery].map(async id => {
            if (hasEngine) await engine({action:"stop-checkpoint", id}).catch(() => {});
            await discardParts(id).catch(() => {});
          }));
        }
      }
      const keep = new Set(retained.map(j => j.id));
      const removed = oldIds.filter(id => !keep.has(id)).map(key);
      if (removed.length) await chrome.storage.session.remove(removed);
      return value;
    });
    tail = operation.catch(() => {});
    return operation;
  }

  const recipeFor = async id => (await chrome.storage.session.get(key(id)))[key(id)];
  async function add(recipes, batch) {
    const ids = await edit(async (jobs, durable) => {
      const prefs = await readSettings();
      let skipped = 0, active = 0;
      const inputs = {}, result = [];
      let order = jobs.reduce((max, j) => Math.max(max, j.order || j.createdAt || 0), Date.now());
      const activeSources = new Map(jobs.filter(pending).map(job => [job.sourceKey, job.id]));
      const saved = new Map();
      if (batch?.skipSaved) for (const job of jobs.filter(j => j.status === "complete" && !j.fileRemoved)) {
        for (const key of new Set([job.savedKey || job.sourceKey, job.renditionKey].filter(Boolean))) {
          if (!saved.has(key)) saved.set(key, []);
          saved.get(key).push(job);
        }
      }
      const queued = new Set(jobs.filter(pending).flatMap(j => [j.savedKey || j.sourceKey, j.renditionKey]).filter(Boolean));
      for (const recipe of recipes) {
        const output = recipe.savedKey || recipe.sourceKey;
        const candidates = new Set([recipe.renditionKey,output,recipe.legacyKey].flatMap(key => saved.get(key) || []));
        let exists = false;
        for (const previous of candidates) {
          if (recipe.renditionKey && previous.renditionKey && recipe.renditionKey !== previous.renditionKey) continue;
          if (previous.downloadId == null) continue;
          const [file] = await chrome.downloads.search({id:previous.downloadId});
          if (file?.exists !== false && file?.state === "complete") { exists = true; break; }
        }
        if (exists) { skipped++; continue; }
        if (batch && (queued.has(output) || queued.has(recipe.renditionKey))) { active++; continue; }
        const duplicate = activeSources.get(recipe.sourceKey);
        if (duplicate) { result.push(duplicate); continue; }
        const id = crypto.randomUUID();
        const {filename, process, sourceKey, site, sessionOnly, options, item} = recipe;
        const restart = !privateContext && !sessionOnly && !recipe.private && prefs.history && prefs.restartStreams &&
          options.intent === "download" && ["hls","dash"].includes(item.kind);
        if (restart) durable[resumeKey(id)] = recipe;
        queued.add(output);
        if (recipe.renditionKey) queued.add(recipe.renditionKey);
        jobs.push({id, sourceKey, savedKey:output, outputGroup:recipe.outputGroup, renditionKey:recipe.renditionKey, ...(restart ? {restart:true} : {}), filename, process, site, sessionOnly: privateContext || sessionOnly, private: privateContext, withPage: !!recipe.pageUrl, kind: item.kind, intent: options.intent,
          status: "queued", createdAt: Date.now(), order: ++order, progress: 0});
        activeSources.set(sourceKey, id);
        inputs[key(id)] = recipe;
        result.push(id);
      }
      jobs.sort((a, b) => (b.order || b.createdAt || 0) - (a.order || a.createdAt || 0));
      if (Object.keys(inputs).length) await chrome.storage.session.set(inputs);
      return batch ? {ids:result, skipped, active} : result;
    });
    void pump();
    return ids;
  }

  function nativeState(job, entry) {
    if (entry?.state === "in_progress") { job.status = entry.paused ? "paused" : "saving"; return; }
    if (entry?.state === "complete") { job.status = "complete"; job.progress = 1; }
    else if (entry?.error === "USER_CANCELED" || job.status === "canceled") job.status = "canceled";
    else { job.status = "failed"; job.error = "Browser download interrupted" + (entry?.error ? " (" + entry.error + ")." : "."); }
  }

  async function notify(id) {
    const job = (await read()).find(j => j.id === id);
    if (!job || job.private || !["complete","failed"].includes(job.status) || !(await readSettings()).notifications) return;
    if (await chrome.permissions.contains({permissions:["notifications"]})) {
      await chrome.notifications.create(id,{type:"basic",iconUrl:chrome.runtime.getURL("icons/128.png"),
        title:job.status === "complete" ? "ReelCatch download saved" : "ReelCatch download failed",message:job.filename});
    }
  }

  async function fail(id, error) {
    await edit(jobs => {
      const j = jobs.find(j => j.id === id);
      if (!j || !pending(j)) return unchanged;
      j.status = "failed"; j.error = error?.message || String(error);
    });
    void notify(id).catch(() => {});
    void pump();
  }

  async function deliver(id, url, recipe, warning, resolvedChoice) {
    let downloadId;
    try {
      downloadId = await chrome.downloads.download({url, filename: recipe.filename, conflictAction: "uniquify", saveAs: recipe.options.saveAs});
      const disposition = await edit(async jobs => {
        const j = jobs.find(j => j.id === id);
        if (!j || j.status === "canceled") return "cancel";
        j.downloadId = downloadId; j.progress = 0; delete j.activity; delete j.streamPaused;
        if (recipe.outputGroup && resolvedChoice) j.renditionKey = await outputKey([recipe.outputGroup, resolvedChoice]);
        if (warning) j.warning = String(warning).slice(0, 320);
        const [entry] = await chrome.downloads.search({id: downloadId});
        if (entry) nativeState(j, entry);
        else j.status = "saving";
        return j.status;
      });
      if (disposition === "cancel") await chrome.downloads.cancel(downloadId).catch(() => {});
      if (!["saving", "paused"].includes(disposition)) {
        if (recipe.process) await release(id);
        if (disposition === "complete") void notify(id).catch(() => {});
        void pump();
      }
    } catch (error) {
      if (recipe.process) await release(id);
      await fail(id, error);
    }
  }

  async function launch(job) {
    try {
      if (job.downloadId != null) {
        await chrome.downloads.resume(job.downloadId);
        await nativeChanged({id: job.downloadId, paused: {current: false}});
        return;
      }
      const recipe = await recipeFor(job.id);
      if (!recipe) throw new Error("This source expired when the browser closed. Add it again from the video page.");
      if (job.streamPaused) {
        await engine({action: "resume", id: job.id});
        await edit(jobs => {
          const current = jobs.find(j => j.id === job.id);
          if (current?.status !== "preparing") return unchanged;
          delete current.streamPaused;
        });
      } else if (recipe.process) {
        await engine({action: "start", id: job.id, kind: recipe.item.kind, url: recipe.item.url,
          item: recipe.item, options: recipe.options, choice: recipe.options.choice, checkpoint:!!job.restart});
        // Cancellation may have happened while the offscreen document was starting.
        const current = (await read()).find(j => j.id === job.id);
        if (!current || current.status === "canceled") await engine({action: "cancel", id: job.id});
        if (job.restart && !current?.restart) {
          await engine({action:"stop-checkpoint", id:job.id}).catch(() => {});
          await discardParts(job.id).catch(() => {});
        }
      } else {
        await deliver(job.id, recipe.item.url, recipe);
      }
    } catch (error) { await fail(job.id, error); }
  }

  async function pump() {
    try {
      const ready = await edit(async jobs => {
        if (!jobs.some(j => j.status === "queued")) return unchanged;
        const {maxConcurrent} = await readSettings();
        const free = maxConcurrent - jobs.filter(busy).length;
        if (free <= 0) return unchanged;
        const selected = jobs.filter(j => j.status === "queued").reverse().slice(0, free);
        for (const job of selected) { job.status = job.downloadId == null ? "preparing" : "saving"; job.startedAt ||= Date.now(); }
        return selected;
      });
      for (const job of ready || []) void launch(job);
    } catch (error) { console.error(error); }
  }

  async function nativeChanged(delta) {
    if (!delta.state && !delta.paused && !delta.error && !delta.exists) return;
    const ended = await edit(async jobs => {
      const job = jobs.find(j => j.downloadId === delta.id);
      if (!job) return unchanged;
      if (delta.exists) job.fileRemoved = !delta.exists.current;
      if (!delta.state && !delta.paused && !delta.error) return;
      const [entry] = await chrome.downloads.search({id: delta.id});
      if (job.status === "canceled" && entry?.state === "in_progress") return unchanged;
      const before = job.status;
      nativeState(job, entry);
      if (!pending(job) && before !== job.status) return {id:job.id, release:processed(job)};
    });
    if (ended) { if (ended.release) await release(ended.id); void notify(ended.id).catch(() => {}); }
    void pump();
  }

  async function fromEngine(message) {
    if (message.type === "STREAM_READY") {
      const job = (await read()).find(j => j.id === message.id && (j.status === "preparing" || (j.streamPaused && pending(j))));
      if (!job) return release(message.id);
      const recipe = await recipeFor(job.id);
      if (!recipe || !message.url?.startsWith("blob:" + chrome.runtime.getURL(""))) {
        await release(job.id); return fail(job.id, new Error("Could not read the prepared media file."));
      }
      return deliver(job.id, message.url, recipe, message.warning, message.resolvedChoice);
    }
    if (message.type === "STREAM_ERROR") return fail(message.id, new Error(message.error));
    await edit(jobs => {
      const j = jobs.find(j => j.id === message.id);
      if (j?.status !== "preparing") return unchanged;
      const fraction = Math.min(1, Math.max(0, Number(message.value) || 0));
      if (j.progress === fraction && !message.activity) return unchanged;
      j.progress = fraction;
      if (message.activity) j.activity = message.activity;
    });
  }

  async function control(action, id) {
    const job = (await read()).find(j => j.id === id);
    if (!job) throw new Error("This download has left the list.");
    if (action === "SHOW") { if (job.status === "complete" && job.downloadId != null) chrome.downloads.show(job.downloadId); return; }
    if (action === "SOURCE_PAGE") {
      const recipe = await recipeFor(id);
      if (!recipe?.pageUrl) throw new Error("The original page is unavailable for this download.");
      const tab = await chrome.tabs.get(recipe.sourceTabId).catch(() => null);
      if (tab?.url === recipe.pageUrl) {
        await chrome.tabs.update(tab.id,{active:true}); await chrome.windows.update(tab.windowId,{focused:true});
      } else {
        const windows = await chrome.windows.getAll({windowTypes:["normal"]});
        const target = windows.find(w => !!w.incognito === !!job.private);
        if (!target) throw new Error("Open a matching browser window to revisit this source.");
        await chrome.tabs.create({url:recipe.pageUrl, windowId:target.id});
      }
      return;
    }
    if (action === "DELETE_FILE") {
      if (job.status !== "complete" || job.downloadId == null) throw new Error("Only a finished file can be deleted.");
      await chrome.downloads.removeFile(job.downloadId);
      return edit(jobs => { const match = jobs.find(j => j.id === id); if (match) match.fileRemoved = true; });
    }
    if (action === "RETRY") {
      if (pending(job)) throw new Error("This download is already active.");
      const recipe = await recipeFor(id);
      if (!recipe) throw new Error("Reopen the source page to retry this download.");
      return add([recipe]);
    }
    if (action === "FINISH") {
      if (job.intent !== "record" || job.status !== "preparing") throw new Error("The recording is no longer running.");
      return engine({action: "finish", id});
    }
    if (action === "PAUSE") {
      if (job.status === "preparing" && job.activity?.phase === "fetching" && job.intent !== "record") {
        await engine({action: "pause", id});
        await edit(jobs => {
          const current = jobs.find(j => j.id === id);
          if (current?.status !== "preparing") return unchanged;
          current.streamPaused = true; current.status = "paused";
        });
        return pump();
      }
      if (job.status !== "saving" || job.downloadId == null) throw new Error("This transfer cannot be paused.");
      await chrome.downloads.pause(job.downloadId);
      return nativeChanged({id: job.downloadId, paused: {current: true}});
    }
    if (action === "RESUME") {
      await edit(jobs => {
        const current = jobs.find(j => j.id === id);
        if (current?.status !== "paused") return unchanged;
        current.status = "queued";
      });
      return pump();
    }
    if (action === "CANCEL") {
      const canceled = await edit(jobs => {
        const current = jobs.find(j => j.id === id);
        if (!current || !pending(current)) return unchanged;
        const snap = {...current};
        current.status = "canceled";
        return snap;
      });
      if (canceled?.downloadId != null) {
        await chrome.downloads.cancel(canceled.downloadId).catch(() => {});
        await nativeChanged({id: canceled.downloadId, state: {}});
      } else if (canceled && (canceled.status === "preparing" || canceled.streamPaused) && processed(canceled)) await engine({action: "cancel", id});
      void pump();
    }
  }

  async function list() {
    const jobs = await read();
    const stored = chrome.storage.session.getKeys ? await chrome.storage.session.getKeys()
      : Object.keys(await chrome.storage.session.get(jobs.map(j => key(j.id))));
    const sources = new Set(stored);
    await Promise.all(jobs.map(async j => {
      j.canRetry = !pending(j) && sources.has(key(j.id));
      j.hasSource = j.withPage && sources.has(key(j.id));
      if (j.status !== "saving" || j.downloadId == null) return;
      const [entry] = await chrome.downloads.search({id: j.downloadId});
      if (entry?.totalBytes > 0) j.progress = entry.bytesReceived / entry.totalBytes;
    }));
    return jobs;
  }

  async function recover() {
    const ended = await edit(async jobs => {
      if (!privateContext) {
        const prefs = await readSettings();
        if (!prefs.restartStreams || !prefs.history) for (const job of jobs) {
          delete job.restart;
          if (!prefs.history) job.sessionOnly = true;
        }
        const activeIds = new Set(jobs.filter(j => j.restart && pending(j)).map(j => j.id));
        const keys = chrome.storage.local.getKeys ? await chrome.storage.local.getKeys() : Object.keys(await chrome.storage.local.get(null));
        const stale = keys.filter(k => k.startsWith("resume:") && !activeIds.has(k.slice(7)));
        if (stale.length) await chrome.storage.local.remove(stale);
        await pruneParts(activeIds).catch(() => {});
      }
      if (!jobs.some(pending)) return unchanged;
      const contexts = await chrome.runtime.getContexts({contextTypes: ["OFFSCREEN_DOCUMENT"]});
      const running = contexts.length ? await engine({action: "active"}) : [];
      const releaseIds = [];
      for (const job of jobs.filter(pending)) {
        let recipe = await recipeFor(job.id);
        if (!recipe && job.restart && !privateContext) {
          recipe = (await chrome.storage.local.get(resumeKey(job.id)))[resumeKey(job.id)];
          if (recipe) await chrome.storage.session.set({[key(job.id)]:recipe});
        }
        if (job.downloadId != null) {
          const [entry] = await chrome.downloads.search({id: job.downloadId});
          if (job.status === "queued" && entry?.state === "in_progress" && entry.paused) continue;
          nativeState(job, entry);
          if (job.status === "failed" && job.restart && recipe) {
            delete job.downloadId; delete job.error; job.status = "queued";
          } else if (!pending(job) && processed(job)) releaseIds.push(job.id);
        } else if (job.restart && recipe && !running.includes(job.id)) {
          delete job.streamPaused; delete job.activity; job.progress = 0;
          if (job.status !== "paused") job.status = "queued";
        } else if (!(job.status === "queued" && recipe) && !running.includes(job.id)) {
          job.status = "failed"; job.error = "The browser closed before the transfer finished. Reopen the source page to retry.";
        }
      }
      return releaseIds;
    });
    for (const id of ended || []) await release(id);
    await pump();
  }

  async function stopRecovery(forget = false) {
    return edit(async jobs => {
      for (const job of jobs) {
        delete job.restart;
        if (forget) job.sessionOnly = true;
      }
    });
  }

  return {add, control, fromEngine, list, nativeChanged, recover, pump, stopRecovery,
    clear: () => edit(jobs => { for (let i = jobs.length - 1; i >= 0; i--) if (!pending(jobs[i])) jobs.splice(i, 1); }),
    forgetHistory: () => stopRecovery(true)
  };
}
