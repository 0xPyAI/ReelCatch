const videoId = /^[\w-]{11}$/;
const playerHost = /^(?:(?:www|m|music)\.)?youtube\.com$/i;

export function youtubeVideoId(value) {
  let url;
  try { url = new URL(value); } catch { return ""; }
  const privacyEmbed = /^(?:www\.)?youtube-nocookie\.com$/i.test(url.hostname) && url.pathname.startsWith("/embed/");
  if (url.protocol !== "https:" || url.username || url.password || url.port || !(playerHost.test(url.hostname) || privacyEmbed)) return "";
  const id = url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:shorts|live|embed)\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
  return videoId.test(id || "") ? id : "";
}

export function youtubeInterfaceSound(value) {
  if (typeof value === "string" && !value.includes("/s/search/audio/")) return false;
  let url;
  try { url = value instanceof URL ? value : new URL(value); } catch { return false; }
  return playerHost.test(url.hostname) && /^\/s\/search\/audio\/(?:open|no_input|failure|success)\.mp3$/.test(url.pathname);
}

export function youtubeMediaSource(value) {
  if (typeof value === "string" && !/^https?:\/\/(?:[\w-]+\.)*googlevideo\.com\//i.test(value)) return null;
  let u;
  try { u = value instanceof URL ? value : new URL(value); } catch { return null; }
  if (!/(?:^|\.)googlevideo\.com$/i.test(u.hostname) || u.port || u.username || u.password || !/^https?:$/.test(u.protocol)) return null;
  const manifest = /^\/api\/manifest\/(hls_variant|hls_playlist|dash)(?:\/|$)/.exec(u.pathname);
  const direct = /^\/videoplayback(?:\/|$)/.test(u.pathname);
  if (!manifest && !direct) return null;
  const parts = u.pathname.split("/");
  function field(name) {
    const i = parts.indexOf(name, direct ? 2 : 4);
    try { return u.searchParams.get(name) || (i < 0 ? "" : decodeURIComponent(parts[i+1] || "")); } catch { return ""; }
  }
  if (direct && (field("range") || field("sq") || ["sabr","ump"].some(key => field(key) === "1")
      || /^\/(?:.*\/)?(?:seg|init)\.(?:ts|mp4|m4s)$/i.test(u.pathname))) return {fragment:true};
  const asset = field("id"), itag = field("itag"), mime = field("mime");
  if (!/^[\w.-]{1,200}$/.test(asset) || (direct && !/^\d+$/.test(itag))) return null;
  const base = asset.replace(/\.\d+$/, "");
  const publicId = /^[a-f0-9]{16}$/i.test(base)
    ? btoa(String.fromCharCode(...base.match(/../g).map(n => parseInt(n,16)))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "")
    : videoId.test(base) ? base : "";
  const kind = direct ? "file" : manifest[1] === "dash" ? "dash" : "hls";
  const master = !!manifest && manifest[1] !== "hls_playlist";
  const audio = mime.startsWith("audio/");
  const ext = direct && mime ? (mime.includes("webm") ? (audio ? "weba" : "webm") : audio ? "m4a" : "mp4") : undefined;
  const track = field("xtags") || field("lang");
  return {asset, publicId, kind, master, audio, ext, service:field("source"), path:[kind, master ? "master" : itag || "source", track].filter(Boolean).join("/")};
}

// Executed in the watch page. Read complete media URLs that its current player already publishes.
export function publishedYoutubeMedia(expectedId, supplied) {
  const player = supplied ? null : document.querySelector("#movie_player");
  const response = supplied || player?.getPlayerResponse?.() || window.ytInitialPlayerResponse;
  const video = response?.videoDetails, data = response?.streamingData;
  if (!video || video.videoId !== expectedId || !data || response.playabilityStatus?.status !== "OK" || player?.classList.contains("ad-showing")) return [];
  const items = [];
  function add(url, mime, fields = {}) {
    if (typeof url !== "string" || !/^https:\/\/(?:[\w-]+\.)*googlevideo\.com\//i.test(url)) return;
    items.push({url, mime, title:video.title, duration:Number(video.lengthSeconds),
      poster:video.thumbnail?.thumbnails?.at(-1)?.url, ...fields});
  }
  add(data.hlsManifestUrl, "application/vnd.apple.mpegurl");
  add(data.dashManifestUrl, "application/dash+xml");
  for (const f of [...(data.formats || []), ...(data.adaptiveFormats || []).filter(f => f.mimeType?.startsWith("audio/"))]) {
    if (f.drmFamilies?.length || f.licenseInfos?.length) continue;
    add(f.url, f.mimeType, {width:f.width, height:f.height, bitrate:f.bitrate, language:f.audioTrack?.id?.split(".")[0]});
  }
  return items;
}
