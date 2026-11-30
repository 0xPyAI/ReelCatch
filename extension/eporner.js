const official = host => /^(?:www\.)?eporner\.com$/i.test(host);
function secure(value, base) {
  try {
    const url = new URL(value,base);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password) return url;
  } catch { /* Not a site link. */ }
}
export function epornerWatchId(value) {
  const u = secure(value);
  return u && official(u.hostname) && /^\/(?:video-|hd-porn\/|embed\/)([a-z0-9]{1,32})(?:\/|$)/i.exec(u.pathname)?.[1] || "";
}
export function epornerPlaceholderId(value) {
  const u = secure(value);
  return u?.hostname === "gvideo.eporner.com" && /^\/([A-Za-z0-9]{1,32})\/\1\.mp4$/.exec(u.pathname)?.[1] || "";
}
export function failedEpornerOriginal(job) {
  if (job.status !== "failed" || job.kind !== "file" || job.intent !== "download" || !/\.mp4$/i.test(job.filename || "")) return;
  const urls = String(job.error || "").match(/https:\/\/gvideo\.eporner\.com\/[a-z0-9]+\/[a-z0-9]+\.mp4(?=[\s:,)]|$)/gi) || [];
  const matches = [...new Set(urls.filter(epornerPlaceholderId))];
  if (matches.length === 1) return matches[0];
}
export function epornerRoute(value, key) {
  const u = secure(value,"https://www.eporner.com/");
  if (!u || !official(u.hostname)) return;
  const match = /^\/dload\/([a-z0-9]{1,32})\/(\d{2,5})\/([^/]+\.mp4)$/i.exec(u.pathname);
  if (!match || match[1] !== key) return;
  const height = Number(match[2]), av1 = /(?:^|[-_.])av1(?:[-_.]|$)/i.test(match[3]);
  return {id:"mp4-"+height+(av1 ? "-av1" : ""), kind:"file", ext:"mp4", mime:"video/mp4", url:u.href, height, codec:av1 ? "AV1" : undefined};
}
export const epornerLinkSet = links => [...new Set(links)].sort().join("\n");

async function probe(source, send, limit) {
  try {
    const response = await send(source.url,{credentials:"omit",referrerPolicy:"no-referrer",cache:"no-store",
      headers:{Range:"bytes=0-15"},signal:AbortSignal.timeout(9000)});
    const reader = response.body?.getReader();
    try {
      if (response.status === 429) { limit(response.headers.get("retry-after")); return; }
      const final = secure(response.url);
      if (final && official(final.hostname) && /^\/(?:login|signin)(?:\/|$)/.test(final.pathname)) return "login";
      if (!reader || !response.ok || /text\/html|application\/(?:xhtml|json)/i.test(response.headers.get("content-type") || "")) return;
      const signature = new Uint8Array(8);
      let length = 0;
      while (length < signature.length) {
        const {done,value} = await reader.read();
        if (done) return;
        const part = value.subarray(0,signature.length-length);
        signature.set(part,length); length += part.length;
      }
      if (String.fromCharCode(...signature.subarray(4)) === "ftyp") return "file";
    } finally { if (reader) await reader.cancel().catch(() => {}); }
  } catch { /* An inaccessible download is omitted without losing the other qualities. */ }
}

export const epornerRateMessage = until => "Eporner is temporarily limiting download requests (HTTP 429). Try again after " + new Date(until).toLocaleTimeString() + ".";

