import {extensionApi} from "./platform.js";
import {attachPreview} from "./preview-source.js";
import {previewSources} from "./catalog.js";

function waitFor(target, event, signal) {
  signal.throwIfAborted();
  if (target instanceof HTMLMediaElement && target.error) throw new Error("Preview unavailable.");
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const finish = fn => value => { listeners.abort(); fn(value); };
    const options = {once: true, signal: listeners.signal};
    target.addEventListener(event, finish(resolve), options);
    target.addEventListener("error", finish(() => reject(new Error("Preview unavailable."))), options);
    signal.addEventListener("abort", finish(() => reject(signal.reason)), options);
  });
}

async function loadPicture(url, signal) {
  const image = new Image();
  image.alt = "";
  image.referrerPolicy = "no-referrer";
  const ready = waitFor(image, "load", signal);
  image.src = url;
  try { await ready; return image; }
  catch (error) { image.removeAttribute("src"); throw error; }
}

function mediaElement(item, controls = false) {
  const media = document.createElement(item.mediaType === "audio" ? "audio" : "video");
  media.controls = controls;
  media.muted = !controls && item.mediaType !== "audio";
  media.playsInline = true;
  media.disableRemotePlayback = true;
  media.preload = "auto";
  return media;
}

async function makeStill(tile, item, signal) {
  const video = mediaElement(item);
  const owner = new AbortController();
  const sourceSignal = AbortSignal.any([signal, owner.signal]);
  if (item.kind === "file") video.preload = "metadata";
  video.className = "preview-probe";
  tile.art.append(video);
  let parked = false;
  const release = () => { owner.abort(); video.remove(); };
  try {
    await attachPreview(video, item, sourceSignal);
    if (video.readyState < 1) await waitFor(video, "loadedmetadata", sourceSignal);
    tile.quality.noteHeight(item.url, video.videoHeight, video.duration);
    if (Number.isFinite(video.duration) && video.duration > 0.3 && (!video.seekable.length || video.seekable.start(0) < 0.1)) {
      video.currentTime = Math.min(1, video.duration / 8);
      if (video.seeking) await waitFor(video, "seeked", sourceSignal);
    }
    if (video.readyState < 2) await waitFor(video, "loadeddata", sourceSignal);
    sourceSignal.throwIfAborted();
    if (!video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 256 / video.videoWidth, 176 / video.videoHeight);
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    try {
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      tile.art.replaceChildren(canvas);
    } catch {
      // Native cross-origin video can display its paused frame even if canvas read/write is unavailable.
      video.className = ""; video.pause();
      parked = true;
      tile.releaseStill = release;
    }
    tile.hasImage = true;
  } finally { if (!parked) release(); }
}

