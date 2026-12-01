// Serialized by scripting.executeScript in the frame's MAIN world. Read only
// publisher-declared playback fields. The worker independently validates all URLs.
export function publishedSiteData(provider) {
  const page=new URL(location.href), rows=[], denied=new Set(), here=page.href, path=page.pathname;
  const text=(v,n=240)=>typeof v==="string"?v.trim().slice(0,n):"";
  const numeric=v=>Number.isFinite(Number(v)) && Number(v)>0?Number(v):undefined;
  const id=v=>(typeof v==="number"&&Number.isSafeInteger(v)||typeof v==="string") && /^[\w:@.-]{1,160}$/.test(String(v))?String(v):"";
  const list=v=>Array.isArray(v)?v:[];
  const object=v=>v && typeof v==="object" && !Array.isArray(v);
  const web=(v,base)=>{ if(typeof v!=="string" || !v.trim() || v.length>8192 || /[\x00-\x20\\]/.test(v)) return "";
    try { const u=new URL(v,base || (v.startsWith("//")?here:undefined)); return u.protocol==="https:" && !u.port && !u.username && !u.password?u.href:""; } catch { return ""; } };
  const blocked=v=>!!(object(v) && (v.drm || v.is_drm_protected || v.isDrmProtected || v.is_encrypted || v.encrypted || v.has_drm ||
    v.isDRM || v.isDrm || v.keySystems || v.contentProtection || v.protectionData || v.licenseUrl || v.license_url || v.is_ad || v.isAd));
  if ([...document.querySelectorAll("video, audio")].some(el=>el.mediaKeys)) return [];
  const parse=s=>{try{return JSON.parse(s);}catch{return null;}};
  const meta=key=>document.querySelector('meta[property="'+key+'"]')?.content;
  const title=document.title || "", pageTitle=meta("og:title") || title, poster=meta("og:image");
  if (provider==="ccc") {
    if (page.origin!=="https://media.ccc.de" || !/^\/v\/[\w-]+\/?$/.test(path)) return [];
    const players=[...document.querySelectorAll(".player video")], video=players[0];
    const recording=video?.getAttribute("data-id");
    if (players.length!==1 || !/^\d{1,17}$/.test(recording || "")) return [];
    const main=video.closest("main");
    if (!main || main.querySelectorAll(".downloads").length!==1) return [];
    const downloads=[...main.querySelectorAll(".downloads a.download[href]")].map(a=>({
      url:a.href,title:text(a.querySelector(".title")?.textContent),language:text(a.querySelector(".language")?.textContent,48)}));
    if (!downloads.length) return [];
    const playerSources=[...new Set([video.currentSrc,video.getAttribute("src"),...[...video.querySelectorAll("source[src]")].map(s=>s.src)].filter(Boolean))];
    return [{id:recording,page:page.origin+path,title:text(main.querySelector("h1")?.textContent)||pageTitle,poster:web(video.poster,here)||poster,
      duration:numeric(video.duration),width:numeric(video.videoWidth),height:numeric(video.videoHeight),current:video.currentSrc||"",
      downloads,playerSources}];
  }
  const source=(url,kind,height,width,code)=>({url:typeof url==="string" && (/^(?:https?:\/\/|\/|\.\.?\/)/i.test(url) ||
    /\.(?:m3u8|mpd|mp4|webm)(?:[?#]|$)/i.test(url)) ? web(url,here) : "",kind,height:numeric(height),width:numeric(width),id:id(code)});
  const media=(v,kind)=>typeof v==="string"?source(v,kind):object(v)&&!blocked(v)?source(v.url || v.src,kind,v.height,v.width,v.id):null;
  const pickPoster=v=>typeof v==="string"?v:v?.src || v?.url || v?.uri || v?.thumbnailUrl;
  const caption=(r,base)=>{const u=web(r?.url || r?.src || r?.webvtt,base||here);return u && {url:u,language:text(r.language || r.lang || r.srclang,48),label:text(r.label || r.name,100),default:r.default===true};};
  function add(row) {
    if (!row?.id) return;
    row.sources=(row.sources || []).filter(s=>s?.url);
    if (!row.sources.length && !row.tracks?.length && !row.hls) return;
    row.id=id(row.id);
    if (!row.id) return;
    row.title=text(row.title); row.poster=web(pickPoster(row.poster),here); row.page=web(row.page,here);
    row.captions=list(row.captions).filter(Boolean).slice(0,64);
    rows.push(row);
  }
  function ownPermalink(v) {
    const value=web(v,here);
    if (!value) return "";
    const u=new URL(value);
    const host=u.hostname.toLowerCase();
    if (provider==="threads" && /(?:^|\.)threads\.(com|net)$/.test(host) && /^\/@[^/]+\/post\/[\w-]+\/?$/.test(u.pathname)) return u.origin+u.pathname;
    if (provider==="facebook" && /(?:^|\.)facebook\.com$/.test(host) && /\/(?:reels?\/\d+|[^/]+\/videos\/(?:[^/]+\/)?\d+)\/?$/.test(u.pathname)) return u.origin+u.pathname;
    return "";
  }
  function mpdTracks(str) {
    if (typeof str!=="string" || str.length>480000 || !/<(?:\w+:)?MPD\b/.test(str) ||
        /<!DOCTYPE\b|<(?:[\w.-]+:)?(?:ContentProtection|SegmentTemplate|SegmentList)\b/i.test(str)) return;
    let doc;
    try { doc=new DOMParser().parseFromString(str,"application/xml"); } catch { return; }
    const tags=name=>Array.from(doc.getElementsByTagNameNS("*",name));
    if (doc.documentElement.localName!=="MPD" || doc.documentElement.getAttribute("type")==="dynamic" || tags("Period").length!==1 ||
      tags("parsererror").length || tags("ContentProtection").length || tags("Initialization").some(el=>el.hasAttribute("sourceURL"))) return;
    const reps=tags("Representation");
    if (!reps.length || reps.length>256) return;
    const tracks=[]; let invalid=false;
    for (const rep of reps) {
      const set=rep.parentNode;
      if (set?.localName!=="AdaptationSet") continue;
      const attr=k=>rep.getAttribute(k) || set.getAttribute(k);
      const mime=attr("mimeType");
      if (!/^(audio|video)\//.test(mime || "")) continue;
      const base=Array.from(rep.childNodes).find(el=>el.localName==="BaseURL");
      const url=web(base?.textContent.trim());
      if (!url) { invalid=true; break; }
      tracks.push({url,mime,codec:attr("codecs"),width:numeric(attr("width")),height:numeric(attr("height")),
        bitrate:numeric(attr("bandwidth")),language:text(attr("lang"),48)});
    }
    if (invalid || !tracks.length) return;
    const dur=/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(doc.documentElement.getAttribute("mediaPresentationDuration")||"");
    return {tracks,silent:!tracks.some(t=>t.mime.startsWith("audio/")),duration:dur?Number(dur[1]||0)*3600+Number(dur[2]||0)*60+Number(dur[3]||0):undefined};
  }

  const metaSite=provider==="facebook" || provider==="threads";
  const siteVideoPath=/\/(?:video\/(BV[\w]+|av\d+)|bangumi\/play\/(ep\d+)|(?:play|video)\/(\d+(?:\/\d+)?))/i.exec(path);
  const biliInfo=provider==="bilibili" ? window.__INITIAL_STATE__?.videoData : undefined;
  const biliPageId=id(biliInfo?.bvid || siteVideoPath?.slice(1).find(Boolean)?.replace("/","-"));
  const biliPart=id(new URL(here).searchParams.get("p"));
  function bilibili(row) {
    const dash=row.dash || row.playurl;
    if (!siteVideoPath || !biliPageId || !dash || blocked(dash) || (row.bvid && row.bvid!==biliPageId)) return;
    const tracks=[];
    for (const kind of ["video","audio"]) for (const item of list(dash[kind] || (kind==="audio" && dash.audio_resource)).slice(0,160)) {
      const t=item?.video_resource || item?.audio_resource || item;
      if (!object(t)) continue;
      if (blocked(t)) continue;
      const u=web(t.baseUrl || t.base_url || t.url);
      if (!u) continue;
      const base=t.SegmentBase || t.segment_base;
      // A Bilibili SegmentBase describes one complete resource. Never turn
      // an arbitrary fragment URL or a few observed requests into a track.
      if (!object(base) || !/^\d+-\d+$/.test(base.Initialization || base.initialization || "") ||
          !/^\d+-\d+$/.test(base.indexRange || base.index_range || "")) continue;
      const backups=[...new Set([...list(t.backupUrl),...list(t.backup_url)].slice(0,24).map(url=>web(url)).filter(url=>url && url!==u))];
      tracks.push({url:u,backups,mime:text(t.mimeType || t.mime_type || kind+"/mp4",100),codec:text(t.codecs,100),
        width:numeric(t.width),height:numeric(t.height),bitrate:numeric(t.bandwidth),language:text(t.lang,48)});
    }
    const declared=new Set(tracks.flatMap(t=>[t.url,...t.backups])), played=new Set();
    for (const entry of (window.performance?.getEntriesByType?.("resource") || []).slice(-4096)) {
      if ((entry.responseStatus===200 || entry.responseStatus===206) && declared.has(entry.name)) played.add(entry.name);
    }
    add({id:biliPageId+(biliPart&&biliPart!=="1"?".p"+biliPart:""),page:here,title:biliInfo?.title||pageTitle,
      duration:numeric(dash.duration)||numeric(row.timelength)/1000||numeric(biliInfo?.duration),
      poster:web(biliInfo?.pic,here)||poster,tracks,played:[...played]});
  }
  function metaVideo(row, context) {
    const raw=row.video_dash_manifest || row.dash_manifest_xml_string || row.dash_info?.video_dash_manifest || row.dash_manifests?.[0]?.manifest_xml;
    if (!raw && !row.video_versions?.length && !row.browser_native_hd_url && !row.playable_url_quality_hd &&
        !row.browser_native_sd_url && !row.playable_url && !row.video_url) return;
    const versions=list(row.video_versions);
    const sources=[source(row.browser_native_hd_url || row.playable_url_quality_hd,"file",undefined,undefined,"hd"),
      source(row.browser_native_sd_url || row.playable_url || row.video_url,"file",undefined,undefined,"sd"),
      ...versions.slice(0,96).map(v=>media(v,"file"))];
    const videoId=id(row.video_id || row.pk || row.id || context.mediaId || context.slide || context.code);
    if (!raw && !sources.some(s=>s?.url)) return;
    if (raw && /<(?:[\w.-]+:)?(?:ContentProtection|pssh)\b|\bcenc:default_KID\b/i.test(raw)) { if(videoId)denied.add(videoId); return; }
    const permalink=ownPermalink(row.permalink_url || row.permalink || row.url) || context.permalink ||
      (provider==="facebook" && /^\d+$/.test(videoId)?"https://www.facebook.com/watch/?v="+videoId:ownPermalink(here));
    const fallback=permalink && /\/(?:post|reel)\/([\w-]+)/.exec(new URL(permalink).pathname)?.[1];
    const manifest=mpdTracks(raw);
    add({id:videoId || id(fallback),page:permalink,title:row.title?.text || row.title || row.name || context.title,
      poster:row.preferred_thumbnail?.image || row.thumbnailImage || row.thumbnail || row.image_versions2?.candidates?.[0],sources,
      ...manifest,duration:numeric(row.video_duration)||numeric(row.playable_duration_in_ms)/1000||manifest?.duration,
      captions:list(row.captions || row.subtitle_tracks).map(c=>caption(c))});
  }
  function ok(row) {
    const movie=row.movie;
    if (!object(movie) || blocked(movie)) return;
    const mid=id(movie.id || movie.movieId || /\/(?:video(?:embed)?|live)\/(\d+)/.exec(path)?.[1]);
    if (!/^\d+$/.test(mid)) return;
    const quality={mobile:144,lowest:240,low:360,sd:480,hd:720,full:1080,quad:1440,ultra:2160};
    add({id:mid,page:"https://ok.ru/video/"+mid,title:movie.title,poster:movie.poster,duration:numeric(movie.duration),
      sources:[source(row.hlsManifestUrl || row.ondemandHls || row.hlsMasterPlaylistUrl,"hls"),
        source(row.dashSepUrl || row.dashManifestUrl,"dash"),...list(row.videos).filter(v=>!blocked(v)).map(v=>source(v.url,"file",v.height || quality[v.name],v.width,v.name))],
      captions:list(movie.subtitleTracks).map(c=>caption(c))});
  }
  function vk(row) {
    if (!row.hls && !row.hls_live && !row.hls_manifest && !row.dash && !row.dash_sep && !row.dash_manifest && !row.playerUrls &&
        ![144,240,360,480,720,1080,1440,2160].some(h=>row["url"+h])) return;
    const owner=id(row.oid || row.owner_id), vid=id(row.vid || row.id);
    const identity=/^-?\d+$/.test(owner) && /^\d+$/.test(vid)?owner+"_"+vid:/\/(?:video|clip)(-?\d+_\d+)/.exec(path)?.[1];
    const live=/^live\.vkvideo\.ru$/i.test(page.hostname);
    const urls=list(row.playerUrls).filter(v=>/^(?:live_ondemand_hls|hls|hls_live)$/.test(v?.type)).map(v=>media(v,"hls"));
    if (!identity && !(live && urls.length)) return;
    const sources=[source(row.hls || row.hls_live || row.hls_manifest,"hls"),source(row.dash_sep || row.dash || row.dash_manifest,"dash"),...urls];
    for (const [k,v] of Object.entries(row)) { const size=/^url(144|240|360|480|720|1080|1440|2160)$/.exec(k); if(size)sources.push(source(v,"file",size[1],undefined,k)); }
    add({id:identity || id(row.id || path.split("/").filter(Boolean).at(-1)),page:identity?"https://vk.com/video"+identity:here,
      title:row.md_title||row.title||pageTitle,poster:row.jpg720||row.jpg||row.poster||row.previewUrl||poster,
      duration:numeric(row.duration),sources,captions:list(row.subtitles || row.subtitle_tracks).map(c=>caption(c))});
  }
  function kick(row) {
    const token=/^\/(?:[\w-]+\/)?(?:videos?|clips?)\/([\w-]+)/.exec(path)?.[1] || page.searchParams.get("clip");
    const live=row.playback_url || row.playbackUrl, clip=row.clip_url || row.clipUrl;
    if (!live && !clip && !row.video_url && !row.videoUrl && !(typeof row.source==="string" && (row.uuid || row.livestream))) return;
    const chan=id(row.slug || row.channel?.slug || row.channel_slug || /^\/([\w-]+)(?:\/|$)/.exec(path)?.[1]);
    const vid=id(row.uuid || row.video_uuid || row.id || token || chan);
    const pageLink=web(row.permalink || row.clip_url_page,here) || (row.uuid && chan?"https://kick.com/"+chan+"/videos/"+row.uuid:
      clip && chan && vid?"https://kick.com/"+chan+"/clips/"+vid:live && chan?"https://kick.com/"+chan:here);
    const src=live || clip || row.video_url || row.videoUrl || row.source;
    add({id:vid,page:pageLink,title:row.session_title||row.livestream?.session_title||row.title||pageTitle,
      poster:row.thumbnail || row.livestream?.thumbnail || poster,duration:numeric(row.duration),
      sources:[source(src,/\.mp4(?:[?#]|$)/i.test(src)?"file":"hls")]});
  }
  const languages={1:"zh-CN",2:"zh-TW",3:"en",4:"ko",5:"ja",6:"fr",18:"th",21:"ms",23:"vi",24:"id",26:"es",27:"pt",28:"ar"};
  function iqiyi(row) {
    const program=row.program;
    if (!object(program) || blocked(program) || !/\/play\//.test(path)) return;
    const vid=id(program.tvid || row.tvid || path.split("/").filter(Boolean).at(-1));
    const captions=list(program.stl).map(t=>caption({webvtt:t.webvtt,language:t.lang||languages[t.lid],label:t.name},web(row.dstl)||undefined));
    for (const video of list(program.video)) {
      if (blocked(video) || typeof video.m3u8!=="string") continue;
      const v=video.m3u8, inline=v.startsWith("#EXTM3U"), seconds=numeric(video.duration);
      const size=/^(\d+)x(\d+)$/i.exec(video.scrsz || video.resolution || video.vsize || "");
      add({id:vid,page:here,title:program.title || pageTitle,poster,duration:seconds,captions,qualityId:id(video.bid || video.id),
        width:numeric(video.width || size?.[1]),height:numeric(video.height || size?.[2]),
        bitrate:numeric(video.bandwidth || video.bitrate) || (seconds && numeric(video.fileSize)*8/seconds),
        sources:inline?[]:[source(v,"hls")],hls:inline?v.slice(0,480001):undefined,hlsBase:web(video.url)});
    }
  }
  function twitcasting(row) {
    const streams=row["tc-hls"]?.streams || row.streams;
    const mid=id(row.movie_id || row.movie?.id || /\/movie\/(\d+)/.exec(path)?.[1]);
    const chan=id(row.broadcaster?.screen_id || path.split("/").filter(Boolean)[0]);
    if (!chan || !object(streams)) return;
    add({id:mid || chan,page:mid?"https://twitcasting.tv/"+chan+"/movie/"+mid:here,title:row.movie?.title||row.title||pageTitle,
      poster:row.thumbnail||poster,sources:["high","medium","low","llhls"].map(k=>source(streams[k]?.url || streams[k],"hls",undefined,undefined,k))});
  }
  function tiktok(row) {
    const video=row.video;
    if (!object(video) || blocked(video) || !(typeof video.playAddr==="string" || list(video.bitrateInfo).length)) return;
    // After an in-app move to another video, the page data can still describe the first one. Accept only this page's video.
    const vid=id(row.id), current=/\/video\/(\d+)/.exec(path)?.[1];
    if (!vid || vid!==current) return;
    const sources=[], aliases=[];
    for (const rate of list(video.bitrateInfo).slice(0,32)) {
      const play=rate?.PlayAddr;
      if (!object(play) || blocked(rate)) continue;
      const urls=list(play.UrlList).slice(0,6).map(u=>web(u)).filter(Boolean);
      if (!urls.length) continue;
      sources.push(source(urls[0],"file",play.Height,play.Width,rate.GearName));
      aliases.push(...urls);
    }
    for (const extra of [video.playAddr,video.downloadAddr]) { const u=web(extra); if (u) aliases.push(u); }
    if (!sources.length && aliases.length) sources.push(source(aliases[0],"file",video.height,video.width,"play"));
    const author=id(row.author?.uniqueId);
    add({id:vid,page:author?"https://www.tiktok.com/@"+author+"/video/"+vid:here,title:row.desc||pageTitle,
      poster:video.originCover||video.cover||video.dynamicCover||poster,duration:numeric(video.duration),sources,aliases});
  }
  function simple(row) {
    const url=row.hls_source || row.hls_url || row.hlsManifestUrl || (provider==="osmosis" && row.hls);
    if (!url && !row.dashManifestUrl && !row.video_url) return;
    const key=id(row.video_id || row.id || (provider==="chaturbate" && /^\/[\w-]+\/?$/.test(path) && path.split("/")[1]));
    add({id:key,page:here,title:row.title||pageTitle,poster:row.poster||row.thumbnail_url||poster,
      sources:[source(url,"hls"),source(row.dashManifestUrl,"dash"),source(row.video_url,"file")]});
  }
  const reader={facebook:metaVideo,threads:metaVideo,bilibili,vk,ok,kick,iqiyi,twitcasting,tiktok,canva:simple,sociofyme:simple,chaturbate:simple,osmosis:simple}[provider];
  if (!reader) return [];
  if (provider==="tiktok") {
    // A video page describes its own video once, in its rehydration data. TikTok can mark an ordinary
    // post with a promotion flag, so the general advertisement filter does not apply to this one record.
    for (const script of document.querySelectorAll("script:not([src])")) {
      const raw=script.textContent;
      if (!raw || raw.length>4*1024*1024 || !raw.includes('"webapp.video-detail"')) continue;
      const item=parse(raw)?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
      if (object(item)) tiktok(item);
    }
    return rows;
  }
  function walk(data,initial={}) {
    if (!data || typeof data!=="object") return;
    const visited=new WeakSet(),pending=[[data,initial]];
    let remaining=60000;
    while (pending.length && remaining-->0) {
      const [row,context]=pending.pop();
      if (!row || typeof row!=="object" || visited.has(row)) continue;
      if (blocked(row)) {
        const owner=id(row.video_id || row.movie?.id || row.pk || row.id || context.mediaId || context.slide);
        if (owner) denied.add(owner);
        continue;
      }
      visited.add(row);
      if (!Array.isArray(row)) reader(row,context);
      const next=metaSite&&!Array.isArray(row)?{...context,
        permalink:ownPermalink(row.permalink_url || row.permalink || row.url) || (row.code && row.user?.username && provider==="threads"?
          ownPermalink("https://www.threads.com/@"+row.user.username+"/post/"+row.code):"") || context.permalink,
        mediaId:id(row.video_id || (/^(?:Video|XDTMediaDict)$/i.test(row.__typename || "") && (row.pk || row.id))) || context.mediaId,
        title:typeof row.title==="string"?row.title:row.caption?.text||context.title,code:id(row.code || row.shortcode)||context.code}:context;
      for (const [k,child] of Object.entries(row)) {
        if (!child || /^(?:ad(?:s|vertis(?:ing|ement)s?|Config)?|recommendations?|related|tracking|analytics|credentials|headers|keySystems|license|comments)$/i.test(k)) continue;
        if (typeof child==="string" && metaSite && /^(?:payload|data|result|media_data)$/.test(k) && child.length<=1024*1024 && /^[\s]*[\[{]/.test(child) && signature.test(child)) {
          const nested=parse(child);
          if (nested && pending.length<remaining) pending.push([nested,next]);
        }
        if (typeof child!=="object") continue;
        if (metaSite && k==="carousel_media" && Array.isArray(child)) {
          child.forEach((item,i)=>pending.push([item,{...next,slide:(next.code||id(row.id))? (next.code||id(row.id))+"."+(i+1):undefined}]));
        } else if (pending.length<remaining) pending.push([child,next]);
      }
    }
  }
  const signature={facebook:/video_dash_manifest|dash_manifest_xml_string|dash_manifests|browser_native_(?:sd|hd)_url|playable_url|video_versions/,
    threads:/video_dash_manifest|dash_manifest_xml_string|dash_manifests|video_versions|video_url/,bilibili:/[Ss]egment[Bb]ase|segment_base/,
    vk:/url(?:360|480|720|1080)|"hls"|"dash"|hls_manifest|playerUrls/,ok:/flashvars|hlsManifestUrl|ondemandHls|dashSepUrl/,
    kick:/playback_url|playbackUrl|clip_url|clipUrl|video_url|videoUrl|\blivestream\b|\buuid\b/,iqiyi:/"m3u8"/,twitcasting:/tc-hls|"streams"/,
    canva:/hlsManifestUrl/,sociofyme:/hls_url|hlsManifestUrl/,chaturbate:/hls_source|hls_url/,osmosis:/"hls"|hls_url|hlsManifestUrl|video_url/}[provider];
  function namedObject(raw,name) {
    const pos=raw.indexOf(name);
    if (pos<0) return;
    const rest=raw.slice(pos+name.length).trimStart();
    if (!rest.startsWith("=")) return;
    const input=rest.slice(1).trimStart();
    if (!input.startsWith("{")) return;
    let depth=0, quoted=false;
    for (let i=0;i<input.length;i++) {
      const ch=input[i];
      if (quoted) { if (ch==="\\") i++; else if(ch==='"') quoted=false; }
      else if (ch==='"') quoted=true;
      else if (ch==="{") depth++;
      else if (ch==="}" && --depth===0) return parse(input.slice(0,i+1));
    }
  }
  const variable={bilibili:"__playinfo__",vk:"playerParams",iqiyi:"__playerdata__"}[provider];
  for (const script of document.querySelectorAll("script:not([src])")) {
    const raw=script.textContent;
    if (!raw || raw.length>4*1024*1024 || !signature.test(raw)) continue;
    if (provider==="canva" && /\/(?:watch|view)\/?$/.test(path)) {
      const quoted=/["']hlsManifestUrl["']\s*:\s*("(?:\\.|[^"\\])*"|'[^'\\\r\n]+')/.exec(raw)?.[1];
      if (quoted) simple({hlsManifestUrl:quoted.startsWith('"')?parse(quoted):quoted.slice(1,-1),id:path.split("/").filter(Boolean)[1]});
    }
    if (/^(?:application\/(?:json|ld\+json))$/i.test(script.type || "") || /^[\s]*[\[{]/.test(raw)) {
      const article=metaSite && script.closest?.('article,[role="article"]');
      const links=article && new Set([...article.querySelectorAll("a[href]")].map(a=>ownPermalink(a.href)).filter(Boolean));
      walk(parse(raw),links?.size===1?{permalink:links.values().next().value}:{});
    } else if (variable) walk(namedObject(raw,variable));
    else if (provider==="kick") {
      // Next.js writes its public server-rendered records as JSON inside an
      // array literal. Decode that data without executing its surrounding JS.
      const input=/^\s*(?:self|window)\.__next_f\.push\((\[[\s\S]*\])\);?\s*$/.exec(raw)?.[1];
      const chunk=input && parse(input)?.[1];
      if (typeof chunk==="string") for (const line of chunk.split("\n")) {
        const json=/^[\da-z]+:([\[{].*)$/i.exec(line)?.[1];
        if (json && signature.test(json)) walk(parse(json));
      }
    }
  }
  if (provider==="ok") for (const el of document.querySelectorAll("[data-options]")) {
    const raw=el.getAttribute("data-options");
    if (!raw || raw.length>4*1024*1024) continue;
    const info=parse(raw)?.flashvars?.metadata;
    const row=typeof info==="string"?parse(info):info;
    if (object(row) && !blocked(row)) ok(row);
  }
  if (provider==="bilibili" && siteVideoPath) {
    const data=window.__playinfo__?.data;
    const route=siteVideoPath.slice(1).find(Boolean);
    if (route?.startsWith("BV") && biliInfo?.bvid && biliInfo.bvid!==route) return [];
    if (object(data) && !blocked(data)) bilibili(data);
  } else if (provider==="vk") {
    for (const row of list(window.playerParams?.params)) if (object(row) && !blocked(row)) vk(row);
  } else if (provider==="iqiyi") {
    const data=window.__playerdata__?.__dash?.data;
    if (object(data) && !blocked(data)) iqiyi(data);
  }
  if (provider==="threads" || provider==="facebook" || provider==="twitcasting") {
    const elements=[...document.querySelectorAll("video")];
    for (const video of elements) {
      const article=video.closest('article,[role="article"]'), urls=new Set();
      if (article) for (const a of article.querySelectorAll("a[href]")) {
        const p=ownPermalink(a.href);
        if (p) urls.add(p);
      }
      if (urls.size>1 || (!urls.size && elements.length!==1)) continue;
      let permalink=urls.values().next().value || ownPermalink(here), owner;
      if (provider==="twitcasting") {
        const movie=id(video.closest("[data-movie-id]")?.getAttribute("data-movie-id") || /\/movie\/(\d+)/.exec(path)?.[1]);
        const name=id(path.split("/").filter(Boolean)[0]);
        if (!movie || !name) continue;
        owner=movie; permalink="https://twitcasting.tv/"+name+"/movie/"+movie;
      } else if (provider==="facebook") {
        owner=id(permalink && /\/(\d+)\/?$/.exec(new URL(permalink).pathname)?.[1] || page.searchParams.get("v"));
        if (!permalink && owner) permalink="https://www.facebook.com/watch/?v="+owner;
      } else owner=id(permalink && /\/post\/([\w-]+)/.exec(new URL(permalink).pathname)?.[1]);
      if (!owner || !permalink || rows.some(row=>row.id===owner || row.page===permalink) ||
          (article?.querySelectorAll("video").length || 0)>1) continue;
      const sources=[];
      for (const node of [video,...video.querySelectorAll("source")]) {
        const u=web(node.currentSrc || node.src,here);
        if (!u) continue;
        const type=node.getAttribute("type") || "", pathname=new URL(u).pathname;
        const kind=/mpegurl/i.test(type) || /\.m3u8$/i.test(pathname)?"hls":/dash\+xml/i.test(type) || /\.mpd$/i.test(pathname)?"dash":
          /^(?:video\/(?:mp4|webm))$/i.test(type) || /\.(?:mp4|webm)$/i.test(pathname)?"file":"";
        if (kind) sources.push(source(u,kind));
      }
      const heading=article?.querySelector("h1,h2,h3");
      add({id:owner,page:permalink,title:video.getAttribute("title") || heading?.textContent || (elements.length===1?pageTitle:""),
        poster:video.poster,sources,captions:[...video.querySelectorAll('track[kind="captions"],track[kind="subtitles"]')].map(t=>caption(t))});
    }
  }
  return rows.filter(row=>!denied.has(row.id));
}
