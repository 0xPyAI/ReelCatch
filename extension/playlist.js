import {classifyMedia} from "./discovery.js";
import {mediaCatalog} from "./catalog.js";
import {publishedYoutubeMedia, youtubeMediaSource, youtubeVideoId} from "./youtube.js";
import {youtubePlaylistEntries, youtubePlaylistId} from "./youtube-playlist.js";

function address(value, base) {
  try {
    const url = new URL(value, base);
    if (!["https:","http:"].includes(url.protocol) || url.username || url.password) return "";
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

async function readText(response) {
  const reader = response.body?.getReader();
  try {
    if (!response.ok || !reader) throw new Error("The site returned HTTP " + response.status + ".");
    const parts = [];
    let size = 0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8 * 1024 * 1024) throw new Error("The playlist document is too large to read.");
      parts.push(value);
    }
    return new Blob(parts).text();
  } finally { await reader?.cancel().catch(() => {}); }
}

export function parsePlaylist(text, base) {
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.some(line => /^#EXT-X-/i.test(line))) {
    if (!base) throw new Error("Paste the HLS playlist URL so ReelCatch can resolve its media parts.");
    return [{url:base, kind:"hls", title:"HLS stream"}];
  }
  const result = new Map();
  function entry(value, title) {
    const url = address(value, base);
    if (!url || result.has(url)) return;
    result.set(url, {url, title:title || "", kind:youtubeVideoId(url) ? "watch" : classifyMedia(url)?.kind || "probe"});
  }
  if (/^\[playlist\]$/i.test(lines[0])) {
    const files = new Map(), names = new Map();
    for (const line of lines) {
      const match = /^(File|Title)(\d+)=(.*)$/i.exec(line);
      if (match) (match[1].toLowerCase() === "file" ? files : names).set(Number(match[2]), match[3].trim());
    }
    for (const [i, url] of [...files].sort(([a],[b]) => a - b)) entry(url, names.get(i));
  } else {
    if (lines[0]?.startsWith("<")) throw new Error("Use a direct M3U or PLS playlist, or select entries from the current page.");
    let title = "";
    for (const line of lines) {
      if (/^#EXTINF:/i.test(line)) { title = line.replace(/^[^,]*(?:,|$)/, ""); continue; }
      if (!line.startsWith("#")) { entry(line, title); title = ""; }
    }
  }
  if (!result.size) throw new Error("No playable entries were found. Relative links need the original playlist URL.");
  return [...result.values()];
}

export async function importPlaylist(value, fetchMedia) {
  const text = String(value || "").trim();
  if (!text) throw new Error("Enter a playlist URL or paste its entries.");
  if (!/\s/.test(text) && address(text)) {
    const url = address(text), direct = classifyMedia(url);
    const listId = youtubePlaylistId(url);
    if (listId) {
      const page = "https://www.youtube.com/playlist?list=" + listId;
      const response = await fetchMedia(page, {signal:AbortSignal.timeout(15000)});
      if (response.url && youtubePlaylistId(response.url) !== listId) {
        await response.body?.cancel();
        throw new Error("Open this playlist in YouTube, then choose Playlist in ReelCatch.");
      }
      const result = youtubePlaylistEntries(listId, initialData(await readText(response), "ytInitialData"));
      if (!result.entries.length) throw new Error(result.error || "No playlist videos were visible. Open this playlist in YouTube and try again.");
      return result;
    }
    if ((direct && direct.kind !== "hls") || youtubeVideoId(url)) return parsePlaylist(url);
    const res = await fetchMedia(url, {signal:AbortSignal.timeout(15000)});
    return parsePlaylist(await readText(res), res.url || url);
  }
  return parsePlaylist(text);
}

// Parse the site's JSON without executing the page's scripts.
function initialData(html, name) {
  const assignment = name === "ytInitialData"
    ? /(?:\bvar\s+ytInitialData|window\[["']ytInitialData["']\]|window\.ytInitialData)\s*=\s*(?=\{)/
    : /(?:\bvar\s+ytInitialPlayerResponse|window\[["']ytInitialPlayerResponse["']\]|window\.ytInitialPlayerResponse)\s*=\s*(?=\{)/;
  const match = assignment.exec(html);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 0, quoted = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (quoted && c === "\\") { i++; continue; }
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === "{") depth++;
    else if (!quoted && c === "}" && --depth === 0) {
      try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

export function playerResponse(html) { return initialData(html, "ytInitialPlayerResponse"); }

export async function playlistItem(entry, fetchMedia, signal, resolveYoutube) {
  const url = address(entry.url);
  if (!url) throw new Error("This entry has an invalid URL.");
  const videoId = youtubeVideoId(url);
  if (videoId) {
    if (resolveYoutube) {
      try {
        const item = await resolveYoutube(videoId);
        signal?.throwIfAborted();
        return mediaCatalog([{...item, id:item.url}], url).items[0];
      } catch { signal?.throwIfAborted(); }
    }
    const timeout = AbortSignal.timeout(15000);
    const response = playerResponse(await readText(await fetchMedia(url, {signal:signal ? AbortSignal.any([signal, timeout]) : timeout})));
    const media = response ? publishedYoutubeMedia(videoId, response) : [];
    const items = media.filter(item => youtubeMediaSource(item.url)?.asset).map(item => ({
      ...item, ...classifyMedia(item.url, item.mime), id:item.url, youtubeId:videoId}));
    const card = mediaCatalog(items, url).items.find(item => item.youtubeId === videoId);
    if (!card) {
      const reason = response?.playabilityStatus;
      if (reason?.status && reason.status !== "OK" && reason.reason) throw new Error(String(reason.reason).slice(0,300));
      const error = new Error("YouTube did not publish a downloadable source for this video. Open its Source page to play it.");
      error.playerOnly = true;
      throw error;
    }
    return card;
  }
  let format = classifyMedia(url, entry.kind === "hls" ? "application/vnd.apple.mpegurl" : "");
  if (!format) {
    const res = await fetchMedia(url, {headers:{Range:"bytes=0-0"}, signal:AbortSignal.timeout(12000)});
    await res.body?.cancel();
    if (res.ok) format = classifyMedia(res.url || url, res.headers.get("content-type"));
  }
  if (!format) throw new Error("The entry did not identify a supported media file or stream.");
  return {id:url, url, ...format, title:String(entry.title || "").slice(0,240)};
}
