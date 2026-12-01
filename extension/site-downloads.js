import {classifyMedia} from "./discovery.js";
import {signedResource} from "./catalog.js";

export function publicResolverPage(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.href.length > 8192 ||
        !/\.(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/i.test(url.hostname) ||
        /\.(?:localhost|local|internal|test|invalid|onion|home\.arpa)$/i.test(url.hostname)) return "";
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

// Published permalinks omit tracking parameters. Keep the identifiers that can select another clip or part.
export function samePublishedPage(permalink, page) {
  if (!permalink || !page) return false;
  if (permalink === page) return true;
  const published = new URL(permalink), current = new URL(page);
  if (published.origin !== current.origin || published.pathname.replace(/\/$/,"") !== current.pathname.replace(/\/$/,"")) return false;
  const keys = new Set([...published.searchParams.keys(),"v","id","story_fbid","p","clip","oid"]);
  return [...keys].every(key => JSON.stringify(published.searchParams.getAll(key)) === JSON.stringify(current.searchParams.getAll(key)));
}

// An automatic lookup runs on a video page, never on a feed full of unrelated posts.
// Scan again can additionally use any site-specific extractor installed with yt-dlp.
export function knownVideoPage(page) {
  const {hostname, pathname, searchParams} = new URL(page);
  if (/(^|\.)facebook\.com$/.test(hostname)) return /^\/(?:reel|watch\/live|[^/]+\/videos)\//.test(pathname) || /^\/watch\/?$/.test(pathname) && searchParams.has("v");
  if (/(^|\.)threads\.(?:com|net)$/.test(hostname)) return /\/post\/[\w-]+/.test(pathname);
  if (/(^|\.)(?:bilibili\.(?:com|tv)|b23\.tv)$/.test(hostname)) return /\/(?:video|play|bangumi\/play)\//.test(pathname);
  if (/(^|\.)(?:vk\.(?:com|ru)|vkvideo\.ru)$/.test(hostname)) return /(?:video|clip)-?\d+_\d+/.test(pathname + (searchParams.get("z") || ""));
  if (/(^|\.)kick\.com$/.test(hostname)) return /^\/[\w-]+(?:\/(?:videos|clips)\/[\w-]+)?\/?$/.test(pathname) && !/^\/(?:browse|categories|settings|dashboard|search|following)\/?$/.test(pathname) || /^\/clips?\/[\w-]+/.test(pathname);
  if (/(^|\.)ok\.ru$/.test(hostname)) return /^\/(?:video|videoembed|live)\/\d+/.test(pathname);
  if (/(^|\.)canva\.com$/.test(hostname)) return /\/watch\/?$/.test(pathname);
  if (/(^|\.)iq\.com$/.test(hostname)) return /\/play\//.test(pathname);
  if (/(^|\.)twitcasting\.tv$/.test(hostname)) return /^\/[\w-]+(?:\/movie\/\d+)?\/?$/.test(pathname);
  if (/(^|\.)dailymotion\.com$/.test(hostname)) return /\/video\/[\w-]+/.test(pathname);
  if (hostname === "players.brightcove.net") return searchParams.has("videoId");
  if (hostname === "media.ccc.de") return pathname.startsWith("/v/");
  return false;
}

export function resolvedSiteItem(reply, page) {
  if (reply?.error) throw new Error(reply.error === "Invalid YouTube video ID." ? "Run the included setup to update your media resolver." : reply.error);
  if (reply?.pageUrl !== page || !publicResolverPage(page) || typeof reply.id !== "string" || !reply.id ||
      typeof reply.extractor !== "string" || !reply.extractor) throw new Error("The resolver returned a different video page.");
  const alternatives = [];
  const dash = typeof reply.dash === "string" && reply.dash.length <= 960000 && reply.dash.startsWith("<MPD ") ? reply.dash : "";
  if (dash) alternatives.push({id:"paired", url:page, mime:"application/dash+xml", kind:"dash"});
  const options = Array.isArray(reply.alternatives) ? reply.alternatives : [];
  for (const value of options) {
    if (!publicResolverPage(value?.url) || value.url === page) continue;
    const type = classifyMedia(value.url, value.mime);
    if (!type) continue;
    alternatives.push({...type, url:value.url, mime:value.mime, id:String(value.id), audio:!!value.audio || type.mediaType === "audio",
      width:value.width, height:value.height, language:value.language});
  }
  const primary = alternatives[0]?.id === "paired" ? alternatives[0] :
    alternatives.find(s => s.kind === "hls" && !s.audio) || alternatives.find(s => s.kind === "dash") ||
    alternatives.filter(s => !s.audio).sort((a,b) => (b.height || 0) - (a.height || 0))[0] || alternatives[0];
  if (!primary) throw new Error("The site supplied no supported downloadable sources.");
  const {kind, ext, mediaType} = classifyMedia(primary.url, primary.mime);
  const aliases = (Array.isArray(reply.trackUrls) ? reply.trackUrls : []).filter(url => publicResolverPage(url));
  const name = reply.extractor.toLowerCase();
  const providers = {odnoklassniki:"ok", biliintl:"bilibili", bilibililive:"bilibili", kickvod:"kick", kickclip:"kick",
    kicklive:"kick", vkplay:"vk", facebookreel:"facebook", twitcastinglive:"twitcasting"};
  return {siteMediaId:(providers[name] || name) + "/" + reply.id, siteDesktop:true, sitePage:page,
    url:primary.url, kind, ext, mediaType, width:primary.width, height:primary.height, title:reply.title, duration:reply.duration,
    originalLanguage:reply.language, poster:publicResolverPage(reply.poster), captions:reply.captions, alternatives, sourceAliases:aliases,
    ...(dash ? {inlineDash:dash} : {})};
}

const playlistMime = {hls:"application/vnd.apple.mpegurl", dash:"application/dash+xml"};
function mediaIdentity(value) {
  const signed = signedResource(value);
  if (signed) return signed;
  const url = new URL(value);
  if (url.protocol === "https:" && !url.port && url.searchParams.has("fastly_token") &&
      ((url.hostname === "manifest.prod.boltdns.net" && /^\/manifest\/v1\/(?:hls|dash)\/.+\/clear\/\d+\/[a-f0-9-]{36}\//i.test(url.pathname)) ||
       (url.hostname.endsWith(".brightcovecdn.com") && /^\/media\/v1\/pmp4\/static\/clear\/\d+\/[a-f0-9-]{36}\//i.test(url.pathname)))) {
    url.searchParams.delete("fastly_token");
    return url.href;
  }
  return value;
}

function snapshot(item) {
  const alternatives = (item.alternatives || item.declaredSources || []).map(s => ({...s, mime:s.mime || playlistMime[s.kind]}));
  if (!alternatives.some(s => s.url === item.url)) alternatives.unshift({id:"primary", url:item.url,
    mime:item.mime || playlistMime[item.kind], width:item.width, height:item.height});
  return {siteMediaId:item.siteMediaId, sitePage:item.sitePage, url:item.url, kind:item.kind, ext:item.ext, mediaType:item.mediaType,
    title:item.title, poster:item.poster, duration:item.duration, width:item.width, height:item.height, originalLanguage:item.originalLanguage,
    inlineDash:item.inlineDash, inlineHls:item.inlineHls, inlineHlsChildren:item.inlineHlsChildren,
    alternatives, sourceAliases:item.sourceAliases || [], captions:item.captions || []};
}

function addresses(source) {
  return [source.url, ...source.alternatives.map(s => s.url), ...source.sourceAliases]
    .filter(url => url && url !== source.sitePage).map(mediaIdentity);
}

// Each reader owns its latest observation. Replacing one reader's expiring URLs preserves the other reader's formats.
export function reconcileSiteItem(items, incoming, frame, documentId) {
  const next = snapshot(incoming), side = incoming.siteDesktop ? "desktop" : "player";
  const sameFrame = item => item.frame === frame || (item.frame === "frame-0" && frame === documentId) ||
    (frame === "frame-0" && item.frame === documentId);
  const candidates = items.filter(sameFrame);
  let current = candidates.find(item => item.siteMediaId === next.siteMediaId || item.siteDesktopId === next.siteMediaId);
  if (!current) {
    const observed = new Set(addresses(next));
    const matches = candidates.filter(item => {
      if ((item.siteMediaId && !item.siteDesktop && side === "player") || (item.siteDesktopId && side === "desktop") ||
          item.instagramId || item.epornerId || item.pornhubId || item.vimeoId || item.youtubeId) return false;
      return addresses(snapshot(item)).some(url => observed.has(url));
    });
    const owners = matches.filter(item => item.siteMediaId || item.declaredSources?.length);
    if (owners.length === 1) current = owners[0];
    else if (!owners.length) current = matches.find(item => item.url === next.url);
  }
  const inputs = {};
  if (current?.siteInputs) {
    for (const [origin, stored] of Object.entries(current.siteInputs)) {
      inputs[origin] = {...stored};
      for (const field of ["inlineDash","inlineHls","inlineHlsChildren"]) if (stored[field] === true) inputs[origin][field] = current[field];
    }
  } else if (current?.siteMediaId || current?.declaredSources?.length) {
    inputs[current.siteDesktop ? "desktop" : "player"] = snapshot(current);
  }
  inputs[side] = next;
  const primary = inputs.player?.siteMediaId ? inputs.player : inputs.desktop || inputs.player;
  const peer = primary === inputs.player ? inputs.desktop : inputs.player;
  const rows = new Map(), aliases = new Set(), captions = new Map(), ids = new Set();
  const priorIds = new Map((current?.declaredSources || []).map(s => [mediaIdentity(s.url),s.id]));
  for (const source of [primary,peer].filter(Boolean)) {
    for (const row of source.alternatives) {
      const alternate = {...row};
      // Two readers can publish different in-memory manifests for one post URL.
      // Give the desktop MPD a distinct local address so either source can be selected.
      if (source === peer && peer.inlineDash && row.url === peer.url && row.url === primary.url &&
          peer.inlineDash !== primary.inlineDash) {
        const local = new URL(row.url);
        local.searchParams.set("reelcatch_manifest", "resolver-" + peer.siteMediaId);
        alternate.url = local.href;
        alternate.inlineDash = peer.inlineDash;
      }
      const address = mediaIdentity(alternate.url);
      const existing = rows.get(address);
      if (existing) {
        if (existing.url !== alternate.url) aliases.add(alternate.url);
        for (const field of ["width","height","language","codec","mime"]) {
          if (!existing[field] && alternate[field]) existing[field] = alternate[field];
        }
        continue;
      }
      if (source === peer && row.url === peer.url && row.url !== primary.url) {
        if (peer.inlineDash) alternate.inlineDash = peer.inlineDash;
        if (peer.inlineHls) alternate.inlineHls = peer.inlineHls;
        if (peer.inlineHlsChildren) alternate.inlineHlsChildren = peer.inlineHlsChildren;
      }
      const id = priorIds.get(address) || alternate.id;
      if (id && !ids.has(id)) alternate.id = id;
      else {
        let n = 0;
        do { alternate.id = (source === inputs.desktop ? "desktop/" : "player/") + (id || "source") + "/" + (++n); } while (ids.has(alternate.id));
      }
      ids.add(alternate.id);
      rows.set(address, alternate);
    }
    for (const url of source.sourceAliases) if (url !== source.sitePage) aliases.add(url);
    for (const track of source.captions) if (track?.url && !captions.has(track.url)) captions.set(track.url, track);
  }
  // The effective inline playlist is already stored on the item itself.
  let siteInputs;
  if (peer) {
    siteInputs = {};
    for (const [k,v] of Object.entries(inputs)) {
      siteInputs[k] = {...v};
      for (const field of ["inlineDash","inlineHls","inlineHlsChildren"]) if (v[field] && v[field] === primary[field]) siteInputs[k][field] = true;
    }
  }
  const data = {...primary, siteMediaId:primary.siteMediaId || next.siteMediaId, sitePage:primary.sitePage || incoming.sitePage,
    siteDesktop:!inputs.player?.siteMediaId, siteDesktopId:inputs.desktop?.siteMediaId, siteInputs,
    title:primary.title || peer?.title, poster:primary.poster || peer?.poster, duration:primary.duration || peer?.duration,
    originalLanguage:primary.originalLanguage || peer?.originalLanguage, alternatives:[...rows.values()],
    sourceAliases:[...aliases], captions:[...captions.values()]};
  // A site whose files only its own page can read keeps the page that published them most recently.
  const transfer = incoming.siteTransfer || current?.siteTransfer;
  if (transfer) data.siteTransfer = transfer;
  return {current, data};
}
