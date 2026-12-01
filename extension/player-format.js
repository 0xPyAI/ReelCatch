import {classifyMedia} from "./discovery.js";
import {mediaRequest} from "./media-request.js";

// Confirm an observed player source or playlist from its header, even when Range is ignored.
export async function identifyPlayingMedia(url, type, signal, fetchMedia = mediaRequest()) {
  if (!["audio","video","manifest"].includes(type) || !classifyMedia(url, "video/mp4")) return null;
  const response = await fetchMedia(url, {headers:{Range:"bytes=0-511"}, signal, redirect:"error"});
  if (!response.body) return null;
  const reader = response.body.getReader();
  try {
    if (![200,206].includes(response.status)) return null;
    if (response.status === 206 && !/^bytes 0-\d+\/(?:\d+|\*)$/i.test(response.headers.get("content-range") || "")) return null;
    const mime = (response.headers.get("content-type") || "").split(";",1)[0].trim().toLowerCase();
    const declared = classifyMedia(url, mime);
    if (declared && type !== "manifest") return declared;
    if (declared?.kind === "file" || (!declared && mime && !/^(?:application\/(?:octet-stream|download|x-download|force-download|xml)|binary\/octet-stream|text\/(?:plain|xml))$/.test(mime))) return null;
    const prefix = new Uint8Array(512);
    let used = 0;
    while (used < prefix.length) {
      const {done,value} = await reader.read();
      if (done) break;
      const part = value.subarray(0, prefix.length - used);
      prefix.set(part, used);
      used += part.length;
    }
    const text = new TextDecoder("latin1").decode(prefix.subarray(0,used));
    const header = text.slice(prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ? 3 : 0).trimStart();
    let format;
    if (/^#EXTM3U(?:\s|$)/.test(header) && (type !== "manifest" || /^#EXT-X-[A-Z-]+[:\r\n]/m.test(header))) format = "application/vnd.apple.mpegurl";
    else if (/^(?:(?:<\?xml[^>]*>|<!--[\s\S]*?-->)\s*)*<MPD(?:\s|>)/.test(header)) format = "application/dash+xml";
    else if (type === "manifest") return null;
    else if (text.slice(4,8) === "ftyp" && used >= 12) {
      format = text.slice(8,12) === "qt  " ? "video/quicktime" : type + "/mp4";
    } else if (prefix[0] === 0x1a && prefix[1] === 0x45 && prefix[2] === 0xdf && prefix[3] === 0xa3) {
      if (text.includes("webm")) format = type + "/webm";
      else if (text.includes("matroska")) format = type + "/x-matroska";
    } else if (text.startsWith("OggS")) format = type + "/ogg";
    else if (text.startsWith("RIFF") && text.slice(8,12) === "WAVE") format = "audio/wav";
    else if (text.startsWith("fLaC")) format = "audio/flac";
    else if (type === "audio" && text.startsWith("ID3")) format = "audio/mpeg";
    return format ? classifyMedia(url, format) : null;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
