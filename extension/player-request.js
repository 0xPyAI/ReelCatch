import {extensionApi} from "./platform.js";

const tabClosed = "Keep the original video tab open while ReelCatch reads this source.";

// Only the watch document can make this site's ordinary cross-origin player requests.
// The extension reads the response through the same CORS and referrer policy as the player.
export async function inPlayerDocument(key, id, operation, request) {
  const mapKey = Symbol.for("reelcatch.playerTransfers");
  let active = globalThis[mapKey];
  if (!active) {
    active = globalThis[mapKey] = new Map();
    globalThis.addEventListener("pagehide", () => {
      for (const entry of active.values()) entry.controller.abort();
      active.clear();
    });
  }
  if (operation === "close") {
    active.get(id)?.controller.abort();
    active.delete(id);
    return {};
  }
  try {
    if (operation === "open") {
      const here = new URL(location.href), protectedPlayer = [...document.querySelectorAll("video")].some(v => v.mediaKeys);
      let credentials = "omit";
      if (key === "tiktok") {
        // TikTok's video servers answer only its own pages, with the page's cookies. Only TikTok media hosts are read here.
        const target = new URL(request.url);
        if (here.protocol !== "https:" || !/(^|\.)tiktok\.com$/i.test(here.hostname) || protectedPlayer || target.protocol !== "https:" ||
            target.username || target.password || !/(^|\.)(?:tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokv\.com|tiktokv\.us)$/i.test(target.hostname)) {
          throw Error("Reopen the TikTok page to download this video.");
        }
        credentials = "include";
      } else {
        const current = /^\/(?:view_video\.php|video\/show)$/.test(here.pathname) ? here.searchParams.get("viewkey") : /^\/embed\/([a-z0-9]+)\/?$/i.exec(here.pathname)?.[1];
        if (here.protocol !== "https:" || !/(^|\.)pornhub\.(com|org|net)$/i.test(here.hostname) || current !== key ||
            document.querySelector("#lockedPlayer") || protectedPlayer) {
          throw Error("Reopen the original video page to download this source.");
        }
      }
      const entry = {controller:new AbortController()};
      active.set(id,entry);
      const response = await fetch(request.url, {method:request.method, headers:request.headers,
        credentials, cache:request.cache, signal:entry.controller.signal});
      entry.reader = response.body?.getReader();
      const hasBody = !!entry.reader;
      if (!hasBody) active.delete(id);
      return {status:response.status, headers:[...response.headers], url:response.url, hasBody};
    }
    const entry = active.get(id);
    if (!entry?.reader) throw Error("The player request has ended.");
    // Keep IPC bounded and let the consumer request the next block after it writes this one.
    const output = new Uint8Array(256 * 1024);
    let length = 0, done = false;
    while (length < output.length) {
      if (!entry.rest?.length) {
        const next = await entry.reader.read();
        if (next.done) { done = true; active.delete(id); break; }
        entry.rest = next.value;
      }
      const take = Math.min(output.length - length,entry.rest.length);
      output.set(entry.rest.subarray(0,take),length);
      entry.rest = entry.rest.subarray(take);
      length += take;
    }
    const bytes = output.subarray(0,length);
    let data;
    if (bytes.toBase64) data = bytes.toBase64();
    else {
      let binary = "";
      for (let i = 0; i < length; i += 0x4000) binary += String.fromCharCode(...bytes.subarray(i,i+0x4000));
      data = btoa(binary);
    }
    return {data, done};
  } catch (error) {
    active.get(id)?.controller.abort();
    active.delete(id);
    return {error:error.message};
  }
}

export async function runPlayerCommand({page, id, operation, request}) {
  const target = page.documentId ? {tabId:page.tabId, documentIds:[page.documentId]} : {tabId:page.tabId, frameIds:[page.frameId]};
  const [reply] = await extensionApi().scripting.executeScript({target, world:"MAIN", func:inPlayerDocument,
    args:[page.key, id, operation, request || null]}).catch(() => []);
  if (!reply?.result || reply.result.error) throw Error(reply?.result?.error || tabClosed);
  return reply.result;
}

export function playerMediaRequest(item, fallback) {
  const page = item.pornhubPage || item.siteTransfer, source = new URL(item.url), tiktok = page?.key === "tiktok";
  const cdn = host => tiktok ? /(^|\.)(?:tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokv\.com|tiktokv\.us)$/i.test(host) : /(^|\.)phncdn\.com$/i.test(host);
  const api = extensionApi();
  const dispatch = api.scripting?.executeScript ? runPlayerCommand : async command => {
    const reply = await api.runtime.sendMessage({type:"PLAYER_TRANSFER", command});
    if (!reply?.ok) throw Error(reply?.error || tabClosed);
    return reply.data;
  };
  return async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url || input.href);
    const method = init.method || input.method || "GET";
    const samePackage = !url.username && !url.password && url.protocol === "https:" &&
      (url.href === source.href || (tiktok && cdn(url.hostname)) || (item.kind !== "file" && (url.origin === source.origin || (cdn(source.hostname) && cdn(url.hostname)))));
    if (!samePackage || !["GET","HEAD"].includes(method)) return fallback(input, init);
    const id = crypto.randomUUID(), signal = init.signal || input.signal;
    const command = (operation,request) => dispatch({page,id,operation,request});
    let finished = false;
    const finish = () => {
      finished = true;
      signal?.removeEventListener("abort",close);
      globalThis.removeEventListener?.("pagehide",close);
    };
    const close = () => {
      if (finished) return;
      finish();
      return command("close").catch(() => {});
    };
    signal?.throwIfAborted();
    signal?.addEventListener("abort",close,{once:true});
    globalThis.addEventListener?.("pagehide",close,{once:true});
    try {
      const headers = [...new Headers(init.headers || input.headers)].filter(([name]) =>
        ["range","if-range","if-none-match","if-modified-since"].includes(name));
      const opened = await command("open",{url:url.href,method,headers,cache:init.cache || "default"});
      if (signal?.aborted) { await command("close").catch(() => {}); signal.throwIfAborted(); }
      if (!opened.hasBody) finish();
      const body = opened.hasBody ? new ReadableStream({
        async pull(controller) {
          try {
            const {data,done} = await command("read");
            if (data) controller.enqueue(Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) : Uint8Array.from(atob(data),c=>c.charCodeAt(0)));
            if (done) { finish(); controller.close(); }
          } catch (error) { await close(); controller.error(signal?.reason || error); }
        },
        cancel:close
      },{highWaterMark:0}) : null;
      const result = new Response(body,{status:opened.status,headers:opened.headers});
      Object.defineProperty(result,"url",{value:opened.url});
      return result;
    } catch (error) { await close(); throw signal?.reason || error; }
  };
}
