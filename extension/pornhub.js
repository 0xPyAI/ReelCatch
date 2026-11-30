import {classifyMedia} from "./discovery.js";

export function pornhubVideoKey(value) {
  let url;
  try { url = new URL(value); } catch { return ""; }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !/(^|\.)pornhub\.(com|org|net)$/i.test(url.hostname)) return "";
  const key = ["/view_video.php","/video/show"].includes(url.pathname) ? url.searchParams.get("viewkey") : /^\/embed\/([a-z0-9]+)\/?$/i.exec(url.pathname)?.[1];
  return /^[a-z0-9]{1,64}$/i.test(key || "") ? key : "";
}

// Executed in the current watch document. The site's player variables live in the page's main world.
export async function publishedPornhubPlayer(expectedKey) {
  function currentKey() {
    const page = new URL(location.href);
    return /^\/(?:view_video\.php|video\/show)$/.test(page.pathname) ? page.searchParams.get("viewkey") : /^\/embed\/([a-z0-9]+)\/?$/i.exec(page.pathname)?.[1];
  }
  const protectedPlayer = () => !!document.querySelector("#lockedPlayer") || [...document.querySelectorAll("video")].some(v => v.mediaKeys);
  if (currentKey() !== expectedKey || protectedPlayer()) return null;
  const players = new Map();
  for (const name of Object.getOwnPropertyNames(window)) {
    if (!/^flashvars_\d+$/.test(name)) continue;
    const value = Object.getOwnPropertyDescriptor(window, name)?.value;
    if (Array.isArray(value?.mediaDefinitions)) players.set(name, value);
  }
  // Some builds keep their configuration in a lexical variable. Read the JSON literal without executing the script.
  for (const script of document.querySelectorAll("script:not([src])")) {
    const raw = script.textContent;
    if (!raw || raw.length > 1024 * 1024 || !raw.includes("mediaDefinitions")) continue;
    const declarations = /\b(?:var|let|const)\s+(flashvars_\d+)\s*=\s*(?=\{)/g;
    let match;
    while ((match = declarations.exec(raw))) {
      if (players.has(match[1])) continue;
      const start = declarations.lastIndex;
      let depth = 0, quoted = false;
      let i = start;
      for (; i < raw.length; i++) {
        const c = raw[i];
        if (quoted && c === "\\") { i++; continue; }
        if (c === '"') quoted = !quoted;
        if (quoted) continue;
        if (c === "{") depth++;
        if (c === "}" && --depth === 0) {
          try {
            const value = JSON.parse(raw.slice(start, i + 1));
            if (Array.isArray(value.mediaDefinitions)) players.set(match[1], value);
          } catch { /* A non-JSON initializer can still publish its runtime object. */ }
          break;
        }
      }
      declarations.lastIndex = i + 1;
    }
  }
  const matched = [], attached = [], unlabelled = [];
  for (const [name, config] of players) {
    let key = config.viewkey || config.viewKey;
    if (!key && typeof config.link_url === "string") {
      try { key = new URL(config.link_url, location.href).searchParams.get("viewkey"); } catch { /* No permalink. */ }
    }
    if (key && key !== expectedKey) continue;
    if (key) matched.push(config);
    else if (document.getElementById("playerDiv_" + name.slice(10))) attached.push(config);
    else unlabelled.push(config);
  }
  const candidates = matched.length ? matched : attached.length ? attached : unlabelled;
  if (candidates.length !== 1) return null;
  const config = candidates[0];
  const protectedSource = source => source?.drm || source?.keySystems || source?.is_drm_protected || source?.licenseUrl;
  if (protectedSource(config)) return null;
  const rows = [], directories = new Set();
  function collect(entries, listed = false) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (protectedSource(entry) || typeof entry?.videoUrl !== "string" || !entry.videoUrl.trim() || entry.videoUrl.length > 8192) continue;
      let url;
      try { url = new URL(entry.videoUrl, location.href); } catch { continue; }
      if (url.protocol !== "https:" || url.username || url.password) continue;
      if (/^\/video\/get_media\/?$/i.test(url.pathname)) {
        if (!listed && !url.port && /(^|\.)pornhub\.(com|org|net)$/i.test(url.hostname)) directories.add(url.href);
        continue;
      }
      if (entry.remote === true && !/\.(?:m3u8|mp4|mpd|webm)$/i.test(url.pathname)) continue;
      const height = Number(/^(\d{2,5})p?$/i.exec(String(entry.quality ?? entry.height ?? ""))?.[1]) || undefined;
      rows.push({url:url.href, format:String(entry.format || "").toLowerCase(), width:Number(entry.width) || undefined,
        height, multiple:Array.isArray(entry.quality) && entry.quality.length > 1});
    }
  }
  collect(config.mediaDefinitions);
  await Promise.all([...directories].map(async address => {
    try {
      const response = await fetch(address, {credentials:"same-origin", redirect:"error", signal:AbortSignal.timeout(8000)});
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let text = "", bytes = 0;
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 512 * 1024) { await reader.cancel(); return; }
          text += decoder.decode(value, {stream:true});
        }
      } finally { reader.releaseLock(); }
      collect(JSON.parse(text + decoder.decode()), true);
    } catch { /* Direct sources remain usable when a format directory is unavailable. */ }
  }));
  if (!rows.length || currentKey() !== expectedKey || protectedPlayer()) return null;
  const meta = name => document.querySelector('meta[property="' + name + '"]')?.content;
  return {rows, title:meta("og:title") || config.video_title || document.title,
    poster:config.image_url || meta("og:image"), duration:Number(config.video_duration) || undefined};
}

