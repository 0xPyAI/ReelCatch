import {youtubeInterfaceSound, youtubeMediaSource, youtubeVideoId} from "./youtube.js";
import {epornerPlaceholderId, epornerRoute, epornerWatchId} from "./eporner.js";

// X gives each encoding a different filename, but keeps the video ID in every CDN path.
export function xMediaSource(value) {
  if (typeof value === "string" && !/^https?:\/\/video\.twimg\.com[:/]/i.test(value)) return null;
  let url;
  try { url = value instanceof URL ? value : new URL(value); } catch { return null; }
  if (url.hostname !== "video.twimg.com" || url.port || url.username || url.password || !["https:", "http:"].includes(url.protocol)) return null;
  const path = /^\/(amplify_video|ext_tw_video)\/(\d+)\/(?:pu\/)?(pl|vid)\/(.+)$/i.exec(url.pathname);
  if (!path) return null;
  const playlist = path[3].toLowerCase() === "pl";
  const parts = path[4].split("/");
  if (parts.slice(0, -1).some(part => /^(?:storyboards?|thumbnails?|sprites?|i-?frames?)$/i.test(part))) return {fragment:true};
  // Even the MP4 named in EXT-X-MAP lives under two timestamps (usually 0/0).
  if (!playlist && /^(?:[\w.-]+\/)?\d+\/\d+\/(?:\d+x\d+|\d+)\/[^/]+\.(?:mp4|m4[asv])$/i.test(path[4])) return {fragment:true};
  if (!(playlist ? /\.m3u8$/i : /\.mp4$/i).test(parts.at(-1))) return null;
  // Keep the existing card ID so selection and open controls survive a newly discovered source.
  const source = {id:"x-hls/" + path[1].toLowerCase() + "/" + path[2], path:url.pathname, kind:playlist ? "hls" : "file"};
  if (parts.length === 1) return {...source, master:playlist};
  const size = /^(\d+)x(\d+)$/.exec(parts.at(-2));
  if (size) {
    return {...source, width:Number(size[1]), height:Number(size[2]), codec:parts.at(-3) || ""};
  }
  if (parts.length === 3 && /^(?:mp4a|aac|opus)$/i.test(parts[0]) && /^\d+$/.test(parts[1])) {
    return {...source, audio:true, bitrate:Number(parts[1]), codec:parts[0]};
  }
  // An unlabelled encoding still belongs to this X video, even when its path does not advertise a resolution.
  return source;
}

// Preserve identity only when a publisher's signing parameters rotate on the same resource.
export function signedResource(url) {
  const parsed = new URL(url);
  const auth = [...parsed.searchParams.keys()].filter(k => /^(?:X-Amz-.+|X-Goog-.+|Signature|Key-Pair-Id|Expires|Policy)$/i.test(k));
  if (!auth.some(k => /^(?:(?:X-Amz-|X-Goog-)?Signature)$/i.test(k))) return null;
  for (const name of auth) parsed.searchParams.delete(name);
  parsed.searchParams.sort();
  return parsed.href;
}

function sourceOrder(a, b) {
  return Number(!!b.master) - Number(!!a.master) || Number(!!a.audio) - Number(!!b.audio)
    || (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0)
    || Number(b.kind === "file") - Number(a.kind === "file");
}

function sourceFormat(source) {
  if (source.kind === "dash") return {kind:"dash",ext:"mpd",mediaType:"stream"};
  return source.kind === "file" ? {kind:"file", ext:source.ext || (source.audio ? "m4a" : "mp4"), mediaType:source.audio ? "audio" : "video"}
    : {kind:"hls", ext:"m3u8", mediaType:source.audio ? "audio" : "stream"};
}

const brightcoveClear = "https://manifest.prod.boltdns.net/manifest/v1/hls/v4/clear/";
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const brightcoveRendition = new RegExp("^([0-9]+/" + uuid + "/)" + uuid + "/([0-9]+s)/rendition\\.m3u8$", "i");

// The public clear master can issue different signatures for the player's and
// inspector's reads. Match the declared track without changing either fetch URL.
function brightcoveChildKey(url, master) {
  if (typeof url !== "string" || !url.startsWith(brightcoveClear)) return;
  const queryAt = url.indexOf("?");
  if (queryAt < 0) return;
  const path = url.slice(0,queryAt), match = brightcoveRendition.exec(path.slice(brightcoveClear.length));
  if (!match || (master && master.split("?",1)[0] !== brightcoveClear + match[1] + match[2] + "/master.m3u8")) return;
  const fields = url.slice(queryAt + 1).split("&"), tokens = fields.filter(f => f.split("=",1)[0] === "fastly_token");
  if (tokens.length !== 1 || !/^fastly_token=.+/.test(tokens[0])) return;
  return "brightcove-rendition/" + JSON.stringify([path, fields.filter(f => f !== tokens[0])]);
}