export function epornerResolver(send = fetch, now = Date.now, rememberLimit = () => {}) {
  const pending = new Map(), verified = new Map();
  let retryAt = 0;
  const limit = value => {
    const seconds = value && /^\d+$/.test(value) ? Number(value) : NaN;
    const until = Number.isFinite(seconds) ? now()+1000*seconds : Date.parse(value || "");
    retryAt = Math.max(retryAt,Number.isFinite(until) && until > now() ? until : now()+60000);
    rememberLimit(retryAt);
  };
  const limitMessage = () => epornerRateMessage(retryAt);
  return (key, links = [], fresh = false) => {
    if (typeof key !== "string" || !/^[a-z0-9]{1,32}$/i.test(key)) return Promise.reject(Error("Invalid Eporner video ID."));
    if (now() < retryAt) return Promise.reject(Error(limitMessage()));
    if (pending.has(key)) return pending.get(key);
    for (const [id,snapshot] of verified) if (snapshot.until <= now()) verified.delete(id);
    const supplied = links.map(href=>epornerRoute(href,key)).filter(Boolean);
    const fingerprint = epornerLinkSet(supplied.map(r=>r.url));
    const previous = verified.get(key);
    if (!fresh && previous && (!fingerprint || previous.fingerprint === fingerprint)) return Promise.resolve(previous.source);
    const collect = async () => {
      let candidates = supplied;
      if (!candidates.length) {
        const url = "https://www.eporner.com/video-" + key + "/";
        const response = await send(url,{credentials:"omit",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(12000)});
        if (response.status === 429) { limit(response.headers.get("retry-after")); await response.body?.cancel(); throw Error(limitMessage()); }
        if (!response.ok || (response.url && epornerWatchId(response.url) !== key)) throw Error("Open the original Eporner video page and scan again.");
        const html = await response.text();
        candidates = Array.from(html.matchAll(/\bhref\s*=\s*(["'])([^"']*\/dload\/[^"']+)\1/gi), match => epornerRoute(match[2].replace(/&amp;/g,"&"),key)).filter(Boolean);
      }
      candidates = [...new Map(candidates.map(c=>[c.id,c])).values()].sort((a,b)=> b.height-a.height || Number(!!a.codec)-Number(!!b.codec));
      const choices = [], locked = new Set();
      for (let i=0; i<candidates.length && now() >= retryAt; i+=2) {
        const batch = candidates.slice(i,i+2);
        const results = await Promise.all(batch.map(c=>probe(c,send,limit)));
        batch.forEach((c,n) => { if (results[n]==="file") choices.push(c); else if (results[n]==="login") locked.add(c.height); });
      }
      if (!choices.length) {
        if (now() < retryAt) throw Error(limitMessage());
        throw Error(locked.size ? "Eporner requires sign-in for its download links. Open the video page to download there." : "Eporner did not return a working MP4 download for this video.");
      }
      for (const c of choices) locked.delete(c.height);
      const first = choices[0];
      const source = {epornerId:key,kind:"file",ext:"mp4",mediaType:"video",url:first.url,height:first.height,hasMaster:false,
        alternatives:choices,epornerLoginHeights:[...locked]};
      if (now() < retryAt) source.notice = limitMessage();
      else {
        source.epornerCheckedUntil = now()+300000;
        source.epornerLinks = epornerLinkSet(candidates.map(r=>r.url));
        verified.set(key,{source,fingerprint:source.epornerLinks,until:source.epornerCheckedUntil});
      }
      return source;
    };
    const result = collect().finally(()=>pending.delete(key));
    pending.set(key,result);
    return result;
  };
}

export function recoverEporner(recipe, source) {
  const placeholder = epornerPlaceholderId(recipe.item.url);
  if (source.epornerId !== (placeholder || recipe.item.epornerId)) throw Error("The download belongs to a different Eporner video.");
  let route = source.alternatives.find(r => r.id === recipe.routeId || r.url === recipe.item.url);
  if (!route && !placeholder) throw Error("The selected Eporner quality is no longer available on the video page.");
  if (!route) route = source.alternatives.find(r => !recipe.options.qualityHeight || r.height <= recipe.options.qualityHeight) || source.alternatives.at(-1);
  const {bytes,filename,declaredSources,renditions, ...old} = recipe.item;
  const item = {...old,epornerId:source.epornerId,kind:"file",ext:"mp4",mediaType:"video",url:route.url,height:route.height,width:route.width};
  return {...recipe,item,routeId:route.id,renewed:true,options:{...recipe.options,choice:"auto"}};
}
