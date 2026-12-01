import {classifyMedia} from "./discovery.js";
export {publishedSiteData} from "./site-page.js";

const sites = {
  facebook:["facebook.com","fb.watch"], threads:["threads.com","threads.net"], bilibili:["bilibili.com","bilibili.tv"],
  vk:["vk.com","vk.ru","vkvideo.ru"], kick:["kick.com"], ok:["ok.ru"], canva:["canva.com"],
  iqiyi:["iq.com"], twitcasting:["twitcasting.tv"], sociofyme:["sociofyme.com"], chaturbate:["chaturbate.com","chaturbate.eu","chaturbate.global"], osmosis:["osmosis.org"],
  tiktok:["tiktok.com"],
};
const cdns = {
  facebook:["fbcdn.net","fbsbx.com"], threads:["cdninstagram.com","fbcdn.net","instagram.com"],
  bilibili:["bilivideo.com","bilivideo.cn","bilibili.tv","biliimg.com","hdslb.com","akamaized.net"],
  vk:["userapi.com","vkuseraudio.net","vkuserlive.net","vk-cdn.net","mycdn.me","okcdn.ru","vkuser.net","vkvideo.ru"],
  ok:["mycdn.me","okcdn.ru","odnoklassniki.ru","ok.ru","vkuser.net"], kick:["kick.com","kickcdn.com","playback.live-video.net","cloudfront.net"],
  canva:["canvausercontent.com","canva-static.com"], iqiyi:["iqiyi.com","iqiyipic.com","qiyi.com","qiyipic.com","qy.net"],
  twitcasting:["twitcasting.tv","twitcastingcdn.com"], sociofyme:["cloudfront.net","akamaized.net"], chaturbate:["highwebmedia.com","mmcdn.com"], osmosis:["cloudfront.net"],
  tiktok:["tiktokcdn.com","tiktokcdn-us.com","tiktokv.com","tiktokv.us","ibyteimg.com"],
};
// TikTok's video servers answer only requests from TikTok's own pages.
export function tiktokMediaHost(value) {
  const u = https(value);
  return !!u && ["tiktok.com","tiktokcdn.com","tiktokcdn-us.com","tiktokv.com","tiktokv.us"].some(d => isDomain(u.hostname,d));
}
const isDomain = (host, suffix) => host === suffix || host.endsWith("." + suffix);
function https(value, base) {
  if (typeof value !== "string" || !value.trim() || value.length > 8192 || /[\x00-\x20\\]/.test(value)) return null;
  try {
    const u = new URL(value,base);
    if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
    u.hash = "";
    return u;
  } catch { return null; }
}
export function publicMediaSite(value) {
  const page = https(value), host=page?.hostname;
  if (page?.origin==="https://media.ccc.de" && /^\/v\/[\w-]+\/?$/.test(page.pathname)) return "ccc";
  return host ? Object.keys(sites).find(k => sites[k].some(d => isDomain(host,d))) || "" : "";
}
function asset(value, site, base) {
  const u = https(value,base);
  return u && [...sites[site], ...cdns[site]].some(d => isDomain(u.hostname,d)) ? u.href : "";
}
const cleanText = (s,n=240) => typeof s === "string" ? s.replace(/\s+/g," ").trim().slice(0,n) : "";
function number(value, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= max ? n : undefined;
}
const xml = value => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
function sitePermalink(value, site) {
  const u = https(value);
  if (!u || publicMediaSite(u.href) !== site) return "";
  const routes = {
    facebook:/\/(?:reels?\/\d+|[^/]+\/videos\/(?:[^/]+\/)?\d+|watch\/?|permalink\.php|story\.php|video\.php)\/?$/,
    threads:/^\/@[^/]+\/post\/[\w-]+\/?$/, bilibili:/\/(?:video\/(?:BV[\w]+|av\d+)|(?:play|video)\/\d+(?:\/\d+)?|bangumi\/play\/(?:ep|ss)\d+)\/?$/i,
    vk:/\/(?:video(?:_ext\.php|[-\d]+_\d+)|clip[-\d]+_\d+|[^/]+\/(?:record|video)\/[\w-]+)\/?$/,
    ok:/\/(?:video(?:embed)?|live)\/\d+\/?$/, canva:/\/(?:watch|view)\/?$/,
    kick:/^\/[\w-]+(?:\/(?:videos?|clips?)\/[\w-]+)?\/?$/, iqiyi:/\/play\/[\w-]+\/?$/,
    twitcasting:/^\/[\w:@-]+(?:\/movie\/\d+)?\/?$/, sociofyme:/^\/(?:video|watch|post|reel)\/[^/]+\/?$/i, chaturbate:/^\/[\w-]+\/?$/, osmosis:/^\/(?:learn|video)\/[^/]+\/?$/,
    tiktok:/^\/@[\w.-]+\/video\/\d+\/?$/,
  };
  if (!routes[site].test(u.pathname)) return "";
  if (site === "facebook" && /\/(?:watch\/?|(?:permalink|story|video)\.php)$/.test(u.pathname) &&
      !/^\d+$/.test(u.searchParams.get("v") || u.searchParams.get("story_fbid") || "")) return "";
  // Only public identifiers which select an actual video belong on the canonical page.
  for (const k of [...u.searchParams.keys()]) if (!["v","id","story_fbid","p","clip","oid"].includes(k)) u.searchParams.delete(k);
  return u.href;
}
function manifestTracks(row,site) {
  if (!Array.isArray(row.tracks) || row.tracks.length > 256) return;
  const representations = [], urls = new Set(), used = new Set(), roles = new Set();
  for (const t of row.tracks) {
    if (!t || !/^(audio|video)\/(?:mp4|webm)$/.test(t.mime) || !/^[\w.-]{1,110}$/.test(t.codec || "")) continue;
    const url = asset(t.url,site);
    if (!url || /[?&](?:range|bytestart|byteend)=/i.test(url)) continue;
    const role=t.mime.split("/")[0], w=number(t.width,32768), h=number(t.height,32768), rate=number(t.bitrate,1e10);
    if (role === "video" && (!w || !h)) continue;
    const key = role + "/" + url;
    if (used.has(key)) continue;
    used.add(key);
    const lang = /^[a-z]{2,3}(?:-[\w]{2,8})*$/i.test(t.language || "") ? t.language : "und";
    const mirrors=new Set([url]);
    if (site==="bilibili" && Array.isArray(t.backups)) for (const value of t.backups.slice(0,24)) {
      const backup=asset(value,site);
      if (backup && !/[?&](?:range|bytestart|byteend)=/i.test(backup)) mirrors.add(backup);
    }
    representations.push({mime:t.mime,codec:t.codec,role,lang,w,h,rate,mirrors:[...mirrors]});
    roles.add(role); for (const link of mirrors) urls.add(link);
  }
  if (!roles.has("video") || (!roles.has("audio") && !row.silent)) return;
  if (row.tracks.some(t=>t?.mime?.startsWith("audio/")) && !roles.has("audio")) return;
  const played=new Set(site==="bilibili" && Array.isArray(row.played)?row.played.filter(link=>urls.has(link)):[]);
  const playedHosts=new Set([...played].map(link=>new URL(link).host));
  const blocks=representations.map(({mime,codec,role,lang,w,h,rate,mirrors},index)=>{
    const id=index+1, exact=mirrors.some(link=>played.has(link));
    // Keep publisher order among equivalent choices. Host evidence comes
    // from successful reads of these exact resources in this clip only.
    if (exact || playedHosts.size===1) {
      const preferred=link=>exact?played.has(link):playedHosts.has(new URL(link).host);
      mirrors.sort((a,b)=>Number(preferred(b))-Number(preferred(a)));
    }
    const rep='<Representation id="'+id+'" mimeType="'+mime+'" codecs="'+xml(codec)+'"'+
      (rate?' bandwidth="'+Math.round(rate)+'"':'')+(role==="video"?' width="'+Math.round(w)+'" height="'+Math.round(h)+'"':'')+
      '>'+mirrors.map(link=>'<BaseURL>'+xml(link)+'</BaseURL>').join("")+'</Representation>';
    return '<AdaptationSet id="'+id+'" contentType="'+role+'"'+(role==="audio"?' lang="'+xml(lang)+'"':'')+'>'+rep+'</AdaptationSet>';
  });
  const dur=number(row.duration,31*86400);
  const body='<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT1S"'+(dur?' mediaPresentationDuration="PT'+dur+'S"':'')+
    '><Period>'+blocks.join("")+'</Period></MPD>';
  if (body.length <= 480000) return {body,urls:[...urls]};
}

