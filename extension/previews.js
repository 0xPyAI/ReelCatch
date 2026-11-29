import {attachPreview} from "./preview-source.js";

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

async function makeStill(tile, signal) {
  const item = tile.item, video = mediaElement(item);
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
    tile.quality.noteHeight(item.url, video.videoHeight);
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

export function createPreviews(getArtwork, notify) {
  const tiles = new Map(), waiting = new Set();
  const playerDialog = document.getElementById("preview-dialog");
  let running = 0, active;

  function controls(tile) {
    const playing = active?.tile === tile && !active.full;
    tile.button.dataset.playing = String(playing);
    tile.button.setAttribute("aria-pressed", String(playing));
    const label = (playing ? "Stop preview" : "Play preview") + " — " + tile.title;
    tile.button.setAttribute("aria-label", label);
    tile.button.title = label;
  }

  function stop() {
    if (!active) return;
    const previous = active;
    active = null;
    previous.owner.abort();
    previous.media.remove();
    controls(previous.tile);
    if (previous.full && playerDialog.open) playerDialog.close();
    schedule(previous.tile);
  }

  function releaseStill(tile) {
    if (!tile.releaseStill) return;
    tile.releaseStill(); tile.releaseStill = null;
    tile.hasImage = false; tile.tried = false;
  }

  async function play(tile, full = false) {
    const toggleOff = active?.tile === tile && active.full === full;
    stop();
    if (toggleOff) return;
    tile.work?.abort();
    releaseStill(tile);
    const item = tile.item, owner = new AbortController(), media = mediaElement(item, full);
    const current = {tile, full, owner, media};
    active = current;
    if (full) {
      document.getElementById("preview-title").textContent = tile.title;
      document.getElementById("preview-player").replaceChildren(media);
      playerDialog.showModal();
    } else {
      media.className = "tile-player";
      tile.button.append(media);
    }
    controls(tile);
    const failed = () => {
      if (active !== current) return;
      stop();
      notify("Brave couldn’t play this preview.");
      schedule(tile);
    };
    media.addEventListener("error", failed, {signal:owner.signal});
    media.addEventListener("loadedmetadata", () => tile.quality.noteHeight(item.url, media.videoHeight), {signal:owner.signal});
    media.addEventListener("ended", () => { if (!full) stop(); }, {signal:owner.signal});
    const timeout = setTimeout(failed, 18000);
    owner.signal.addEventListener("abort", () => clearTimeout(timeout), {once:true});
    try {
      await attachPreview(media, item, owner.signal);
      owner.signal.throwIfAborted();
      await media.play();
    } catch { failed(); }
    finally { clearTimeout(timeout); }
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
    if (tile.item.mediaType !== "audio") await makeStill(tile, signal);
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
