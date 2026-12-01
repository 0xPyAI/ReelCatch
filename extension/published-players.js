// Serialized by scripting.executeScript into the player frame's MAIN world.
// Observe the current item through existing player APIs; return plain media metadata.
export function publishedPlayerSources(playerIds) {
  const result = [], handled = new Set();
  const types = new Map(Object.entries({
    hls:"application/vnd.apple.mpegurl", m3u8:"application/vnd.apple.mpegurl", dash:"application/dash+xml", mpd:"application/dash+xml",
    mp4:"video/mp4", m4v:"video/x-m4v", webm:"video/webm", mov:"video/quicktime", mkv:"video/x-matroska", ogv:"video/ogg",
    m4a:"audio/mp4", mp3:"audio/mpeg", aac:"audio/aac", flac:"audio/flac", ogg:"audio/ogg", oga:"audio/ogg", opus:"audio/opus", wav:"audio/wav",
  }));
  function urlFor(raw) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 8192) return;
    try {
      const url = new URL(raw, document.baseURI);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
      url.hash = "";
      return url;
    } catch { /* A player can publish placeholders while a new item loads. */ }
  }
  function text(raw, length = 240) { return typeof raw === "string" ? raw.trim().slice(0, length) : ""; }
  function dimension(raw) {
    const n = typeof raw === "number" || typeof raw === "string" ? Number(raw) : 0;
    return Number.isSafeInteger(n) && n > 0 && n <= 32768 ? n : undefined;
  }
  function flagged(raw) {
    if (!raw || typeof raw !== "object") return false;
    if (raw.isAd === true || raw.ad === true || raw.encrypted === true || raw.withCredentials === true || raw.credentials === "include") return true;
    // Do not inspect or return request headers, playback keys, or license details.
    if (["headers", "httpHeaders", "requestHeaders"].some(name => Object.hasOwn(raw, name))) return true;
    return ["drm", "keySystems", "keySystemOptions", "protectionData"].some(name => {
      const value = raw[name];
      return value === true || typeof value === "string" && !!value || !!value && typeof value === "object" && Object.keys(value).length > 0;
    });
  }
  function fragment(url) {
    const path = url.pathname.split("/").pop();
    if (/\.(?:m4s|m4f|cmf[avt]|ts|mts|m2ts|ism[av]|frag|key)$/i.test(path)) return true;
    if (/^(?:init(?:ialization)?(?:[-_.].*)?|(?:seg(?:ment)?|chunk|frag(?:ment)?)[-_.]?(?:\d+|(?:stream|video|audio|v|a)\d*[-_.]\d+)(?:[-_.].*)?|(?:stream[-_]?\d+|audio|video)[-_.]init)\.(?:mp4|webm|m4[av]|aac)$/i.test(path)) return true;
    let from, to;
    for (const [k, v] of url.searchParams) {
      const key = k.toLowerCase().replace(/[-_]/g, "");
      if ((key === "range" || key === "byterange") && /^(?:bytes=)?\d+-\d*$/i.test(v)) return true;
      if (key === "startbyte" || key === "bytestart") from = v;
      if (key === "endbyte" || key === "byteend") to = v;
    }
    return /^\d+$/.test(from || "") && /^\d+$/.test(to || "");
  }
  function mimeFor(raw, url) {
    const type = text(raw, 160).split(";", 1)[0].trim().toLowerCase();
    if (["application/mpegurl", "application/x-mpegurl", "application/vnd.apple.mpegurl",
      "audio/mpegurl", "audio/x-mpegurl", "video/mpegurl", "video/x-mpegurl"].includes(type)) return types.get("hls");
    if (type === "application/dash+xml") return type;
    if (["video/mp2t", "audio/mp2t", "video/youtube", "video/vimeo"].includes(type)) return;
    if (/^(?:audio|video)\/[\w.+-]+$/.test(type) || type === "application/mp4" || type === "application/ogg") return type;
    if (types.has(type)) return types.get(type);
    if (type && !["application/octet-stream", "binary/octet-stream", "text/plain"].includes(type)) return;
    const ext = /\.([a-z0-9]{2,5})$/i.exec(url.pathname)?.[1].toLowerCase();
    return types.get(ext);
  }
  function sourcesOf(rows) {
    const sources = new Map();
    if (!Array.isArray(rows)) return [];
    for (const row of rows.slice(0, 64)) {
      if (!row || flagged(row)) continue;
      const url = urlFor(typeof row === "string" ? row : row.file || row.src);
      if (!url || fragment(url)) continue;
      const mime = mimeFor(row.type || row.mimeType, url);
      if (!mime) continue;
      // Only coalesce variants which the player itself supplies under both
      // schemes. Keep the complete hostname, port, path and query as the key.
      const key = url.href.slice(url.protocol.length);
      const previous = sources.get(key);
      if (previous && (previous.src === url.href || url.protocol === "http:")) continue;
      const source = {src:url.href, mime};
      const label = text(row.label, 80), dimensions = /\b(\d{2,5})\s*[x×]\s*(\d{2,5})\b/i.exec(label);
      const width = dimension(row.width) || dimension(dimensions?.[1]) || (previous?.mime === mime && previous.width);
      const height = dimension(row.height) || dimension(row.res) || dimension(dimensions?.[2]) || dimension(/\b(\d{2,4})p\b/i.exec(label)?.[1]) ||
        (previous?.mime === mime && previous.height);
      if (width) source.width = width;
      if (height) source.height = height;
      sources.set(key, source);
    }
    return [...sources.values()];
  }
  function captionsOf(rows) {
    const captions = new Map();
    if (!rows || !Number.isSafeInteger(rows.length) || rows.length < 0) return [];
    for (let i = 0; i < Math.min(rows.length, 32); i++) {
      const row = rows[i];
      if (!row || flagged(row)) continue;
      const kind = text(row.kind || row.track?.kind || "captions").toLowerCase();
      if (kind !== "captions" && kind !== "subtitles") continue;
      const url = urlFor(row.file || row.src);
      if (!url || captions.has(url.href)) continue;
      captions.set(url.href, {url:url.href, language:text(row.srclang || row.language || row.track?.language, 50) || "und",
        label:text(row.label || row.track?.label, 100), default:row.default === true});
    }
    return [...captions.values()];
  }
  function usable(el) {
    if (!el.isConnected || el.hidden || el.mediaKeys || el.closest("[hidden]")) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({opacityProperty:true, visibilityProperty:true})) return false;
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
    if (["jw-flag-ads", "jw-flag-ads-vpaid", "vjs-ad-playing"].some(name => el.classList.contains(name))) return false;
    return !Array.from(el.querySelectorAll("video, audio")).some(media => media.mediaKeys);
  }
  function add(el, provider, rows, title, poster, tracks) {
    const sources = sourcesOf(rows);
    if (!sources.length) return;
    const group = {player:provider, sources};
    const name = text(title) || text(el.getAttribute("aria-label")) || text(el.getAttribute("title"));
    if (name) group.title = name;
    const image = urlFor(poster);
    if (image) group.poster = image.href;
    const captions = captionsOf(tracks);
    if (captions.length) group.captions = captions;
    handled.add(el);
    result.push(group);
  }

  const requested = Array.isArray(playerIds) ? new Set(playerIds.filter(id => typeof id === "string" && id)) : null;
  if (requested && !requested.size) return result;
  const selector = ".jwplayer, .video-js, video-js", elements = new Set(), scopes = [document];
  for (const scope of scopes) {
    if (requested) {
      for (const id of requested) {
        const el = scope.getElementById(id);
        if (!el?.matches(selector)) continue;
        requested.delete(id);
        if (usable(el)) elements.add(el);
      }
      if (!requested.size) break;
    } else {
      for (const el of scope.querySelectorAll(selector)) if (usable(el)) elements.add(el);
    }
    // Document lookup stops at a shadow boundary. Only walk host elements
    // when the requested IDs are still missing or a full scan was requested.
    for (const host of scope.querySelectorAll("*")) if (host.shadowRoot) scopes.push(host.shadowRoot);
  }
  const jw = new Set([...elements].filter(el => el.matches(".jwplayer")));
  if (jw.size && typeof window.jwplayer === "function") {
    // JW's string/element overload can construct an uninitialized player.
    // Numeric lookup only returns an existing instance. Match its actual DOM root.
    const visited = new Set(), countedScopes = new Set(scopes);
    let lookupLimit = 16 + 2 * scopes.reduce((n, scope) => n + scope.querySelectorAll(".jwplayer").length, 0);
    for (let i = 0; i < lookupLimit && jw.size; i++) {
      let api;
      try { api = window.jwplayer(i); } catch { break; }
      if (!api || visited.has(api) || typeof api.getContainer !== "function") break;
      visited.add(api);
      try {
        const root = api.getContainer();
        const scope = root?.getRootNode?.();
        if (scope?.host && !countedScopes.has(scope)) {
          countedScopes.add(scope);
          lookupLimit += 2 * scope.querySelectorAll(".jwplayer").length;
        }
        if (!jw.delete(root) || typeof api.getPlaylistItem !== "function") continue;
        const item = api.getPlaylistItem();
        if (!item || flagged(item)) continue;
        const rows = Array.isArray(item.sources) && item.sources.length ? item.sources : [item];
        add(root, "jwplayer", rows, item.title, item.image, item.tracks);
      } catch { /* A disposed or partially initialized player cannot supply its item. */ }
    }
  }
  for (const root of elements) {
    if (handled.has(root) || !root.matches(".video-js, video-js") || typeof window.videojs?.getPlayer !== "function") continue;
    try {
      const api = window.videojs.getPlayer(root);
      if (!api || api.el?.() !== root || api.isDisposed?.() || api.ads?.isInAdMode?.() || api.ads?.inAdBreak?.()) continue;
      const rows = api.currentSources?.();
      if (!Array.isArray(rows) || !rows.length) continue;
      const media = api.getMedia?.();
      if (flagged(media)) continue;
      // Brightcove supplies the current clip's descriptive fields through
      // mediainfo. An element's accessibility label often only says "Video Player".
      const brightcove = api.mediainfo;
      const poster = urlFor(brightcove?.poster)?.href || api.poster?.() || media?.poster;
      add(root, "videojs", rows, text(brightcove?.name) || media?.title, poster,
        media?.textTracks?.length ? media.textTracks : api.remoteTextTrackEls?.());
    } catch { /* Other initialized players in this document can still be read. */ }
  }
  return result;
}