export function pornhubItem(pageUrl, player) {
  const key = pornhubVideoKey(pageUrl);
  if (!key || !Array.isArray(player?.rows)) return;
  const mimeTypes = {hls:"application/vnd.apple.mpegurl", dash:"application/dash+xml", mp4:"video/mp4", webm:"video/webm"};
  const sources = new Map();
  for (const row of player.rows) {
    if (typeof row?.url !== "string" || sources.has(row.url)) continue;
    const format = classifyMedia(row.url) || classifyMedia(row.url, mimeTypes[row.format]);
    if (!format || format.mediaType === "audio") continue;
    const path = new URL(row.url).pathname;
    if (/^\/video\/get_media\/?$/i.test(path)) continue;
    // Each advertised quality can have its own master.m3u8 containing just that resolution.
    const master = format.kind !== "file" && (row.multiple || !row.height);
    const namedMaster = master && (row.multiple || /(?:^|\/)master(?:[._-]|$)/i.test(path));
    const mime = format.kind === "hls" ? mimeTypes.hls : format.kind === "dash" ? mimeTypes.dash : mimeTypes[format.ext];
    sources.set(row.url, {url:row.url, ...format, mime, height:master ? undefined : row.height, width:master ? undefined : row.width, master, namedMaster});
  }
  const choices = [...sources.values()].sort((a,b) => Number(!!b.namedMaster) - Number(!!a.namedMaster) ||
    Number(b.master) - Number(a.master) || (b.height || 0) - (a.height || 0) || Number(b.kind === "file") - Number(a.kind === "file"));
  if (!choices.length) return;
  const counts = new Map();
  for (const choice of choices) {
    const label = choice.ext + "-" + (choice.master ? "master" : choice.height || "source");
    const n = (counts.get(label) || 0) + 1;
    counts.set(label, n);
    choice.id = n === 1 ? label : label + "-" + n;
  }
  const first = choices[0];
  return {pornhubId:key, url:first.url, kind:first.kind, ext:first.ext, mediaType:first.mediaType, hasMaster:first.master,
    width:first.width, height:first.height, title:player.title, poster:player.poster, duration:player.duration, alternatives:choices};
}
