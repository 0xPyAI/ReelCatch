// X names the master and each rendition differently, but puts the same video ID in their paths.
function xPlaylist(item) {
  if (item.kind !== "hls") return null;
  let url;
  try { url = new URL(item.url); } catch { return null; }
  if (url.hostname !== "video.twimg.com" || url.port || url.username || url.password || !["https:", "http:"].includes(url.protocol)) return null;
  const path = /^\/(amplify_video|ext_tw_video)\/(\d+)\/(?:pu\/)?pl\/(.+\.m3u8)$/.exec(url.pathname);
  if (!path) return null;
  const id = "x-hls/" + path[1] + "/" + path[2];
  const parts = path[3].split("/");
  if (parts.length === 1) return {id, master:true, path:url.pathname};
  const size = /^(\d+)x(\d+)$/.exec(parts.at(-2));
  if (size && (parts.length === 2 || (parts.length === 3 && /^(?:avc1|h264|hvc1|hev1|hevc|vp9|vp09|av1|av01)$/i.test(parts[0])))) {
    return {id, path:url.pathname, width:Number(size[1]), height:Number(size[2]), codec:parts.at(-3) || ""};
  }
  if (parts.length === 3 && /^(?:mp4a|aac|opus)$/i.test(parts[0]) && /^\d+$/.test(parts[1])) {
    return {id, path:url.pathname, audio:true, bitrate:Number(parts[1]), codec:parts[0]};
  }
  return null;
}

function sourceOrder(a, b) {
  return Number(!!b.master) - Number(!!a.master) || Number(!!a.audio) - Number(!!b.audio)
    || (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0);
}

// Keep the original catalog and request URLs intact. Old card IDs also resolve after a master appears.
export function mediaCatalog(rawItems) {
  const groups = new Map();
  for (const item of rawItems) {
    const source = xPlaylist(item);
    const id = source?.id || item.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({item, ...source});
  }
  const items = [], byId = new Map();
  for (const [id, members] of groups) {
    let card = members[0].item;
    if (members[0].path) {
      // Observations arrive newest first. Keep the current URL, including all request parameters.
      const paths = new Map();
      for (const source of members) if (!paths.has(source.path)) paths.set(source.path, source);
      const ordered = [...paths.values()].sort(sourceOrder);
      const primary = ordered[0];
      const renditions = ordered.filter(source => !source.master).map(({item, path, width, height, audio, bitrate, codec}) => ({
        id:path, url:item.url, width, height, audio, bitrate, codec
      }));
      card = {...primary.item, id, hasMaster:!!primary.master, renditions};
      if (!card.height && primary.height) { card.height = primary.height; card.width = primary.width; }
      for (const key of ["title", "poster", "duration", "captions"]) {
        if (!card[key] || (key === "captions" && !card[key].length)) {
          const source = members.find(({item}) => key === "captions" ? item.captions?.length : item[key]);
          if (source) card[key] = source.item[key];
        }
      }
    }
    items.push(card);
    byId.set(id, card);
    for (const {item} of members) byId.set(item.id, card);
  }
  return {items, byId};
}

const observed = "observed/";
export function renditionChoices(card) {
  return (card.renditions || []).map(r => {
    const description = r.audio ? ["Audio", r.bitrate ? Math.round(r.bitrate / 1000) + " kbps" : ""] : [r.width + " × " + r.height, r.codec];
    return {id:observed + r.id, label:description.filter(Boolean).join(" · ")};
  });
}

export function downloadSource(card, options) {
  if (!card.renditions) return {item:card, options};
  const {renditions, hasMaster, ...item} = card;
  let rendition;
  if (options.choice.startsWith(observed)) {
    rendition = renditions.find(r => observed + r.id === options.choice);
    if (!rendition) throw new Error("This quality has changed. Reopen download options to choose it again.");
  } else if (!hasMaster && options.qualityHeight) {
    const video = renditions.filter(r => r.height);
    rendition = video.find(r => r.height <= options.qualityHeight) || video.at(-1);
  }
  if (!rendition) return {item, options:hasMaster && options.choice === "source" ? {...options, choice:"auto"} : options};
  return {item:{...item, url:rendition.url, width:rendition.width, height:rendition.height}, options:{...options, choice:"auto"}};
}
