import {youtubeMediaSource} from "./youtube.js";
import {classifyMedia} from "./discovery.js";

const host = "org.reelcatch.youtube";

const positive = n => Number.isSafeInteger(n) && n > 0;

function streamTrack(row, id) {
  if (typeof row?.url !== "string" || row.url.length > 16384 || /[\u0000-\u0020\u007f]/.test(row.url) ||
      !row.url.startsWith("https://") || !positive(row.itag) || typeof row.mime !== "string" || row.mime.length > 160) return null;
  const source = youtubeMediaSource(row.url);
  if (source?.kind !== "file" || (source.publicId && source.publicId !== id)) return null;
  const url = new URL(row.url);
  if (url.pathname !== "/videoplayback" || url.hash || ["range","sq","bytestart","byteend","s"].some(key => url.searchParams.has(key)) ||
      ["sabr","ump"].some(key => url.searchParams.has(key) && url.searchParams.get(key) !== "0") ||
      Number(url.searchParams.get("itag")) !== row.itag || /live|sabr|ump/i.test(url.searchParams.get("source") || "")) return null;
  const type = /^(video|audio)\/(mp4|webm)\s*;\s*codecs\s*=\s*"([a-z0-9][\w.-]{0,100})"\s*$/i.exec(row.mime || "");
  if (!type) return null;
  const kind = type[1].toLowerCase(), mime = kind + "/" + type[2].toLowerCase(), codec = type[3];
  const urlMime = url.searchParams.get("mime")?.split(";")[0].toLowerCase();
  if (urlMime && urlMime !== mime) return null;
  if (kind === "video" && (!positive(row.width) || !positive(row.height) || row.width > 32768 || row.height > 32768)) return null;
  const querySize = Number(url.searchParams.get("clen"));
  if (positive(querySize) && positive(row.size) && querySize !== row.size) return null;
  const size = positive(row.size) ? row.size : positive(querySize) ? querySize : 0;
  let language = "und";
  if (kind === "audio") {
    const declared = row.language || url.searchParams.get("lang");
    if (typeof declared === "string" && declared.length <= 48) {
      try { language = new Intl.Locale(declared).baseName; } catch { /* No usable language tag. */ }
    }
  }
  return {kind,mime,codec,url:row.url,itag:row.itag,width:row.width,height:row.height,
    fps:Number.isFinite(row.fps) && row.fps > 0 && row.fps <= 240 ? row.fps : 0,
    bitrate:row.bitrate, size, duration:row.duration, language, main:kind === "audio" && row.defaultAudio === true,
    label:typeof row.label === "string" ? row.label.slice(0,100) : ""};
}

function xml(value) {
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
}

function representation(track, duration) {
  const bandwidth = positive(track.bitrate) ? track.bitrate : Math.round(8 * track.size / duration);
  if (!positive(bandwidth)) return "";
  const attrs = track.kind === "audio" ? "" : ' width="' + track.width + '" height="' + track.height + '"' +
    (track.fps ? ' frameRate="' + track.fps + '"' : "");
  const id = track.kind === "audio" ? track.itag + "-" + track.language + (track.main ? "-main" : "") : track.itag;
  const pieces = ['<Representation id="' + xml(id) + '" mimeType="' + track.mime + '" codecs="' + xml(track.codec) +
    '" bandwidth="' + bandwidth + '"' + attrs + '><BaseURL>' + xml(track.url) + '</BaseURL>'];
  if (track.size) {
    // Bound the descriptor size for large files. Each range covers consecutive bytes of the published resource.
    const mib = 1024 * 1024, chunk = mib * Math.max(8, Math.ceil(track.size / (128 * mib)));
    pieces.push("<SegmentList>");
    for (let start = 0; start < track.size; start += chunk) {
      pieces.push('<SegmentURL mediaRange="' + start + "-" + Math.min(start + chunk - 1, track.size - 1) + '"/>');
    }
    pieces.push("</SegmentList>");
  }
  pieces.push("</Representation>");
  return pieces.join("");
}

