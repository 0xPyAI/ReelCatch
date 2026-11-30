import {extensionApi} from "./platform.js";
import {captureFile, removeCapture} from "./capture-store.js";

const api = extensionApi();
const $ = id => document.getElementById(id);
let stream, recorder, fileId, sink, writes, writeError, started, timer, pending;
let stage = "idle";

function view(next, message) {
  stage = next;
  $("status").textContent = message;
  $("choose").hidden = next !== "idle";
  $("audio-choice").hidden = next !== "idle";
  $("start").hidden = next !== "preview";
  $("finish").hidden = next !== "recording";
  $("discard").hidden = !["preview","pending"].includes(next);
  $("discard").textContent = next === "preview" ? "Cancel sharing" : "Discard recording";
  $("retry").hidden = next !== "pending";
  $("monitor").hidden = !["preview","starting","recording"].includes(next);
  $("audio").hidden = $("monitor").hidden;
  $("clock").hidden = next !== "recording";
  $("name").disabled = !["idle","preview","pending"].includes(next);
}

function endSharing() {
  const current = stream;
  stream = null;
  for (const track of current?.getTracks() || []) track.stop();
  $("monitor").srcObject = null;
}

function actualAudio() {
  return stream?.getAudioTracks().some(track => track.readyState === "live" && track.enabled) || false;
}

function audioStatus() {
  $("audio").textContent = actualAudio() ? "Shared audio is available." : "Video only. The browser supplied no shared audio.";
}

function stopRecording() {
  if (recorder?.state === "recording") {
    view("finishing", "Finishing the recording…");
    recorder.stop();
  }
}

$("choose").onclick = async () => {
  view("choosing", "Choose a source in the browser’s sharing dialog.");
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({video:true, audio:$("want-audio").checked, selfBrowserSurface:"exclude"});
    const [video] = stream.getVideoTracks();
    if (!video) throw new Error("The browser supplied no video track.");
    video.addEventListener("ended", () => {
      if (stage === "recording") stopRecording();
      else if (stage === "preview") { endSharing(); view("idle","Sharing ended. Choose a source to record."); }
    });
    for (const audio of stream.getAudioTracks()) audio.addEventListener("ended", audioStatus);
    $("monitor").srcObject = stream;
    audioStatus();
    view("preview", "Check the preview, then start the recording.");
  } catch (error) {
    endSharing();
    view("idle", error.name === "NotAllowedError" ? "Sharing was canceled or the browser denied access." : error.message);
  }
};

async function saveRecording() {
  view("saving","Adding the recording to Downloads…");
  try {
    const reply = await api.runtime.sendMessage({type:"SAVE_CAPTURE", ...pending, name:$("name").value});
    if (!reply?.ok) throw new Error(reply?.error || "The download queue is unavailable.");
    fileId = null; pending = null;
    view("idle","Recording queued. Open Downloads in ReelCatch to see the file check.");
  } catch (error) { view("pending",error.message + " You can try saving this recording again."); }
}

async function finished() {
  const duration = (performance.now() - started) / 1000;
  clearInterval(timer);
  endSharing();
  view("finishing","Finishing the recording…");
  const ext = /mp4/i.test(recorder.mimeType) ? "mp4" : "webm";
  try {
    await writes;
    if (writeError) throw writeError;
    await sink.close();
    const file = await (await captureFile(fileId)).getFile();
    if (!file.size) throw new Error("The browser returned an empty recording.");
    pending = {...pending, captureId:fileId, duration, ext};
    await saveRecording();
  } catch (error) {
    await sink?.abort().catch(() => {});
    await removeCapture(fileId).catch(() => {});
    fileId = null; pending = null;
    view("idle", "Recording could not be saved. " + error.message);
  } finally { recorder = null; sink = null; }
}

$("start").onclick = async () => {
  view("starting","Starting the recorder…");
  try {
    const [video] = stream.getVideoTracks();
    fileId = crypto.randomUUID();
    sink = await (await captureFile(fileId,true)).createWritable();
    if (video.readyState === "ended") throw new Error("Sharing ended before recording started.");
    const hasAudio = actualAudio();
    const codecs = ["vp8","vp9"].map(codec => "video/webm;codecs=" + codec + (hasAudio ? ",opus" : ""));
    const mimeType = [...codecs,"video/webm","video/mp4"].find(type => MediaRecorder.isTypeSupported(type));
    recorder = new MediaRecorder(stream, mimeType ? {mimeType} : {});
    const {width, height} = video.getSettings();
    pending = {width,height,hasAudio};
    writes = Promise.resolve(); writeError = null;
    recorder.ondataavailable = ({data}) => {
      if (!data.size) return;
      writes = writes.then(() => !writeError && sink.write(data)).catch(error => { writeError = error; stopRecording(); });
    };
    recorder.onerror = event => { writeError = event.error || new Error("The browser recorder failed."); stopRecording(); };
    recorder.onstop = finished;
    recorder.start(1000);
    started = performance.now();
    const tick = () => {
      const s = Math.floor((performance.now() - started) / 1000);
      $("clock").textContent = "Recording " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2,"0");
    };
    tick(); timer = setInterval(tick,1000);
    view("recording","Recording. Keep this recorder tab open.");
  } catch (error) {
    await sink?.abort().catch(() => {});
    if (fileId) await removeCapture(fileId).catch(() => {});
    sink = null; fileId = null; pending = null; recorder = null;
    endSharing(); view("idle",error.message);
  }
};

$("finish").onclick = stopRecording;
$("retry").onclick = saveRecording;
$("discard").onclick = async () => {
  endSharing();
  if (fileId) await removeCapture(fileId).catch(() => {});
  fileId = null; pending = null;
  view("idle","Choose a tab or window to record.");
};
window.addEventListener("beforeunload", event => {
  if (["starting","recording","finishing","pending","saving"].includes(stage)) { event.preventDefault(); event.returnValue = true; }
});
window.addEventListener("pagehide", endSharing);
$("name").value = "Recording " + new Date().toLocaleDateString("sv-SE") + " " + new Date().toTimeString().slice(0,8).replaceAll(":","-");
if (!navigator.mediaDevices?.getDisplayMedia || !globalThis.MediaRecorder || !navigator.storage?.getDirectory) {
  view("unavailable","This browser does not offer display recording and local file storage in this window.");
}