// Resolve only relationships explicitly published in this frame. Two playlists
// can claim the same rendition when they belong to the same player. Independent
// owners, or a cycle with no established root, leave the source on its own card.
function declaredOwners(rawItems, documentId) {
  const claims = new Map();
  const key = (item, url) => JSON.stringify([item.frame === "frame-0" ? documentId || item.frame : item.frame || "", url]);
  function claim(owner, url) {
    if (typeof url !== "string" || !url) return;
    const child = key(owner, url);
    if (!claims.has(child)) claims.set(child, new Set());
    claims.get(child).add(owner);
  }
  for (const item of rawItems) {
    if (item.sourceAliases?.length) claim(item, item.url);
    for (const url of item.manifestChildren || []) {
      claim(item, url);
      if (item.kind === "hls") claim(item, brightcoveChildKey(url, item.url));
    }
    for (const source of item.declaredSources || []) claim(item, source.url);
    for (const url of item.sourceAliases || []) claim(item, url);
  }
  const roots = new Map();
  if (!claims.size) return roots;
  const dependents = new Map(), remaining = new Map(), owners = new Map(), ready = [];
  for (const item of rawItems) {
    const publisher = item.vimeoId || item.instagramId || item.pornhubId || item.epornerId || item.youtubeResolved;
    const exact = claims.get(key(item, item.url));
    const variant = item.kind === "hls" && brightcoveChildKey(item.url);
    const rotated = variant && claims.get(key(item, variant));
    const parents = rotated ? new Set([...rotated, ...(exact || [])]) : exact;
    let count = 0;
    for (const parent of publisher ? [] : parents || []) {
      if (parent === item) continue;
      if (!dependents.has(parent)) dependents.set(parent, []);
      dependents.get(parent).push(item);
      count++;
    }
    if (count) remaining.set(item, count);
    else ready.push(item);
  }
  for (let i = 0; i < ready.length; i++) {
    const item = ready[i], root = owners.get(item) || item;
    roots.set(item, root);
    for (const child of dependents.get(item) || []) {
      if (!owners.has(child)) owners.set(child, root);
      else if (owners.get(child) !== root) owners.set(child, null);
      remaining.set(child, remaining.get(child) - 1);
      if (!remaining.get(child)) ready.push(child);
    }
  }
  return roots;
}