// Only builds a local MPD from this player's complete direct resources. No URLs are requested or rewritten here.
export function publishedYoutubeDashItem(page, id) {
  const data = page?.adaptive;
  if (!/^[\w-]{11}$/.test(id) || data?.id !== id || !Array.isArray(data.tracks) || !Array.isArray(page.items)) return null;
  const master = page.items.some(item => {
    if (typeof item?.url !== "string" || !item.url.startsWith("https://")) return false;
    const source = youtubeMediaSource(item.url);
    return source?.master && (!source.publicId || source.publicId === id);
  });
  if (master) return null;
  const valid = data.tracks.slice(0,192).map(track => streamTrack(track,id)).filter(Boolean);
  const seconds = Number(data.duration) || Math.max(0, ...valid.map(t => Number.isFinite(t.duration) ? t.duration : 0));
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 31 * 86400) return null;
  const groups = new Map();
  let video = false, audio = false, originalLanguage;
  for (const track of valid) {
    const key = [track.kind,track.mime,track.language,track.main].join("/");
    let group = groups.get(key);
    if (group?.reps.has(track.itag)) continue;
    const rep = representation(track, seconds);
    if (!rep) continue;
    if (!group) { group = {track,reps:new Map()}; groups.set(key,group); }
    group.reps.set(track.itag,rep);
    if (track.kind === "video") video = true;
    else {
      audio = true;
      if (track.main && track.language !== "und") originalLanguage ||= track.language;
    }
  }
  if (!video || !audio) return null;
  const blocks = [];
  for (const [index, {track,reps}] of [...groups.values()].entries()) {
    const lang = track.kind === "audio" ? ' lang="' + xml(track.language) + '"' : "";
    blocks.push('<AdaptationSet id="' + (index+1) + '" contentType="' + track.kind + '"' + lang + ">",
      track.main ? '<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>' : "",
      track.label ? "<Label>" + xml(track.label) + "</Label>" : "", ...reps.values(), "</AdaptationSet>");
  }
  const inlineDash = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:full:2011" minBufferTime="PT1S" type="static" mediaPresentationDuration="PT' + seconds +
    'S"><Period>' + blocks.join("") + "</Period></MPD>";
  if (inlineDash.length > 960000) return null;
  return {youtubeId:id,youtubeResolved:true,youtubePageTracks:true,title:String(data.title || "").slice(0,240),duration:seconds,
    poster:typeof data.poster === "string" ? data.poster.slice(0,16384) : undefined, originalLanguage,
    url:"https://www.youtube.com/watch?v=" + id, inlineDash, kind:"dash",ext:"mpd",mediaType:"stream"};
}

// Watch tabs and playlist entries must interpret the same player response identically.
export function youtubePlaybackItems(page, videoId) {
  const items = (page?.items || []).filter(item => youtubeMediaSource(item.url)?.asset)
    .map(item => ({...item, ...classifyMedia(item.url, item.mime), youtubeId:videoId}));
  const paired = publishedYoutubeDashItem(page, videoId);
  if (paired) items.push(paired);
  return items;
}

export function resolvedYoutubeItem(data, videoId) {
  if (data?.error) throw new Error(data.error);
  if (data?.id !== videoId) throw new Error("The helper returned a different YouTube video.");
  const item = {youtubeId:videoId, youtubeResolved:true, title:data.title, duration:data.duration, originalLanguage:data.language};
  if (Array.isArray(data.extra) && Array.isArray(data.primaryHeights)) {
    item.youtubeExtra = data.extra.filter(q => {
      const source = youtubeMediaSource(q?.url);
      return source?.kind === "hls" && source.master && Number.isInteger(q.height) && q.height > 0 && Number.isInteger(q.width) && q.width > 0;
    });
    item.youtubeHeights = data.primaryHeights.filter(h => Number.isInteger(h) && h > 0);
  }
  const source = youtubeMediaSource(data.master);
  if (source?.kind === "hls" && source.master && data.master.startsWith("https://")) {
    return {...item, url:data.master, kind:"hls", ext:"m3u8", mediaType:"stream"};
  }
  if (typeof data.dash === "string" && data.dash.startsWith("<MPD ") && data.dash.length <= 960000) {
    return {...item, url:"https://www.youtube.com/watch?v=" + videoId, inlineDash:data.dash, kind:"dash", ext:"mpd", mediaType:"stream"};
  }
  throw new Error("YouTube returned no downloadable qualities.");
}

// Native messaging resolves the first-party addresses. The browser download engine transfers and combines the tracks.
export function youtubeDownloadResolver(api) {
  const pending = new Map();
  return function resolve(videoId) {
    if (!/^[\w-]{11}$/.test(videoId)) return Promise.reject(new Error("Invalid YouTube video ID."));
    if (!pending.has(videoId)) {
      const request = api.runtime.sendNativeMessage(host, {videoId}).then(data => resolvedYoutubeItem(data, videoId))
        .finally(() => pending.delete(videoId));
      pending.set(videoId, request);
    }
    return pending.get(videoId);
  };
}