export function createPreviews(getArtwork, notify, connectPage, clips) {
  const tiles = new Map(), waiting = new Set();
  const playerDialog = document.getElementById("preview-dialog");
  let running = 0, active, hoverTimer, hoverTile;

  function cancelHover(tile) {
    if (tile && tile !== hoverTile) return;
    clearTimeout(hoverTimer); hoverTile = null;
  }

  function controls(tile) {
    const playing = active?.tile === tile && !active.full;
    tile.button.dataset.playing = String(playing);
    tile.button.setAttribute("aria-pressed", String(playing));
    const action = playing ? (active.hover ? "Keep preview playing" : "Stop preview") : "Play preview";
    const label = action + " — " + tile.title;
    tile.button.setAttribute("aria-label", label);
    tile.button.title = label;
  }

  function stop() {
    cancelHover();
    if (!active) return;
    const previous = active;
    active = null;
    previous.owner.abort();
    previous.media?.remove();
    controls(previous.tile);
    if (previous.full) { clips?.close(); if (playerDialog.open) playerDialog.close(); }
    schedule(previous.tile);
  }

  function releaseStill(tile) {
    if (!tile.releaseStill) return;
    tile.releaseStill(); tile.releaseStill = null;
    tile.hasImage = false; tile.tried = false;
  }

  function play(tile, full = false, hover = false) {
    if (!hover && !full && active?.tile === tile && active.hover) { active.hover = false; controls(tile); return; }
    const toggleOff = active?.tile === tile && active.full === full;
    stop();
    if (toggleOff) return;
    tile.work?.abort();
    releaseStill(tile);
    const owner = new AbortController(), tried = new Set();
    const current = {tile, full, owner, hover};
    active = current;
    if (full) {
      document.getElementById("preview-title").textContent = tile.title;
      clips?.open(tile, () => current.media?.currentTime ?? current.pageTime);
      playerDialog.showModal();
    }
    controls(tile);
    let triedPage = false;
    function pagePreview() {
      triedPage = true;
      const port = connectPage(tile.item.pagePreviewFrameId ?? 0), image = new Image();
      image.alt = tile.title;
      image.className = full ? "page-preview" : "tile-player";
      current.media = image;
      let next, deadline, first = true;
      function release() { clearTimeout(next); clearTimeout(deadline); port.disconnect(); }
      owner.signal.addEventListener("abort", release, {once:true});
      const file = tile.item.pornhubPage && tile.item.renditions?.filter(r => r.kind === "file" && !r.audio).at(-1);
      function frame() { port.postMessage({videoId:tile.item.pagePreviewId, previewUrl:file?.url, large:full}); }
      port.onMessage.addListener(message => {
        if (owner.signal.aborted || current.media !== image) return;
        if (message.frame?.startsWith("data:image/jpeg;base64,")) {
          image.src = message.frame;
          if (full) { current.pageTime = message.time; clips?.duration(message.duration); }
          if (first) {
            first = false; clearTimeout(deadline);
            if (full) {
              const link = document.createElement("a");
              link.textContent = tile.item.pagePreviewUrl ? "Open video page for sound and seeking" : "Open on YouTube for sound and seeking";
              link.href = tile.item.pagePreviewUrl || "https://www.youtube.com/watch?v=" + tile.item.pagePreviewId;
              link.target = "_blank"; link.rel = "noopener noreferrer";
              document.getElementById("preview-player").replaceChildren(image, link);
            } else tile.button.append(image);
          }
        }
        next = setTimeout(frame, 80);
      });
      function fallback() {
        if (current.media !== image || owner.signal.aborted) return;
        current.media = null; image.remove();
        owner.signal.removeEventListener("abort", release);
        release();
        void tryNext();
      }
      port.onDisconnect.addListener(() => { void extensionApi().runtime.lastError; fallback(); });
      deadline = setTimeout(fallback, file ? 8000 : 3000);
      frame();
    }
    async function tryNext() {
      let selected;
      try { selected = tile.quality.previewSelection(); }
      catch (error) { stop(); if (!current.hover) notify(error.message); return; }
      const candidates = (selected ? [selected] : previewSources(tile.item)).filter(source => !tried.has(source.id || source.url));
      if (!selected && !triedPage && tile.item.pagePreviewId && connectPage && (!full || tile.item.pornhubPage || tried.size || !candidates.length)) {
        try { pagePreview(); return; } catch { triedPage = true; }
      }
      const item = candidates[0];
      if (!item) { stop(); if (!current.hover) notify("This browser couldn’t play this preview."); return; }
      tried.add(item.id || item.url);
      const attempt = new AbortController(), signal = AbortSignal.any([owner.signal, attempt.signal]);
      const media = mediaElement(item, full);
      current.media = media;
      if (full) document.getElementById("preview-player").replaceChildren(media);
      else { media.className = "tile-player"; tile.button.append(media); }
      function failed() {
        if (signal.aborted) return;
        attempt.abort();
        media.remove();
        void tryNext();
      }
      media.addEventListener("error", failed, {signal});
      media.addEventListener("loadedmetadata", () => tile.quality.noteHeight(item.url, media.videoHeight, media.duration), {signal});
      if (full) media.addEventListener("durationchange", () => clips?.duration(media.duration), {signal});
      media.addEventListener("ended", () => { if (!full) stop(); }, {signal});
      const timeout = setTimeout(failed, full && tile.item.pagePreviewId && !triedPage ? 3500 : candidates.length > 1 ? 6000 : 18000);
      signal.addEventListener("abort", () => clearTimeout(timeout), {once:true});
      try {
        await attachPreview(media, item, signal);
        signal.throwIfAborted();
        await media.play();
      } catch { failed(); }
      finally { clearTimeout(timeout); }
    }
    return tryNext();
  }

  playerDialog.addEventListener("close", () => { if (active?.full && !playerDialog.open) stop(); });

  async function findPicture(tile, signal) {
    const tried = new Set();
    async function show(url) {
      if (!url || tried.has(url)) return false;
      tried.add(url);
      try {
        const image = await loadPicture(url, AbortSignal.any([signal, AbortSignal.timeout(4000)]));
        signal.throwIfAborted();
        tile.art.replaceChildren(image);
        tile.hasImage = true;
        return true;
      } catch { signal.throwIfAborted(); return false; }
    }
    if (await show(tile.item.poster)) return;
    const sources = await getArtwork(tile.item.id).catch(() => []);
    for (const url of sources || []) if (await show(url)) return;
    signal.throwIfAborted();
    if (tile.item.mediaType === "audio") return;
    const candidates = previewSources(tile.item);
    for (const item of candidates) {
      const attempt = candidates.length > 1 ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : signal;
      try { await makeStill(tile, item, attempt); } catch { signal.throwIfAborted(); }
      if (tile.hasImage) return;
    }
  }

  function pump() {
    while (running < 2 && waiting.size) {
      const tile = waiting.values().next().value;
      waiting.delete(tile);
      if (!tile.visible || tile.hasImage || tile.work || tile.tried || active?.tile === tile) continue;
      const owner = new AbortController();
      tile.work = owner; running++;
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(14000)]);
      findPicture(tile, signal).catch(() => {}).finally(() => {
        running--;
        if (tile.work === owner) { tile.work = null; tile.tried = !owner.signal.aborted; }
        if (tile.visible && !tile.tried && !tile.hasImage && active?.tile !== tile) schedule(tile);
        pump();
      });
    }
  }
  function schedule(tile) {
    if (tile.visible && !tile.tried && !tile.hasImage && !tile.work && active?.tile !== tile) waiting.add(tile);
    pump();
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const tile = tiles.get(entry.target);
      if (!tile) continue;
      tile.visible = entry.isIntersecting;
      tile.quality.setVisible(tile.visible);
      if (tile.visible) schedule(tile);
      else { waiting.delete(tile); tile.work?.abort(); releaseStill(tile); if (active?.tile === tile && !active.full) stop(); }
    }
  });
  function create(item, title, quality) {
    const button = document.createElement("button"), art = document.createElement("span");
    button.type = "button"; button.className = "preview-tile";
    art.className = "tile-art";
    const glyph = document.createElement("span"), duration = document.createElement("span");
    glyph.className = "play-mark"; glyph.setAttribute("aria-hidden", "true");
    duration.className = "tile-duration"; duration.setAttribute("aria-hidden", "true");
    button.append(art, glyph, duration);
    const tile = {button, art, item, title, quality};
    tiles.set(button, tile); observer.observe(button);
    button.onpointerenter = e => {
      if (e.pointerType === "touch" || (tile.item.mediaType === "audio" && !tile.item.pagePreviewId) || active?.full || active?.tile === tile) return;
      cancelHover();
      hoverTile = tile;
      hoverTimer = setTimeout(() => { if (tile.visible && !document.hidden) void play(tile, false, true); }, 180);
    };
    button.onpointerleave = () => {
      cancelHover(tile);
      if (active?.tile === tile && active.hover) stop();
    };
    button.onclick = () => play(tile);
    return {
      button, open: () => play(tile, true),
      update(next, name, time) {
        if (tile.item.poster !== next.poster || tile.item.url !== next.url || tile.item.mediaType !== next.mediaType) {
          tile.work?.abort(); releaseStill(tile); tile.art.replaceChildren(); tile.tried = tile.hasImage = false;
        }
        tile.item = next; tile.title = name;
        button.classList.toggle("audio-tile", next.mediaType === "audio");
        duration.textContent = time || ""; duration.hidden = !time;
        controls(tile); schedule(tile);
      },
      destroy() {
        cancelHover(tile);
        observer.unobserve(button); waiting.delete(tile); tiles.delete(button);
        tile.visible = false; quality.setVisible(false); tile.work?.abort(); releaseStill(tile);
        if (active?.tile === tile) stop();
      }
    };
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  window.addEventListener("pagehide", () => { stop(); for (const tile of tiles.values()) { tile.visible = false; tile.quality.setVisible(false); tile.work?.abort(); releaseStill(tile); } });
  return {create, stop};
}
