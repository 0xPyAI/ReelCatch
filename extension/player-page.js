(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const youtube = /^(?:(?:(?:www|m|music)\.)?youtube\.com|(?:www\.)?youtube-nocookie\.com)$/.test(location.hostname);
  const pornhub = /(^|\.)pornhub\.(com|org|net)$/i.test(location.hostname);
  if (!youtube && !pornhub) return;
  const key = Symbol.for("reelcatch.pagePlayer");
  if (globalThis[key]) { globalThis[key](); return; }
  function watchId() {
    const u = new URL(location.href);
    if (pornhub) return /^\/(?:view_video\.php|video\/show)$/.test(u.pathname) ? u.searchParams.get("viewkey") : /^\/embed\/([a-z0-9]+)\/?$/i.exec(u.pathname)?.[1];
    return u.pathname === "/watch" ? u.searchParams.get("v") : /^\/(?:shorts|live|embed)\/([\w-]+)/.exec(u.pathname)?.[1];
  }
  function currentVideo(id) {
    if (!id || watchId() !== id) return;
    if (pornhub) {
      const players = document.querySelectorAll('[id^="playerDiv_"]');
      if (players.length !== 1 || document.querySelector("#lockedPlayer")) return;
      const video = players[0].querySelector("video.mgp_videoElement") || players[0].querySelector("video");
      return video && !video.mediaKeys ? video : undefined;
    }
    const player = document.getElementById("movie_player");
    const displayed = player?.closest("[video-id]")?.getAttribute("video-id");
    if (!player || (displayed && displayed !== id) || player.matches(".ad-showing,.ad-interrupting")) return;
    const video = player.querySelector("video.html5-main-video");
    return video && !video.mediaKeys ? video : undefined;
  }
  let scheduled, closePreview;
  function discover() {
    if (!youtube) return;
    clearTimeout(scheduled);
    if (watchId()) scheduled = setTimeout(() => api.runtime.sendMessage({type:"YOUTUBE_MEDIA"}).catch(() => {}), 120);
  }
  document.addEventListener("yt-navigate-finish", discover);
  document.addEventListener("loadedmetadata", e => { if (e.target === currentVideo(watchId())) discover(); }, true);
  api.runtime.onMessage.addListener(m => { if (m?.type === "RESCAN") discover(); });
  api.runtime.onConnect.addListener(port => {
    if (port.name !== "reelcatch-page-preview" || port.sender?.id !== api.runtime.id) return;
    closePreview?.();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", {alpha:false});
    const interactions = new AbortController();
    let id, video, source, resumePosition, originalMute, lastTime, previewVideo, closed = false;
    function close() {
      if (closed) return;
      closed = true;
      interactions.abort();
      if (closePreview === close) closePreview = null;
      if (resumePosition !== undefined && video === currentVideo(id) && video.currentSrc === source) {
        video.pause();
        if (Number.isFinite(video.duration)) video.currentTime = resumePosition;
      }
      if (resumePosition !== undefined && video.muted) video.muted = originalMute;
      if (previewVideo) { previewVideo.pause(); previewVideo.removeAttribute("src"); previewVideo.load(); }
      port.disconnect();
    }
    closePreview = close;
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(async message => {
      try {
        if (!video) {
          id = message.videoId;
          if (pornhub && watchId() === id && message.previewUrl && !document.querySelector("#lockedPlayer") &&
              ![...document.querySelectorAll("video")].some(v => v.mediaKeys)) {
            const url = new URL(message.previewUrl);
            if (url.protocol === "https:" && !url.username && !url.password && (url.origin === location.origin || /(^|\.)phncdn\.com$/i.test(url.hostname))) {
              previewVideo = document.createElement("video");
              previewVideo.crossOrigin = "anonymous";
              previewVideo.muted = true;
              previewVideo.playsInline = true;
              previewVideo.src = url.href;
              video = previewVideo;
              await video.play();
            }
          }
          if (!previewVideo) {
            video = currentVideo(id);
            if (!video) { close(); return; }
            source = video.currentSrc;
            if (video.paused) {
              resumePosition = video.currentTime; originalMute = video.muted;
              // Hand the player back before its own controls handle a user action.
              const controls = video.closest('#movie_player,[id^="playerDiv_"]');
              controls.addEventListener("pointerdown", close, {capture:true,signal:interactions.signal});
              document.addEventListener("keydown", close, {capture:true,signal:interactions.signal});
              video.muted = true;
              await video.play();
            }
          }
        }
        if (closed || watchId() !== id || (!previewVideo && (video !== currentVideo(id) || video.currentSrc !== source)) || video.ended) { close(); return; }
        if (video.readyState < 2 || !video.videoWidth || video.currentTime === lastTime) { port.postMessage({waiting:true}); return; }
        const scale = Math.min(1, (message.large ? 640 : 256) / video.videoWidth, (message.large ? 360 : 160) / video.videoHeight);
        const width = Math.max(1, Math.round(video.videoWidth * scale)), height = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
        context.drawImage(video, 0, 0, width, height);
        lastTime = video.currentTime;
        port.postMessage({frame:canvas.toDataURL("image/jpeg", 0.73), time:lastTime, duration:Number.isFinite(video.duration) ? video.duration : null});
      } catch { close(); }
    });
  });
  window.addEventListener("pagehide", () => closePreview?.());
  globalThis[key] = discover;
  discover();
})();
