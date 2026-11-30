import {defaultTitle} from "./preferences.js";

export async function audioMetadata(item, name, fetchMedia, signal) {
  const tags = {title:name || defaultTitle(item)};
  if (!item.poster) return {tags};
  try {
    const res = await fetchMedia(item.poster, {signal:AbortSignal.any([signal, AbortSignal.timeout(6000)])});
    const reader = res.body?.getReader(), parts = [];
    let size = 0;
    try {
      if (!res.ok || !reader) throw new Error();
      for (;;) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 8 * 1024 * 1024) throw new Error();
        parts.push(value);
      }
    } finally { await reader?.cancel().catch(() => {}); }
    const data = new Uint8Array(await new Blob(parts).arrayBuffer());
    const mimeType = data[0] === 255 && data[1] === 216 && data[2] === 255 ? "image/jpeg"
      : data[0] === 137 && data[1] === 80 && data[2] === 78 && data[3] === 71 ? "image/png" : "";
    if (!mimeType) throw new Error();
    tags.images = [{data, mimeType, kind:"coverFront"}];
    return {tags};
  } catch {
    signal.throwIfAborted();
    return {tags,warning:"The title was saved. The cover image was unavailable or in an unsupported format."};
  }
}
