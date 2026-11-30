// Injected only into a YouTube tab ReelCatch opened for an explicitly requested playback recording.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  function connected(port) {
    if (port.name !== "reelcatch-record-watch" || port.sender?.id !== api.runtime.id) return;
    api.runtime.onConnect.removeListener(connected);
    const session = new AbortController(), {signal} = session;
    let recorder, video, stream, acknowledge, playerStarted, writes = Promise.resolve(), stopped = false;
    const tell = message => { if (!signal.aborted) port.postMessage(message); };
    function stop(error) {
      if (stopped) return;
      stopped = true;
      if (error) tell({error:error.message || String(error)});
      session.abort();
      acknowledge?.(); playerStarted?.();
      if (recorder && recorder.state !== "inactive") recorder.stop();
      stream?.getTracks().forEach(track => track.stop());
      video?.pause();
    }
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function begin(id, expectedDuration) {
      const samePage = () => location.pathname === "/watch" && new URL(location.href).searchParams.get("v") === id;
      let deadline = Date.now() + 35000, lastAd = -1, nextUpdate = 0, player;
      function playerError() {
        const notice = player?.querySelector(".ytp-error-content-wrap");
        if (!notice?.getBoundingClientRect().height) return "";
        return notice.innerText?.split("\n").map(l => l.trim()).find(Boolean)?.slice(0,200) || "";
      }
      while (!signal.aborted && samePage()) {
        player = document.querySelector("#movie_player");
        video = player?.querySelector("video.html5-main-video");
        if (video?.mediaKeys) throw new Error("The player uses protected playback.");
        const error = playerError();
        if (error) throw new Error("YouTube could not play this video. " + error);
        const ad = player?.matches(".ad-showing,.ad-interrupting");
        const matchesDuration = !expectedDuration || Math.abs(video?.duration - expectedDuration) < 2;
        if (video?.readyState >= 2 && !ad && matchesDuration && video.videoWidth) break;
        // An advertisement can run longer than the player startup timeout. Wait for YouTube to finish it normally.
        if (ad && video && video.currentTime !== lastAd) { lastAd = video.currentTime; deadline = Date.now() + 35000; }
        if (Date.now() >= deadline) throw new Error(ad ? "The player stopped during an advertisement." : "The video did not become available for playback recording.");
        if (Date.now() >= nextUpdate) { tell({waiting:ad ? "advertisement" : "player"}); nextUpdate = Date.now() + 3000; }
        await delay(200);
      }
      signal.throwIfAborted();
      if (!samePage() || !video || !Number.isFinite(video.duration) || video.duration <= 0) throw new Error("Playback recording needs a finished, playable video.");
      const displayed = player.closest("[video-id]")?.getAttribute("video-id");
      if (displayed && displayed !== id) throw new Error("The player opened another video.");
      const capture = video.captureStream || video.mozCaptureStream;
      const mimeType = ["video/webm;codecs=vp8,opus","video/webm;codecs=vp9,opus","video/webm"].find(t => globalThis.MediaRecorder?.isTypeSupported(t));
      if (!capture || !mimeType) throw new Error("This browser cannot record this video as WebM.");
      // Let the site's player manage seeking and buffering. Pausing the underlying media element can desynchronize it.
      if (video.paused || video.currentTime > 0.3) {
        await new Promise(resolve => { playerStarted = resolve; tell({startPlayer:true}); });
        signal.throwIfAborted();
        for (let i = 0; (video.seeking || video.paused || video.currentTime > 1) && i < 80; i++) {
          signal.throwIfAborted(); await delay(100);
        }
      }
      if (video.paused || video.seeking || video.currentTime > 1) throw new Error("The player could not start this video from the beginning.");
      const source = video.currentSrc, duration = video.duration;
      const invalid = () => !samePage() || video.mediaKeys || video.currentSrc !== source || !video.isConnected || player.matches(".ad-showing,.ad-interrupting");
      let reachedEnd = false, lastTime = video.currentTime;
      const interrupt = reason => {
        const message = playerError();
        stop(new Error((message ? "YouTube stopped playback. " + message : reason) + " The incomplete recording was discarded."));
      };
      video.addEventListener("encrypted", () => interrupt("The player switched to protected playback."), {signal});
      video.addEventListener("error", () => interrupt("The player reported a media error."), {signal});
      video.addEventListener("timeupdate", () => { if (!video.seeking) lastTime = video.currentTime; }, {signal});
      video.addEventListener("seeking", () => {
        if (Math.abs(video.currentTime - lastTime) > 2) interrupt("The player jumped to another position.");
      }, {signal});
      window.addEventListener("pagehide", () => interrupt("The player left this video."), {signal});
      signal.throwIfAborted();
      if (invalid()) throw new Error("The player could not supply unprotected video.");
      stream = capture.call(video);
      if (!stream.getVideoTracks().length) throw new Error("The player did not share a video track.");
      recorder = new MediaRecorder(stream, {mimeType});
      const metadata = {duration, width:video.videoWidth, height:video.videoHeight, hasAudio:!!stream.getAudioTracks().length};
      tell({position:0, duration});
      recorder.ondataavailable = ({data}) => {
        if (!data.size) return;
        writes = writes.then(async () => {
          for (let at = 0; at < data.size; at += 256 * 1024) {
            signal.throwIfAborted();
            const packet = await new Promise((resolve,reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result.split(",")[1]);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(data.slice(at,at + 256 * 1024));
            });
            signal.throwIfAborted();
            await new Promise(resolve => { acknowledge = resolve; tell({packet}); });
          }
        }).catch(stop);
      };
      recorder.onerror = event => stop(event.error || new Error("The browser recorder failed."));
      recorder.onstop = async () => {
        await writes;
        if (signal.aborted) return;
        if (!reachedEnd) { interrupt("The browser stopped supplying media tracks before the video ended."); return; }
        tell({done:metadata});
        stop();
      };
      video.addEventListener("ended", () => {
        reachedEnd = video.currentTime >= duration - 1;
        if (recorder.state !== "inactive") recorder.stop();
      }, {once:true,signal});
      video.addEventListener("waiting", () => { if (recorder.state === "recording") recorder.pause(); }, {signal});
      video.addEventListener("playing", () => { if (recorder.state === "paused") recorder.resume(); }, {signal});
      recorder.start(1000);
      let last = video.currentTime, moved = Date.now();
      while (!signal.aborted && !video.ended) {
        if (invalid() || playerError()) { interrupt("The player changed the video source during recording."); break; }
        if (Math.abs(video.currentTime - last) > 0.05) { last = video.currentTime; moved = Date.now(); }
        if (Date.now() - moved > 45000) throw new Error(video.paused ? "YouTube paused playback before the video finished." : "The player stopped receiving video data.");
        tell({position:video.currentTime, duration});
        await delay(2000);
      }
    }
    let started = false;
    port.onDisconnect.addListener(() => stop());
    port.onMessage.addListener(message => {
      if (message.playing) { playerStarted?.(); playerStarted = null; }
      else if (message.ack) { acknowledge?.(); acknowledge = null; }
      else if (!started && /^[\w-]{11}$/.test(message.videoId || "")) {
        started = true;
        begin(message.videoId, message.duration).catch(stop);
      }
    });
  }
  api.runtime.onConnect.addListener(connected);
})();