// Only plain VOD playlists with published, addressable segments can become inline HLS.
function inlinePlaylist(row,site) {
  if (typeof row.hls !== "string" || row.hls.length > 480000 || !row.hls.startsWith("#EXTM3U") || !/^#EXT-X-ENDLIST\s*$/m.test(row.hls)) return;
  const lines=[], base=asset(row.hlsBase,site) || undefined;
  let segments=0, duration=false;
  for (const raw of row.hls.trim().split(/\r?\n/)) {
    const line=raw.trim();
    if (!line) continue;
    if (!line.startsWith("#")) {
      const target=asset(line,site,base);
      if (!target || !duration || ++segments > 20000) return;
      lines.push(target); duration=false;
    } else if (/^#EXT-X-MAP:/.test(line)) {
      const map=/^#EXT-X-MAP:URI="([^"]+)"(?:,BYTERANGE="(\d+(?:@\d+)?)")?$/.exec(line);
      const url=map && asset(map[1],site,base);
      if (!url || url.includes('"')) return;
      lines.push('#EXT-X-MAP:URI="'+url+'"'+(map[2]?',BYTERANGE="'+map[2]+'"':''));
    } else if (/^#EXTINF:\d+(?:\.\d+)?(?:,.*)?$/.test(line)) {
      if (duration) return;
      duration=true; lines.push(line);
    } else if (/^#EXT-X-KEY:METHOD=NONE$/.test(line)) {
      lines.push(line);
    } else if (/^#(?:EXTM3U$|EXT-X-(?:ENDLIST|INDEPENDENT-SEGMENTS|DISCONTINUITY|VERSION:\d+|TARGETDURATION:\d+|MEDIA-SEQUENCE:\d+|DISCONTINUITY-SEQUENCE:\d+|PLAYLIST-TYPE:VOD|BYTERANGE:\d+(?:@\d+)?|PROGRAM-DATE-TIME:[\dT:.+Z-]+)$)/.test(line)) {
      lines.push(line);
    } else if (line.startsWith("#EXT")) return;
  }
  return segments && !duration && lines.at(-1)==="#EXT-X-ENDLIST" ? lines.join("\n")+"\n" : undefined;
}

// Mounts listed by the publisher's mirror directory. Only the original player's
// observed URLs can become aliases, and all selectable files stay on the CCC CDN.
const cccMounts = new Map([
  ["us.mirror.ionos.com","/projects/media.ccc.de/"], ["eu.mirror.ionos.com","/projects/media.ccc.de/"],
  ["mirrors.dotsrc.org","/cdn.media.ccc.de/"], ["mirror.accum.se","/mirror/media.ccc.de/"],
  ["mirror.selfnet.de","/CCC/"], ["ftp.fau.de","/cdn.media.ccc.de/"], ["ftp.agdsn.de","/ccc/"],
  ["duesseldorf.media.ccc.de","/"], ["berlin-ak.media.ccc.de","/"], ["ffmuc.media.ccc.de","/"],
]);
function cccResource(raw) {
  const u=https(raw);
  if (!u || /%(?:2f|5c)/i.test(u.pathname)) return;
  if (u.hostname==="cdn.media.ccc.de") return u.pathname+u.search;
  const mount=cccMounts.get(u.hostname);
  if (!mount || !u.pathname.startsWith(mount)) return;
  // Some player URLs have an extra slash at the mount boundary. Preserve
  // the entire remaining resource path and query, including nested directories.
  const rest=u.pathname.slice(mount.length).replace(/^\//,"");
  if (!rest || rest.startsWith("/") || !rest.includes("/")) return;
  return "/"+rest+u.search;
}
function cccItems(records,frameUrl) {
  const row=records[0], page=https(frameUrl);
  if (records.length!==1 || !/^\d{1,17}$/.test(row?.id || "") || !Array.isArray(row.downloads) ||
      row.page!==page.origin+page.pathname) return [];
  const sourceByPath=new Map(), current=cccResource(row.current);
  for (const file of row.downloads.slice(0,256)) {
    const url=https(file?.url);
    if (url?.hostname!=="cdn.media.ccc.de") continue;
    const path=cccResource(url.href), format=path&&classifyMedia(url.href);
    if (!format || format.kind!=="file" || sourceByPath.has(path)) continue;
    const mime={mp4:"video/mp4",webm:"video/webm",m4v:"video/x-m4v",mp3:"audio/mpeg",opus:"audio/opus",m4a:"audio/mp4",
      ogg:"audio/ogg",oga:"audio/ogg",flac:"audio/flac",wav:"audio/wav"}[format.ext];
    if (!mime) continue;
    const audio=mime.startsWith("audio/"), label=cleanText(file.title,100);
    const size=/\b(\d{2,5})\s*[x×]\s*(\d{2,5})\b/i.exec(label);
    const height=!audio && number(size?.[2] || /\b(\d{2,5})p\b/i.exec(label)?.[1],32768);
    const width=!audio && (number(size?.[1],32768) || (current===path && (!height || height===row.height) ? number(row.width,32768) : undefined));
    const language=/^[a-z]{2,3}(?:-[a-z\d]{2,8})?$/i.test(file.language||"")?file.language:undefined;
    const choice={id:"file"+path,url:url.href,kind:"file",ext:format.ext,mime,audio,language};
    if (width) choice.width=width;
    if (height) choice.height=height;
    sourceByPath.set(path,choice);
  }
  const sources=[...sourceByPath.values()].sort((a,b)=>Number(a.audio)-Number(b.audio)||(b.height||0)-(a.height||0)||
    Number(b.ext==="mp4")-Number(a.ext==="mp4"));
  const main=sources[0];
  if (!main || main.audio) return [];
  const aliases=new Set();
  for (const src of Array.isArray(row.playerSources)?row.playerSources.slice(0,256):[]) {
    const url=https(src);
    if (url && cccMounts.has(url.hostname) && sourceByPath.has(cccResource(url.href))) aliases.add(url.href);
  }
  const image=https(row.poster);
  return [{siteMediaId:"ccc/"+row.id,sitePage:row.page,url:main.url,...classifyMedia(main.url,main.mime),title:cleanText(row.title),
    poster:image && ["static.media.ccc.de","media.ccc.de","cdn.media.ccc.de"].includes(image.hostname)?image.href:undefined,
    duration:number(row.duration,31*86400),height:main.height,width:main.width,alternatives:sources,sourceAliases:[...aliases]}];
}

export function siteMediaItems(records,frameUrl) {
  const site=publicMediaSite(frameUrl);
  if (!site || !Array.isArray(records)) return [];
  if (site==="ccc") return cccItems(records,frameUrl);
  const rows=new Map();
  for (const raw of records) {
    if (!raw || raw.protected || !/^[\w:@.-]{1,160}$/.test(String(raw.id || ""))) continue;
    const key=site+"/"+raw.id, prior=rows.get(key);
    const page=sitePermalink(raw.page,site);
    const entry=prior || {siteMediaId:key,sources:new Map(),aliases:new Set(),tracks:new Map(),playlists:new Map()};
    if (page && (!entry.sitePage || entry.sitePage===page)) entry.sitePage=page;
    entry.title ||= cleanText(raw.title);
    entry.poster ||= asset(raw.poster,site);
    entry.duration ||= number(raw.duration,31*86400);
    if (!entry.inlineDash && page) {
      const mpd=manifestTracks(raw,site);
      if (mpd) { entry.inlineDash=mpd.body; for (const url of mpd.urls) entry.aliases.add(url); }
    }
    if (page && raw.hls) {
      const body=inlinePlaylist(raw,site);
      const quality=cleanText(raw.qualityId,100);
      const pin=quality ? "quality/"+quality : body;
      if (body && (entry.playlists.has(pin) || entry.playlists.size<40) &&
          [...entry.playlists.values()].reduce((total,p)=>total+p.body.length,body.length-(entry.playlists.get(pin)?.body.length || 0))<=1500000) {
        entry.playlists.set(pin,{body,width:number(raw.width,32768),height:number(raw.height,32768),bitrate:number(raw.bitrate,1e10),quality});
      }
    }
    if (Array.isArray(raw.sources)) for (const s of raw.sources.slice(0,160)) {
      const url=asset(s?.url,site);
      if (!url) continue;
      const path=new URL(url).pathname;
      if (sitePermalink(url,site) || /\.(?:html?|js|json|css|png|jpe?g|webp|gif|vtt|srt)$/i.test(path) || (/\.xml$/i.test(path) && s.kind!=="dash")) continue;
      const type=s?.kind==="hls"?"application/vnd.apple.mpegurl":s?.kind==="dash"?"application/dash+xml":s?.kind==="file"?(/\.webm$/i.test(path)?"video/webm":"video/mp4"):"";
      const format=url && classifyMedia(url,type);
      if (!format || format.mediaType==="audio" || entry.sources.has(url)) continue;
      const width=number(s.width,32768), height=number(s.height,32768);
      const source={id:format.kind+"/"+(cleanText(s.id,100)||[height||"",entry.sources.size+1].join("/")),url,
        mime:format.kind==="dash"?"application/dash+xml":format.kind==="hls"?"application/vnd.apple.mpegurl":format.ext==="webm"?"video/webm":"video/mp4",kind:format.kind};
      if (width) source.width=width; if (height) source.height=height;
      entry.sources.set(url,source);
    }
    if (Array.isArray(raw.captions)) for (const c of raw.captions.slice(0,64)) {
      const url=asset(c?.url,site);
      if (url) entry.tracks.set(url,{url, language:cleanText(c.language,48)||"und", label:cleanText(c.label,120), default:c.default===true});
    }
    // Other addresses of the same files. A player's request for one of them joins this card.
    if (Array.isArray(raw.aliases)) for (const value of raw.aliases.slice(0,96)) {
      const url=asset(value,site);
      if (url) entry.aliases.add(url);
    }
    if (entry.inlineDash || entry.playlists.size || entry.sources.size) rows.set(key,entry);
  }
  const items=[];
  for (const r of rows.values()) {
    const {sources,aliases,tracks,playlists,...data}=r, choices=[...sources.values()];
    if (!data.inlineDash && playlists.size === 1) data.inlineHls=playlists.values().next().value.body;
    else if (!data.inlineDash && playlists.size > 1) {
      const children=[], master=["#EXTM3U","#EXT-X-VERSION:6"];
      const ordered=[...playlists.values()].sort((a,b)=>(a.height||0)-(b.height||0) || (a.bitrate||0)-(b.bitrate||0) || a.quality.localeCompare(b.quality));
      for (const p of ordered) {
        const anchor=new URL(data.sitePage);
        anchor.searchParams.set("reelcatch_hls_variant",children.length+"-"+r.siteMediaId);
        const rate=p.bitrate||0;
        master.push("#EXT-X-STREAM-INF:BANDWIDTH="+Math.round(rate)+(p.width&&p.height?",RESOLUTION="+Math.round(p.width)+"x"+Math.round(p.height):""),anchor.href);
        children.push({url:anchor.href,body:p.body});
      }
      data.inlineHls=master.join("\n")+"\n";
      data.inlineHlsChildren=children;
    }
    const primary=choices.find(x=>x.kind==="hls") || choices.find(x=>x.kind==="dash") || choices.sort((a,b)=>(b.height||0)-(a.height||0))[0];
    if (!data.inlineDash && !data.inlineHls && !primary) continue;
    // A play page anchors locally supplied manifest text; the request wrapper serves it directly.
    const kind=data.inlineDash?"dash":data.inlineHls?"hls":primary.kind, inline=!!(data.inlineDash||data.inlineHls);
    const url=inline?data.sitePage:primary.url;
    const format=inline?{kind,ext:kind==="dash"?"mpd":"m3u8",mediaType:"stream"}:classifyMedia(url,primary.mime);
    if (!format) continue;
    if (inline) choices.unshift({id:"inline/"+kind,url,kind,mime:kind==="dash"?"application/dash+xml":"application/vnd.apple.mpegurl"});
    items.push({...data,...format,url,alternatives:choices,sourceAliases:[...aliases],captions:[...tracks.values()],
      ...(!inline&&primary.kind==="file"?{width:primary.width,height:primary.height}:{})});
  }
  return items;
}
