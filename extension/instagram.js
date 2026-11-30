export function instagramPostCode(value) {
  let url;
  try { url = new URL(value); } catch { return ""; }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !/^(?:(?:www|m)\.)?instagram\.com$/i.test(url.hostname)) return "";
  return /^\/(?:[\w.]+\/)?(?:p|reels?|tv)\/([\w-]{5,64})(?:\/embed(?:\/captioned)?)?\/?$/.exec(url.pathname)?.[1] || "";
}

// Injected into the isolated content-script world to read media published for this post.
export async function publishedInstagramMedia(codes, readPermalink = false) {
  const posts = new Map();
  for (const code of typeof codes === "string" ? [codes] : codes) {
    if (/^[\w-]{5,64}$/.test(code)) posts.set(code, {code, found:new Map(), protectedSlides:new Set()});
  }
  function cdn(value) {
    if (typeof value !== "string" || value.length > 8192) return "";
    try {
      const u = new URL(value);
      if (u.protocol === "https:" && !u.port && !u.username && !u.password &&
          /(?:^|\.)(?:cdninstagram\.com|fbcdn\.net|instagram\.com)$/i.test(u.hostname) &&
          !["bytestart","byteend","range"].some(key => u.searchParams.has(key))) return u.href;
    } catch { /* The publisher can omit a URL. */ }
    return "";
  }
  function collect(post, row, parent, index, carousel) {
    const {code, found, protectedSlides} = post;
    if (!row || protectedSlides.has(index)) return;
    if (row.is_video === false || row.media_type === 1) { post.matched = true; return; }
    const xml = row.video_dash_manifest || row.dash_info?.video_dash_manifest;
    if (row.is_drm_protected || row.has_drm || (typeof xml === "string" && /<(?:[\w.-]+:)?ContentProtection(?:\s|\/?>)/i.test(xml))) {
      post.matched = true;
      protectedSlides.add(index);
      found.delete(index);
      return;
    }
    const earlier = found.get(index);
    let inlineDash = earlier?.inlineDash;
    const children = new Set(earlier?.manifestChildren);
    const files = new Map((earlier?.renditions || []).map(file => [file.url, file]));
    for (const version of [...(Array.isArray(row.video_versions) ? row.video_versions : []), {url:row.video_url}]) {
      const url = cdn(version?.url);
      if (!url) continue;
      const file = files.get(url) || {id:"mp4-" + (files.size + 1), url, kind:"file", ext:"mp4"};
      file.width ||= Number(version.width) || undefined;
      file.height ||= Number(version.height) || undefined;
      files.set(url, file);
      children.add(url);
    }
    if (!inlineDash && typeof xml === "string" && xml.length <= 256 * 1024 && !/<!DOCTYPE\b/i.test(xml)) {
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      const tags = name => Array.from(doc.getElementsByTagNameNS("*", name));
      const bases = tags("BaseURL").map(node => cdn(node.textContent.trim()));
      // Instagram's static MPDs publish complete track addresses with SegmentBase indexing.
      if (doc.documentElement.localName === "MPD" && doc.documentElement.getAttribute("type") !== "dynamic" &&
          !tags("parsererror").length && !tags("ContentProtection").length && tags("Period").length === 1 &&
          !tags("SegmentTemplate").length && !tags("SegmentList").length && bases.length && bases.every(Boolean) &&
          tags("Representation").length && tags("Representation").every(rep => Array.from(rep.children).some(n => n.localName === "BaseURL"))) {
        inlineDash = xml;
        for (const url of bases) children.add(url);
      }
    }
    if (!inlineDash && !files.size) return;
    const renditions = [...files.values()].sort((a,b) => (b.height || 0) - (a.height || 0));
    const picture = row.image_versions2?.candidates;
    const poster = (Array.isArray(picture) && (picture.find(p => p?.width >= 320 && p.width <= 720 && cdn(p.url)) ||
      picture.find(p => cdn(p?.url)))?.url) || row.display_url || row.thumbnail_src;
    const caption = row.caption?.text || parent.caption?.text || parent.edge_media_to_caption?.edges?.[0]?.node?.text;
    const label = typeof caption === "string" && Array.from(caption.trim().split(/\r?\n/,1)[0]).slice(0,72).join("").trimEnd();
    const suffix = carousel ? " (" + (index + 1) + ")" : "";
    const title = label ? label + suffix : earlier?.title || "Instagram " + code + suffix;
    const postUrl = "https://www.instagram.com/p/" + code + "/" + (carousel ? "?img_index=" + (index + 1) : "");
    const item = {instagramId:"instagram/" + code + "/" + (index + 1), url:inlineDash ? postUrl : renditions[0].url,
      kind:inlineDash ? "dash" : "file", ext:inlineDash ? "mpd" : "mp4", mediaType:inlineDash ? "stream" : "video",
      title, poster:cdn(poster) || earlier?.poster || "", duration:Number(row.video_duration) || earlier?.duration, hasMaster:!!inlineDash,
      width:!inlineDash ? renditions[0].width : undefined, height:!inlineDash ? renditions[0].height : undefined,
      inlineDash, renditions, manifestChildren:[...children]};
    found.set(index, item);
  }
  function scanScript(script, onlyCode) {
    const raw = script.textContent;
    if (!raw || raw.length > 4 * 1024 * 1024 || (onlyCode && !raw.includes(onlyCode)) ||
        !/"(?:video_versions|video_dash_manifest|video_url|media_type|is_video)"/.test(raw)) return;
    let root;
    try { root = JSON.parse(raw); } catch { return; }
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (!node || typeof node !== "object") continue;
      const post = posts.get(node.code) || posts.get(node.shortcode);
      if (post && (!onlyCode || post.code === onlyCode)) {
        const slides = node.carousel_media || node.edge_sidecar_to_children?.edges?.map(edge => edge?.node);
        if (Array.isArray(slides)) slides.forEach((row, i) => collect(post, row, node, i, true));
        else collect(post, node, 0, false);
      }
      for (const child of Object.values(node)) if (child && typeof child === "object") pending.push(child);
    }
  }
  const selector = 'script[type="application/json"]';
  for (const script of document.querySelectorAll(selector)) scanScript(script, posts.size === 1 ? posts.keys().next().value : undefined);
  const items = [...posts.values()].flatMap(post => [...post.found.values()]);
  // In-app navigation can load the player without inserting the post's JSON scripts.
  // On rescan, read the same public permalink once. Keep the HTML inert and the request anonymous.
  const lookup = readPermalink === true ? [...posts.keys()] : readPermalink || [];
  const missing = lookup.filter(code => posts.has(code) && !posts.get(code).found.size && !posts.get(code).matched);
  if (missing.length) {
    const cacheKey = Symbol.for("reelcatch.instagramPermalink");
    if (!(globalThis[cacheKey] instanceof Map)) globalThis[cacheKey] = new Map();
    const cache = globalThis[cacheKey];
    for (const [code, entry] of cache) if (Date.now() - entry.time >= 30000) cache.delete(code);
    async function publicPost(code) {
      const res = await fetch(new URL("/p/" + code + "/", location.origin).href,
        {credentials:"omit", referrerPolicy:"no-referrer", redirect:"error", signal:AbortSignal.timeout(8000)});
      const limit = 4 * 1024 * 1024;
      if (!res.ok || !res.body || !/^text\/html\b/i.test(res.headers.get("content-type") || "") || Number(res.headers.get("content-length")) > limit) {
        await res.body?.cancel(); return [];
      }
      const reader = res.body.getReader(), parts = [];
      let bytes = 0;
      try {
        for (;;) {
          const {value,done} = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > limit) return [];
          parts.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      const template = document.createElement("template");
      template.innerHTML = await new Blob(parts).text();
      for (const script of template.content.querySelectorAll(selector)) scanScript(script, code);
      return [...posts.get(code).found.values()];
    }
    const queue = missing.values();
    await Promise.all(Array.from({length:Math.min(3, missing.length)}, async () => {
      for (const code of queue) {
        if (!cache.has(code)) cache.set(code, {time:Date.now(), result:publicPost(code).catch(() => [])});
        items.push(...await cache.get(code).result);
      }
    }));
  }
  return items;
}
