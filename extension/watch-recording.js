import {captureFile, removeCapture} from "./capture-store.js";

export async function recordWatchTab(api, tabId, videoId, signal, progress) {
  const captureId = crypto.randomUUID();
  let sink, port, bytes = 0, written = Promise.resolve(), cancel, timer;
  try {
    signal.throwIfAborted();
    sink = await (await captureFile(captureId, true)).createWritable();
    const [page] = await api.scripting.executeScript({target:{tabId,frameIds:[0]},world:"MAIN",
      func:id => {
        const player = document.querySelector("#movie_player");
        const details = (player?.getPlayerResponse?.() || window.ytInitialPlayerResponse)?.videoDetails;
        return details?.videoId === id ? {duration:Number(details.lengthSeconds), live:!!details.isLive} : null;
      }, args:[videoId]});
    if (!page?.result || page.result.live) throw new Error("The player could not identify this finished video.");
    await api.scripting.executeScript({target:{tabId,frameIds:[0]}, files:["watch-player.js"]});
    signal.throwIfAborted();
    port = api.tabs.connect(tabId,{frameId:0,name:"reelcatch-record-watch"});
    const info = await new Promise((resolve,reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, {once:true});
      const reset = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error("The playback recording stopped responding.")), 45000);
      };
      port.onDisconnect.addListener(() => reject(new Error("The video tab closed before recording finished.")));
      port.onMessage.addListener(message => {
        reset();
        if (message.error) reject(new Error(message.error));
        else if (message.startPlayer) {
          api.scripting.executeScript({target:{tabId,frameIds:[0]},world:"MAIN",args:[videoId],func:id => {
            const p = document.querySelector("#movie_player"), v = p?.querySelector("video.html5-main-video");
            if (new URL(location.href).searchParams.get("v") !== id || !v || v.mediaKeys || p.matches(".ad-showing,.ad-interrupting")) return false;
            if (v.currentTime > 0.3) {
              if (p.seekTo) p.seekTo(0,true); else v.currentTime = 0;
            }
            if (p.playVideo) p.playVideo(); else v.play().catch(() => {});
            return true;
          }}).then(([page]) => {
            if (!page?.result) throw new Error("The player changed before recording could start.");
            port.postMessage({playing:true});
          }).catch(reject);
        }
        else if (message.packet) {
          written = written.then(async () => {
            signal.throwIfAborted();
            const data = Uint8Array.from(atob(message.packet), c => c.charCodeAt(0));
            await sink.write(data);
            bytes += data.byteLength;
            port.postMessage({ack:true});
          });
          written.catch(reject);
        } else if (message.done) resolve(message.done);
        else if (message.waiting) progress(0,0,message.waiting);
        else if (Number.isFinite(message.position)) progress(message.position, message.duration);
      });
      reset();
      port.postMessage({videoId, duration:page.result.duration});
    });
    await written;
    signal.throwIfAborted();
    if (!bytes) throw new Error("The player produced an empty recording.");
    await sink.close();
    return {kind:"capture", captureId, playback:true, mediaType:"video", ext:"webm", ...info};
  } catch (error) {
    await written.catch(() => {});
    await sink?.abort().catch(() => {});
    await removeCapture(captureId).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort",cancel);
    port?.disconnect();
  }
}
