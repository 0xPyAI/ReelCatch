import {playerMediaRequest} from "./player-request.js";

export function sessionFor(pageUrl, mediaUrl, enabled) {
  if (!enabled) return "";
  try {
    const page = new URL(pageUrl), media = new URL(mediaUrl);
    return page.protocol === "https:" && media.origin === page.origin ? page.origin : "";
  } catch { return ""; }
}

export function mediaRequest(sessionOrigin = "", send = fetch) {
  return (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url || input.href);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Unsupported media URL.");
    const allowed = url.protocol === "https:" && url.origin === sessionOrigin;
    // A redirected credentialed request could otherwise move to a different origin.
    return send(input, {...init, credentials: allowed ? "include" : "omit", referrerPolicy: "no-referrer",
      ...(allowed ? {redirect: "error"} : {})});
  };
}

// An inline playlist belongs to its post URL. Track requests retain the ordinary fetch policy.
export function itemRequest(item, sessionOrigin = "", send = fetch) {
  let request = mediaRequest(item?.epornerId ? "" : sessionOrigin, send);
  if (item?.pornhubPage || item?.siteTransfer) request = playerMediaRequest(item, request);
  const playlist = item?.kind === "dash" ? item.inlineDash : item?.kind === "hls" && item.inlineHls;
  if (!playlist) return request;
  return (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url || input.href;
    let body;
    if (url === item.url) body = playlist;
    else if (item.kind === "hls" && url.includes("reelcatch_hls_variant=")) {
      const root = new URL(url);
      root.searchParams.delete("reelcatch_hls_variant");
      const base = new URL(item.url);
      if (root.origin === base.origin && root.pathname === base.pathname && root.searchParams.toString() === base.searchParams.toString()) {
        body = item.inlineHlsChildren?.find(child => child.url === url)?.body;
        if (!body) throw new Error("The selected embedded playlist is no longer available.");
      }
    }
    if (!body) return request(input, init);
    init.signal?.throwIfAborted();
    const type = item.kind === "hls" ? "application/vnd.apple.mpegurl" : "application/dash+xml";
    const response = new Response(body, {headers:{"Content-Type":type}});
    Object.defineProperty(response, "url", {value:url});
    return Promise.resolve(response);
  };
}