// Keep the original catalog and request URLs intact. Old card IDs also resolve after a master appears.
export function mediaCatalog(rawItems, pageUrl, documentId) {
  const groups = new Map();
  const watchId = youtubeVideoId(pageUrl), assets = new Map(), watchManifests = new Set();
  // A confirmed player in a single-video watch document owns the page's download list.
  // Ad frames and the Open Graph embed URL otherwise appear as additional videos.
  const watchPlayer = rawItems.find(i => (i.pornhubId || i.epornerId) && (i.frame === "frame-0" || (documentId && i.frame === documentId)));
  const ep = epornerWatchId(pageUrl);
  if (ep && !watchPlayer && rawItems.some(i => epornerPlaceholderId(i.url) === ep || epornerRoute(i.url,ep))) return {items:[],byId:new Map()};
  const owners = declaredOwners(rawItems, documentId);
  const sources = rawItems.map(item => ({item,yt:item.youtubeResolved && item.inlineDash && youtubeVideoId(item.url) === item.youtubeId
    ? {asset:item.youtubeId, publicId:item.youtubeId, kind:"dash", master:true, path:"dash/master"} : youtubeMediaSource(item.url)}));
  for (const {item,yt} of sources) {
    if (!yt?.asset) continue;
    if (item.youtubeId) assets.set(yt.asset, item.youtubeId);
    else if (yt.publicId && !assets.has(yt.asset)) assets.set(yt.asset, yt.publicId);
    if (watchId && (item.frame === "frame-0" || (documentId && item.frame === documentId))
        && yt.kind !== "file" && ["youtube","yt_live_broadcast"].includes(yt.service)) watchManifests.add(yt.asset);
  }
  // Some watch players give their sole first-party manifest an opaque playback ID.
  // Only associate an unlabelled family in the top document when its manifests agree on one asset.
  if (watchManifests.size === 1) {
    const [asset] = watchManifests;
    if (!assets.has(asset)) assets.set(asset,watchId);
  }
  for (const {item,yt} of sources) {
    if (youtubeInterfaceSound(item.url)) continue;
    const source = yt || xMediaSource(item.url);
    if (source?.fragment) continue;
    const youtubeId = yt && (item.youtubeId || assets.get(yt.asset) || yt.publicId);
    const owner = owners.get(item) || item;
    const id = yt ? "youtube/" + (youtubeId || yt.asset) : source?.id || owner.id || owner.url;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({item, ...source, youtubeId, width:source?.width || item.width, height:source?.height || item.height,
      audio:source?.audio || item.mediaType === "audio", bitrate:source?.bitrate || item.bitrate, ext:yt && (yt.ext || item.ext)});
  }
  const items = [], byId = new Map();
  for (const [id, members] of groups) {
    if (watchPlayer && !members.some(m => m.item === watchPlayer)) continue;
    let card = members.find(m => (m.item.id || m.item.url) === id)?.item || members[0].item;
    if (card.declaredSources?.length) {
      const hasMaster = card.pornhubId ? card.hasMaster : card.kind !== "file";
      const renditions = card.declaredSources.filter(s => !hasMaster || s.url !== card.url).slice().sort(sourceOrder);
      card = {...card, hasMaster, renditions};
      if (card.pornhubPage) {
        card.pagePreviewId = card.pornhubId;
        card.pagePreviewFrameId = card.pornhubPage.frameId;
        card.pagePreviewUrl = card.pornhubPage.origin + "/view_video.php?viewkey=" + encodeURIComponent(card.pornhubId);
      }
    }
    if (card.manifestChildren?.length || card.declaredSources?.length || card.sourceAliases?.length) {
      card = {...card};
      for (const key of ["poster","title","duration"]) card[key] ||= members.find(m => m.item[key])?.item[key];
    }
    if (members[0].path) {
      // Observations arrive newest first. Keep the current URL, including all request parameters.
      const paths = new Map();
      for (const source of members) {
        if (!paths.has(source.path) || source.item.youtubeResolved && !paths.get(source.path).item.youtubeResolved) paths.set(source.path, source);
      }
      const ordered = [...paths.values()].sort((a,b) => Number(!!b.item.youtubeResolved) - Number(!!a.item.youtubeResolved) || sourceOrder(a,b));
      const primary = ordered[0];
      const renditions = ordered.filter(source => !source.master).map(({item, path, kind, ext, width, height, audio, bitrate, codec}) => ({
        id:path, url:item.url, kind, ext, width, height, audio, bitrate, codec, language:item.language
      }));
      card = {...primary.item, ...sourceFormat(primary), id, hasMaster:!!primary.master, renditions};
      if (primary.asset) {
        card.youtubeId = primary.youtubeId;
        const embedded = members.find(m => m.item.youtubeId === primary.youtubeId && m.item.youtubeFrameId > 0);
        if (watchId && watchId === primary.youtubeId) card.pagePreviewId = watchId;
        else if (embedded) { card.pagePreviewId = primary.youtubeId; card.pagePreviewFrameId = embedded.item.youtubeFrameId; }
      }
      if (!card.height && primary.height) { card.height = primary.height; card.width = primary.width; }
      for (const key of ["title", "poster", "duration", "captions"]) {
        if (!card[key] || (key === "captions" && !card[key].length)) {
          const source = members.find(({item}) => key === "captions" ? item.captions?.length : item[key]);
          if (source) card[key] = source.item[key];
        }
      }
      if (card.pagePreviewId && !card.poster) card.poster = "https://i.ytimg.com/vi/" + card.pagePreviewId + "/hqdefault.jpg";
    }
    items.push(card);
    byId.set(id, card);
    for (const {item,asset} of members) {
      byId.set(item.id || item.url, card);
      if (asset) byId.set("youtube/" + asset, card);
    }
  }
  return {items, byId};
}

