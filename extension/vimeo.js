export function vimeoPlayerId(value) {
  try {
    const url = new URL(value);
    if (url.origin === "https://player.vimeo.com" && !url.username && !url.password) {
      return /^\/video\/(\d{1,15})\/?$/.exec(url.pathname)?.[1] || "";
    }
  } catch { /* Other frames do not have a Vimeo player configuration. */ }
  return "";
}

// Runs in the Vimeo player frame. Return the playback sources for the current clip.
export function publishedVimeoMedia(expectedId, supplied) {
  const config = supplied || window.playerConfig;
  const video = config?.video, files = config?.request?.files;
  if (!files || String(video?.id) !== expectedId || video.drm || files.drm ||
      (!supplied && Array.from(document.querySelectorAll("video")).some(player => player.mediaKeys))) return null;

  function publishedUrl(raw) {
    if (typeof raw !== "string" || !raw || raw.length > 8192) return "";
    try {
      const url = new URL(raw, "https://player.vimeo.com/");
      if (url.protocol === "https:" && !url.port && !url.username && !url.password &&
          (/(?:^|\.)(?:vimeo\.com|vimeocdn\.com)$/.test(url.hostname) ||
           /^(?:vod-[\w-]+|gcs-vimeo)\.akamaized\.net$/.test(url.hostname))) return url.href;
    } catch { /* Incomplete player entries can appear during startup. */ }
    return "";
  }

  const alternatives = [], aliases = new Set();
  for (const kind of ["hls", "dash"]) {
    const group = files[kind];
    if (!group?.cdns || group.drm) continue;
    const cdns = Object.values(group.cdns);
    const suffix = kind === "hls" ? /\.m3u8$/i : /\.mpd$/i;
    let selected;
    for (const cdn of [group.cdns[group.default_cdn], ...cdns]) {
      for (const field of ["url", "avc_url", "fallback_url"]) {
        const url = publishedUrl(cdn?.[field]);
        // Some Vimeo DASH endpoints publish a proprietary JSON index instead of an MPD.
        if (!url || !suffix.test(new URL(url).pathname)) continue;
        aliases.add(url);
        selected ||= url;
      }
    }
    if (selected) alternatives.push({id:kind, url:selected, mime:kind === "hls" ? "application/vnd.apple.mpegurl" : "application/dash+xml"});
  }
  const progressive = Array.isArray(files.progressive) ? files.progressive : [];
  for (const file of [...progressive].sort((a,b) => (b?.height || 0) - (a?.height || 0))) {
    const url = publishedUrl(file?.url);
    if (!url || file.drm || aliases.has(url)) continue;
    const mime = file.mime || (/\.mp4$/i.test(new URL(url).pathname) ? "video/mp4" : "");
    if (!["video/mp4","video/webm"].includes(mime)) continue;
    aliases.add(url);
    alternatives.push({id:"file/" + (file.id || [mime, file.width, file.height, file.fps].join("/")),
      url, mime, width:file.width, height:file.height});
  }
  if (!alternatives.length) return null;
  const primary = alternatives[0];
  const captions = (Array.isArray(config.request.text_tracks) ? config.request.text_tracks : []).flatMap(t => {
    const url = publishedUrl(t?.url);
    return url && ["captions","subtitles"].includes(t.kind) ? [{url, language:t.lang, label:t.label, format:"vtt", default:t.default === true}] : [];
  });
  return {vimeoId:expectedId, url:primary.url, mime:primary.mime, width:primary.width, height:primary.height,
    title:video.title, duration:video.duration, poster:publishedUrl(video.thumbnail_url), captions, alternatives,
    sourceAliases:[...aliases].filter(url => !alternatives.some(s => s.url === url))};
}
