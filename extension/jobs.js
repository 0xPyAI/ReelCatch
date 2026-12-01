import {extensionApi, hasOffscreenDocument} from "./platform.js";
import {outputKey} from "./output-key.js";
import {discardParts, pruneParts} from "./checkpoint.js";
import {normalizeOptions, readSettings, siteSettings} from "./preferences.js";
import {removeCapture} from "./capture-store.js";
import {youtubeVideoId} from "./youtube.js";
import {epornerPlaceholderId, failedEpornerOriginal} from "./eporner.js";

const busy = job => ["preparing", "saving"].includes(job.status);
const pending = job => busy(job) || ["queued", "paused"].includes(job.status);
const processed = job => job.process ?? job.kind !== "file";
const keepInput = job => pending(job) || !!job.captureId && job.status === "failed";
const key = id => "recipe:" + id;
const resumeKey = id => "resume:" + id;
const unchanged = Symbol("unchanged");

export function createJobs(engine, release, privateContext = false, hasProcessor = () => hasOffscreenDocument(extensionApi()), refreshRecipe, prepareWatch) {
  const api = extensionApi();
  const lookups = new Map();
  let tail = Promise.resolve();
  const sessionJobsKey = privateContext ? "privateJobs" : "ephemeralJobs";

  async function read() {
    const [disk, session] = await Promise.all([
      privateContext ? {} : api.storage.local.get("jobs"), api.storage.session.get(sessionJobsKey)
    ]);
    return [...new Map([...(disk.jobs || []), ...(session[sessionJobsKey] || [])].map(j => [j.id, j])).values()]
      .sort((a,b) => (b.order || b.createdAt || 0) - (a.order || a.createdAt || 0));
  }

  function edit(fn) {
    const operation = tail.then(async () => {
      const jobs = await read(), oldIds = jobs.map(j => j.id);
      const temporary = jobs.filter(j => keepInput(j) && (j.partCache || j.captureId)).map(j => ({id:j.id, parts:j.partCache, capture:j.captureId}));
      const recovery = new Set(jobs.filter(j => j.restart).map(j => j.id)), durable = {};
      const value = await fn(jobs, durable);
      if (value === unchanged) return;
      const {historyLimit} = await readSettings();
      const recent = historyLimit ? new Set(jobs.filter(j => !pending(j)).slice(0, historyLimit)) : null;
      const retained = recent ? jobs.filter(j => pending(j) || recent.has(j)) : jobs;
      const byId = new Map(retained.map(j => [j.id, j]));
      const obsoleteParts = new Set();
      const local = retained.filter(j => !j.sessionOnly), ephemeral = retained.filter(j => j.sessionOnly);
      if (ephemeral.length || (await api.storage.session.get(sessionJobsKey))[sessionJobsKey]?.length) {
        await api.storage.session.set({[sessionJobsKey]: ephemeral});
      }
      if (!privateContext) {
        for (const j of retained) {
          if (!keepInput(j) || j.sessionOnly) delete j.restart;
          if (j.restart) recovery.delete(j.id);
        }
        await api.storage.local.set({...durable, jobs:local});
        if (recovery.size) {
          await api.storage.local.remove([...recovery].map(resumeKey));
          for (const id of recovery) {
            const j = byId.get(id);
            if (!j || !pending(j) || !j.partCache) obsoleteParts.add(id);
          }
        }
      }
      for (const entry of temporary) {
        const current = byId.get(entry.id);
        if (current && keepInput(current)) continue;
        if (entry.parts) obsoleteParts.add(entry.id);
        if (entry.capture) await removeCapture(entry.capture).catch(() => {});
      }
      if (obsoleteParts.size) {
        const active = await hasProcessor();
        await Promise.all([...obsoleteParts].map(async id => {
          if (active) await engine({action:"stop-checkpoint", id}).catch(() => {});
          await discardParts(id).catch(() => {});
        }));
      }
      const removed = oldIds.filter(id => !byId.has(id)).map(key);
      if (removed.length) await api.storage.session.remove(removed);
      return value;
    });
    tail = operation.catch(() => {});
    return operation;
  }

  const recipeFor = async id => (await api.storage.session.get(key(id)))[key(id)];

  const outputKeys = job => [job.savedKey || job.sourceKey, job.renditionKey, job.playlistKey].filter(Boolean);
  function savedOutputs(jobs) {
    const saved = new Map();
    for (const job of jobs.filter(j => j.status === "complete" && !j.fileRemoved && j.verification?.status !== "warning")) {
      for (const output of new Set(outputKeys(job))) {
        if (!saved.has(output)) saved.set(output, []);
        saved.get(output).push(job);
      }
    }
    return saved;
  }
  async function existingFile(recipe, saved) {
    const candidates = new Set([...outputKeys(recipe),recipe.legacyKey].flatMap(k => saved.get(k) || []));
    for (const previous of candidates) {
      if (recipe.renditionKey && previous.renditionKey && recipe.renditionKey !== previous.renditionKey) continue;
      if (previous.downloadId == null) continue;
      const [file] = await api.downloads.search({id:previous.downloadId});
      if (file?.exists !== false && file?.state === "complete") return previous;
    }
  }
  async function add(recipes, batch) {
    const ids = await edit(async (jobs, durable) => {
      const prefs = await readSettings();
      let skipped = 0, active = 0;
      const inputs = {}, result = [];
      let order = jobs.reduce((max, j) => Math.max(max, j.order || j.createdAt || 0), Date.now());
      const activeSources = new Map(jobs.filter(pending).map(job => [job.sourceKey, job.id]));
      const saved = batch?.skipSaved ? savedOutputs(jobs) : new Map();
      const queued = new Set(jobs.filter(pending).flatMap(outputKeys));
      for (const recipe of recipes) {
        const capture = recipe.item.captureId && jobs.find(j => j.captureId === recipe.item.captureId);
        if (capture) { result.push(capture.id); continue; }
        const output = recipe.savedKey || recipe.sourceKey;
        if (saved.size && await existingFile(recipe, saved)) { skipped++; continue; }
        if (batch && outputKeys(recipe).some(k => queued.has(k))) { active++; continue; }
        const duplicate = activeSources.get(recipe.sourceKey);
        if (duplicate) { result.push(duplicate); continue; }
        const id = crypto.randomUUID();
        const {filename, process, sourceKey, site, sessionOnly, options, item} = recipe;
        const restart = !privateContext && !sessionOnly && !recipe.private && prefs.history && (item.kind === "capture" ||
          prefs.restartStreams && options.intent === "download" && ["hls","dash"].includes(item.kind));
        if (restart) durable[resumeKey(id)] = recipe;
        for (const k of outputKeys(recipe)) queued.add(k);
        jobs.push({id, sourceKey, savedKey:output, outputGroup:recipe.outputGroup, renditionKey:recipe.renditionKey, ...(recipe.playlistKey ? {playlistKey:recipe.playlistKey} : {}), ...(restart ? {restart:true} : {}), filename, process, site, sessionOnly: privateContext || sessionOnly, private: privateContext || !!recipe.private, withPage: !!recipe.pageUrl, kind: item.kind, intent: options.intent,
          ...(recipe.pageUrl && options.intent === "download" && ["hls","dash"].includes(item.kind) ? {partCache:true} : {}),
          ...(item.captureId ? {captureId:item.captureId} : {}),
          status: "queued", createdAt: Date.now(), order: ++order, progress: 0});
        activeSources.set(sourceKey, id);
        inputs[key(id)] = recipe;
        result.push(id);
      }
      jobs.sort((a, b) => (b.order || b.createdAt || 0) - (a.order || a.createdAt || 0));
      if (Object.keys(inputs).length) await api.storage.session.set(inputs);
      return batch ? {ids:result, skipped, active} : result;
    });
    void pump();
    return ids;
  }

  function nativeState(job, entry) {
    if (entry?.state === "in_progress") { job.status = entry.paused ? "paused" : "saving"; return; }
    if (entry?.state === "complete") {
      job.status = "complete"; job.progress = 1;
      const bytes = entry.fileSize > 0 ? entry.fileSize : entry.bytesReceived;
      if (job.verification?.bytes > 0 && bytes > 0 && job.verification.bytes !== bytes) {
        const issue = "Saved size differs from the expected file size.";
        job.verification.status = "warning";
        if (!job.verification.issues.includes(issue)) job.verification.issues.push(issue);
      }
    }
    else if (entry?.error === "USER_CANCELED" || job.status === "canceled") job.status = "canceled";
    else { job.status = "failed"; job.error = "Browser download interrupted" + (entry?.error ? " (" + entry.error + ")." : "."); }
  }

  async function notify(id) {
    const job = (await read()).find(j => j.id === id);
    if (!job || job.private || !["complete","failed"].includes(job.status) || !(await readSettings()).notifications) return;
    if (await api.permissions.contains({permissions:["notifications"]})) {
      const title = job.status === "failed" ? "ReelCatch download failed"
        : job.verification?.status === "warning" ? "Saved file needs attention" : "ReelCatch download saved";
      await api.notifications.create(id,{type:"basic",iconUrl:api.runtime.getURL("icons/reelcatch-128.png"), title,message:job.filename});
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

  async function deliver(id, url, recipe, warning, resolvedChoice, verification) {
    let downloadId;
    try {
      downloadId = await api.downloads.download({url, filename: recipe.filename, conflictAction: "uniquify", saveAs: recipe.options.saveAs});
      const disposition = await edit(async jobs => {
        const j = jobs.find(j => j.id === id);
        if (!j || j.status === "canceled") return "cancel";
        j.downloadId = downloadId; j.progress = 0; delete j.activity; delete j.streamPaused;
        if (verification) j.verification = verification;
        if (recipe.outputGroup && resolvedChoice) j.renditionKey = await outputKey([recipe.outputGroup, resolvedChoice]);
        if (warning) j.warning = String(warning).slice(0, 320);
        const [entry] = await api.downloads.search({id: downloadId});
        if (!j.renewals && j.kind === "file" && j.withPage && ["SERVER_FORBIDDEN","SERVER_UNAUTHORIZED"].includes(entry?.error)) {
          j.status = "saving";
          return "expired";
        }
        if (entry) nativeState(j, entry);
        else j.status = "saving";
        return j.status;
      });
      if (disposition === "expired") return nativeChanged({id:downloadId, state:{}});
      if (disposition === "cancel") await api.downloads.cancel(downloadId).catch(() => {});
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
    let recipe;
    try {
      if (job.downloadId != null) {
        await api.downloads.resume(job.downloadId);
        await nativeChanged({id: job.downloadId, paused: {current: false}});
        return;
      }
      recipe = await recipeFor(job.id);
      if (!recipe) throw new Error("This source expired when the browser closed. Add it again from the video page.");
      if (recipe.item.kind === "watch") {
        const controller = new AbortController();
        lookups.set(job.id, controller);
        let unsavedCapture;
        try {
          const current = await read();
          if (!current.some(j => j.id === job.id && j.status === "preparing")) return;
          const previousGroups = new Set(current.filter(j => j.status === "complete" && !j.fileRemoved).map(j => j.outputGroup));
          const report = (seconds, duration, waiting) => {
            void edit(jobs => {
              const j = jobs.find(j => j.id === job.id);
              if (j?.status !== "preparing" || j.kind !== "watch") return unchanged;
              j.activity = {phase:waiting || "playback", elapsedSeconds:seconds, duration};
              j.progress = duration > 0 ? Math.min(seconds / duration, 1) : 0;
            }).catch(console.error);
          };
          const resolved = await prepareWatch(recipe, controller.signal, {skipSaved:recipe.watch.skipSaved, previousGroups}, report);
          unsavedCapture = resolved.item.captureId;
          const ready = await edit(async (jobs, durable) => {
            const j = jobs.find(j => j.id === job.id);
            if (j?.status !== "preparing" || controller.signal.aborted) return unchanged;
            if (recipe.watch.skipSaved && await existingFile(resolved, savedOutputs(jobs))) {
              j.status = "skipped";
              return false;
            }
            const {filename, process, savedKey, sourceKey, renditionKey, outputGroup} = resolved;
            Object.assign(j, {filename, process, savedKey, sourceKey, renditionKey, outputGroup, kind:resolved.item.kind, intent:resolved.options.intent});
            delete j.activity;
            if (resolved.item.captureId) j.captureId = resolved.item.captureId;
            if (["hls","dash"].includes(j.kind)) {
              j.partCache = true;
              const prefs = await readSettings();
              if (!j.sessionOnly && !j.private && prefs.history && prefs.restartStreams) { j.restart = true; durable[resumeKey(j.id)] = resolved; }
            }
            await api.storage.session.set({[key(j.id)]:resolved});
            return {...j};
          });
          if (!ready) {
            void pump(); return;
          }
          unsavedCapture = undefined;
          job = ready; recipe = resolved;
        } finally {
          lookups.delete(job.id);
          if (unsavedCapture) await removeCapture(unsavedCapture).catch(() => {});
        }
      }
      if (job.streamPaused) {
        await engine({action: "resume", id: job.id});
        await edit(jobs => {
          const current = jobs.find(j => j.id === job.id);
          if (current?.status !== "preparing") return unchanged;
          delete current.streamPaused;
        });
      } else if (recipe.process) {
        await engine({action: "start", id: job.id, kind: recipe.item.kind, url: recipe.item.url,
          item: recipe.item, options: recipe.options, choice: recipe.options.choice, checkpoint:!!(job.restart || job.partCache),
          copyOriginal:recipe.copyOriginal, renewed:recipe.renewed, lockedQuality:recipe.lockedQuality});
        // Cancellation may have happened while the offscreen document was starting.
        const current = (await read()).find(j => j.id === job.id);
        if (!current || current.status === "canceled") await engine({action: "cancel", id: job.id});
        if ((job.restart || job.partCache) && (!current || !pending(current) || (!current.restart && !current.partCache))) {
          await engine({action:"stop-checkpoint", id:job.id}).catch(() => {});
          await discardParts(job.id).catch(() => {});
        }
      } else {
        await deliver(job.id, recipe.item.url, recipe);
      }
    } catch (error) {
      if (recipe?.copyOriginal && !recipe.item.pornhubPage && !recipe.item.siteTransfer && !recipe.item.epornerId && !job.streamPaused && job.downloadId == null) return deliverOriginal(job.id, recipe);
      await fail(job.id, error);
    }
  }

  async function deliverOriginal(id, recipe) {
    const job = (await read()).find(j => j.id === id && j.status === "preparing");
    if (!job) return;
    const {bytes, width, height, duration, mediaType} = recipe.item;
    return deliver(id, recipe.item.url, recipe, undefined, undefined, {status:"unverified", bytes,
      expected:{bytes, width, height, duration, video:mediaType === "video", audio:mediaType === "audio"},
      issues:["Browser saved the original directly. Choose Check saved file to inspect its tracks."]});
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
      const [entry] = await api.downloads.search({id: delta.id});
      if (job.status === "canceled" && entry?.state === "in_progress") return unchanged;
      const before = job.status;
      if (pending(job) && !job.renewals && ["SERVER_FORBIDDEN","SERVER_UNAUTHORIZED"].includes(entry?.error) && job.withPage && job.kind === "file") {
        delete job.downloadId;
        return {id:job.id, expired:true, error:entry.error};
      }
      nativeState(job, entry);
      if (!pending(job) && before !== job.status) return {id:job.id, release:processed(job)};
    });
    if (ended?.expired) {
      const recovered = await renew(ended.id);
      if (recovered !== true) await fail(ended.id, new Error(recovered?.error || "Browser download interrupted (" + ended.error + ")."));
    } else if (ended) { if (ended.release) await release(ended.id); void notify(ended.id).catch(() => {}); }
    void pump();
  }

  // Reserve the attempt before scanning. Canceling or closing the source tab cannot revive a job.
  async function renew(id, choice) {
    const recipe = await recipeFor(id);
    if (!refreshRecipe || !recipe?.pageUrl || recipe.options.intent !== "download") return false;
    const reserved = await edit(jobs => {
      const j = jobs.find(j => j.id === id);
      if (!j || !pending(j) || j.renewals) return unchanged;
      j.renewals = 1; j.status = "preparing"; j.activity = {phase:"refreshing"};
      delete j.downloadId;
      return true;
    });
    if (!reserved) return false;
    let fresh;
    try { fresh = await refreshRecipe(recipe, choice); }
    catch (error) { return {error:error.message}; }
    await edit(async (jobs, durable) => {
      const j = jobs.find(j => j.id === id);
      if (j?.status !== "preparing" || j.activity?.phase !== "refreshing") return unchanged;
      await api.storage.session.set({[key(id)]:fresh});
      if (j.restart) durable[resumeKey(id)] = fresh;
      j.linkRefreshed = true;
      delete j.activity; delete j.streamPaused; delete j.error;
      j.progress = 0; j.status = "queued";
    });
    void pump();
    return true;
  }

  async function fromEngine(message) {
    if (message.type === "STREAM_READY") {
      const job = (await read()).find(j => j.id === message.id && (j.status === "preparing" || (j.streamPaused && pending(j))));
      if (!job) return release(message.id);
      const recipe = await recipeFor(job.id);
      if (!recipe || !message.url?.startsWith("blob:" + api.runtime.getURL(""))) {
        await release(job.id); return fail(job.id, new Error("Could not read the prepared media file."));
      }
      return deliver(job.id, message.url, recipe, message.warning, message.resolvedChoice, message.verification);
    }
    if (message.type === "STREAM_ERROR") {
      const recovery = message.expired && await renew(message.id, message.choice);
      if (recovery === true) return;
      if (message.nativeFallback) {
        const recipe = await recipeFor(message.id);
        if (recipe?.copyOriginal) return deliverOriginal(message.id, recipe);
      }
      return fail(message.id, new Error([message.error, recovery?.error].filter(Boolean).join(" ")));
    }
    await edit(jobs => {
      const j = jobs.find(j => j.id === message.id);
      if (j?.status !== "preparing" || j.activity?.phase === "refreshing") return unchanged;
      const fraction = Math.min(1, Math.max(0, Number(message.value) || 0));
      if (j.progress === fraction && !message.activity) return unchanged;
      j.progress = fraction;
      if (message.activity) j.activity = message.activity;
    });
  }

  async function control(action, id) {
    const job = (await read()).find(j => j.id === id);
    if (!job) throw new Error("This download has left the list.");
    if (action === "SHOW") { if (job.status === "complete" && job.downloadId != null) api.downloads.show(job.downloadId); return; }
    if (action === "SOURCE_PAGE") {
      const recipe = await recipeFor(id);
      if (!recipe?.pageUrl) throw new Error("The original page is unavailable for this download.");
      const tab = Number.isInteger(recipe.sourceTabId) ? await api.tabs.get(recipe.sourceTabId).catch(() => null) : null;
      if (tab && !!tab.incognito === !!job.private && (tab.url === recipe.pageUrl || recipe.watch && youtubeVideoId(tab.url) === youtubeVideoId(recipe.pageUrl))) {
        await api.tabs.update(tab.id,{active:true}); await api.windows.update(tab.windowId,{focused:true});
      } else {
        const windows = await api.windows.getAll({windowTypes:["normal"]});
        const target = windows.find(w => !!w.incognito === !!job.private);
        if (!target) throw new Error("Open a matching browser window to revisit this source.");
        await api.tabs.create({url:recipe.pageUrl, windowId:target.id});
      }
      return;
    }
    if (action === "DELETE_FILE") {
      if (job.status !== "complete" || job.downloadId == null) throw new Error("Only a finished file can be deleted.");
      await api.downloads.removeFile(job.downloadId);
      return edit(jobs => { const match = jobs.find(j => j.id === id); if (match) match.fileRemoved = true; });
    }
    if (action === "RETRY") {
      if (pending(job)) throw new Error("This download is already active.");
      let recipe = await recipeFor(id);
      if (!recipe && refreshRecipe) {
        const url = failedEpornerOriginal(job);
        if (url) {
          const options = normalizeOptions({format:"source",intent:"download",choice:"auto"}, siteSettings(await readSettings(),"www.eporner.com"));
          const sourceKey = await outputKey([url,"original",options.qualityHeight]);
          recipe = {item:{url,kind:"file",ext:"mp4",mediaType:"video"},options,sourceKey,filename:job.filename,
            site:"www.eporner.com",pageUrl:"https://www.eporner.com/video-"+epornerPlaceholderId(url)+"/",
            private:!!job.private,sessionOnly:!!job.sessionOnly,process:true,copyOriginal:true};
        }
      }
      if (!recipe) throw new Error("Reopen the source page to retry this download.");
      if (job.kind === "capture") {
        if (job.status !== "failed") throw new Error("This recording has already finished.");
        await edit(jobs => {
          const current = jobs.find(j => j.id === id);
          if (current?.status !== "failed") return unchanged;
          delete current.error; delete current.downloadId; current.progress = 0; current.status = "queued";
        });
        return pump();
      }
      if (recipe.watch) {
        return add([{...recipe, item:{kind:"watch",url:recipe.pageUrl,title:recipe.watch.title}, sourceKey:recipe.playlistKey, savedKey:recipe.playlistKey,
          renditionKey:"", copyOriginal:false, watch:{...recipe.watch,skipSaved:false}}]);
      }
      if (job.status === "failed" && refreshRecipe && (recipe.item.epornerId || epornerPlaceholderId(recipe.item.url))) {
        return add([await refreshRecipe(recipe)]);
      }
      return add([recipe]);
    }
    if (action === "FINISH") {
      if (job.intent !== "record" || job.status !== "preparing") throw new Error("The recording is no longer running.");
      return engine({action: "finish", id});
    }
    if (action === "PAUSE") {
      if (job.status === "preparing" && ["fetching","copying"].includes(job.activity?.phase) && job.intent !== "record") {
        await engine({action: "pause", id});
        await edit(jobs => {
          const current = jobs.find(j => j.id === id);
          if (current?.status !== "preparing") return unchanged;
          current.streamPaused = true; current.status = "paused";
        });
        return pump();
      }
      if (job.status !== "saving" || job.downloadId == null) throw new Error("This transfer cannot be paused.");
      await api.downloads.pause(job.downloadId);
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
      if (canceled?.kind === "watch") lookups.get(id)?.abort();
      else if (canceled?.downloadId != null) {
        await api.downloads.cancel(canceled.downloadId).catch(() => {});
        await nativeChanged({id: canceled.downloadId, state: {}});
      } else if (canceled && (canceled.status === "preparing" || canceled.streamPaused) && processed(canceled)) await engine({action: "cancel", id});
      void pump();
    }
  }

  async function list() {
    const jobs = await read();
    const stored = api.storage.session.getKeys ? await api.storage.session.getKeys()
      : Object.keys(await api.storage.session.get(jobs.map(j => key(j.id))));
    const sources = new Set(stored);
    await Promise.all(jobs.map(async j => {
      j.retryOriginal = !sources.has(key(j.id)) && !!failedEpornerOriginal(j);
      j.canRetry = (j.kind !== "capture" || j.status === "failed") && !pending(j) && (sources.has(key(j.id)) || j.retryOriginal);
      j.hasSource = j.withPage && sources.has(key(j.id));
      if (j.status !== "saving" || j.downloadId == null) return;
      const [entry] = await api.downloads.search({id: j.downloadId});
      if (entry?.totalBytes > 0) j.progress = entry.bytesReceived / entry.totalBytes;
    }));
    return jobs;
  }

  async function recover() {
    const ended = await edit(async jobs => {
      if (!privateContext) {
        const prefs = await readSettings();
        if (!prefs.restartStreams || !prefs.history) for (const job of jobs) {
          if (!prefs.history || !job.captureId) delete job.restart;
          if (!prefs.history) job.sessionOnly = true;
        }
        const activeIds = new Set(jobs.filter(j => j.restart && keepInput(j)).map(j => j.id));
        for (const job of jobs.filter(j => j.restart && j.captureId && j.status === "failed")) {
          if (await recipeFor(job.id)) continue;
          const saved = (await api.storage.local.get(resumeKey(job.id)))[resumeKey(job.id)];
          if (saved) await api.storage.session.set({[key(job.id)]:saved});
        }
        const keys = api.storage.local.getKeys ? await api.storage.local.getKeys() : Object.keys(await api.storage.local.get(null));
        const stale = keys.filter(k => k.startsWith("resume:") && !activeIds.has(k.slice(7)));
        if (stale.length) await api.storage.local.remove(stale);
        await pruneParts(new Set([...activeIds, ...jobs.filter(j => j.partCache && pending(j)).map(j => j.id)])).catch(() => {});
      }
      if (!jobs.some(pending)) return unchanged;
      const running = await hasProcessor() ? await engine({action: "active"}) : [];
      const releaseIds = [];
      for (const job of jobs.filter(pending)) {
        let recipe = await recipeFor(job.id);
        if (!recipe && job.restart && !privateContext) {
          recipe = (await api.storage.local.get(resumeKey(job.id)))[resumeKey(job.id)];
          if (recipe) await api.storage.session.set({[key(job.id)]:recipe});
        }
        if (job.downloadId != null) {
          const [entry] = await api.downloads.search({id: job.downloadId});
          if (job.status === "queued" && entry?.state === "in_progress" && entry.paused) continue;
          nativeState(job, entry);
          if (job.status === "failed" && job.restart && recipe) {
            delete job.downloadId; delete job.error; job.status = "queued";
          } else if (!pending(job) && processed(job)) releaseIds.push(job.id);
        } else if (job.kind === "watch" && recipe && !lookups.has(job.id)) {
          job.status = "queued";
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
        if (!job.captureId || forget) delete job.restart;
        if (forget) job.sessionOnly = true;
      }
    });
  }

  async function fileCheck(id, verification) {
    return edit(jobs => {
      const j = jobs.find(job => job.id === id && job.status === "complete" && !job.fileRemoved);
      if (!j) throw new Error("This downloaded file is no longer available.");
      j.verification = verification;
    });
  }

  return {add, control, fromEngine, list, nativeChanged, recover, pump, stopRecovery, fileCheck,
    clear: () => edit(jobs => { for (let i = jobs.length - 1; i >= 0; i--) if (!pending(jobs[i])) jobs.splice(i, 1); }),
    forgetHistory: () => stopRecovery(true)
  };
}