const observed = "observed/";
export function renditionChoices(card) {
  return (card.renditions || []).map(r => {
    const size = r.width && r.height ? r.width + " × " + r.height : r.height ? r.height + "p" : "Source quality";
    const format = r.kind === "file" ? (r.ext || "mp4").toUpperCase() : card.declaredSources ? r.kind.toUpperCase() : "";
    const description = r.audio ? ["Audio", r.language, r.bitrate ? Math.round(r.bitrate / 1000) + " kbps" : ""] : [size, r.codec, format];
    return {id:observed + r.id, label:description.filter(Boolean).join(" · "), width:r.width, height:r.height, bitrate:r.bitrate, audio:r.audio, language:r.language};
  });
}

export function availableQualities(card, inspected = []) {
  if (!card.renditions || (!card.renditions.length && inspected.some(q => q.id === "source"))) return inspected;
  const detected = new Map(renditionChoices(card).map(q => [q.id, q]));
  const variants = inspected.filter(q => q.id !== "source").map(q => {
    const path = q.url && ((xMediaSource(q.url) || youtubeMediaSource(q.url))?.path || card.declaredSources?.find(s => s.url === q.url)?.id);
    if (!path) return q;
    const observedId = observed + path;
    const observedChoice = detected.get(observedId);
    detected.delete(observedId);
    return {...observedChoice, ...q, observedId};
  });
  const live = inspected.some(q => q.id === "source" && q.live);
  const extra = (card.youtubeExtra || []).map(q => ({id:"youtube-hls/" + q.height, width:q.width, height:q.height, label:q.width + " × " + q.height}));
  const observedChoices = [...detected.values()].filter(q => !card.youtubeResolved || !q.height || q.audio ||
    !variants.some(v => !v.audio && v.height === q.height && v.width === q.width));
  const choices = [...variants, ...observedChoices.map(q => live ? {...q, live:true} : q), ...extra].sort(sourceOrder);
  if (!card.youtubeResolved) return choices;
  return choices.map(q => {
    if (q.audio || !q.height) return q;
    const height = Math.min(q.width || q.height, q.height);
    return {...q, label:height + "p" + (height === 2160 ? " (4K)" : "") + " · " + q.label.replace(/^\d+p · /,"")};
  });
}

export function downloadSource(card, options) {
  if (card.youtubeExtra?.length) {
    let height;
    if (options.choice.startsWith("youtube-hls/")) height = Number(options.choice.slice("youtube-hls/".length));
    else if (options.choice === "auto" && !["m4a","mp3"].includes(options.format)) {
      const all = [...(card.youtubeHeights || []), ...card.youtubeExtra.map(q => q.height)].sort((a,b) => b-a);
      height = all.find(h => !options.qualityHeight || h <= options.qualityHeight) || all.at(-1);
    }
    const track = card.youtubeExtra.find(q => q.height === height);
    if (track) {
      const {inlineDash, renditions, youtubeExtra, ...item} = card;
      return {item:{...item, kind:"hls", ext:"m3u8", url:track.url, youtubeExact:{height, width:track.width}},
        options:{...options, choice:"auto", qualityHeight:height}};
    }
  }
  if (options.choice.startsWith("youtube-hls/")) throw new Error("This YouTube quality is unavailable. Scan the video again.");
  if (!card.renditions) return {item:card, options};
  const {renditions, hasMaster, ...item} = card;
  let rendition;
  if (options.choice.startsWith(observed)) {
    rendition = renditions.find(r => observed + r.id === options.choice);
    if (!rendition) throw new Error("This quality has changed. Reopen download options to choose it again.");
  } else if (options.choice === "auto" && !hasMaster && options.qualityHeight) {
    const video = renditions.filter(r => r.height);
    rendition = video.find(r => r.height <= options.qualityHeight) || video.at(-1);
  }
  if (!rendition) return {item, options:hasMaster && options.choice === "source" ? {...options, choice:"auto"} : options};
  const {inlineDash, ...file} = item;
  if (file.url !== rendition.url) { delete file.bytes; delete file.filename; }
  return {item:{...file, ...sourceFormat(rendition), url:rendition.url, width:rendition.width, height:rendition.height}, options:{...options, choice:"auto"}};
}

export function previewSources(card) {
  const sources = [card], seen = new Set([card.url]);
  for (const rendition of card.renditions || []) {
    if (rendition.audio || seen.has(rendition.url)) continue;
    seen.add(rendition.url);
    sources.push({...sourceFormat(rendition), url:rendition.url});
  }
  // Instagram often also publishes a muxed MP4, which starts without an adaptive player.
  return card.inlineDash ? [...sources.slice(1), card] : sources;
}
