import {extensionApi} from "./platform.js";
import {handleMedia} from "./media-engine.js";

const api = extensionApi();
async function publish(event) {
  const reply = await api.runtime.sendMessage(event);
  if (!reply?.ok) throw new Error(reply?.error || "The download queue is unavailable.");
}

api.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "engine" || sender.id !== api.runtime.id || sender.tab) return false;
  handleMedia(message, publish).then(data => respond({ok:true, data}), error => respond({ok:false, error:error.message}));
  return true;
});
