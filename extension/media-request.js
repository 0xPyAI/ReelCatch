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

// An inline MPD belongs to its post URL. Its track URLs still use the normal media fetch policy.
export function itemRequest(item, sessionOrigin = "", send = fetch) {
  let request = mediaRequest(item?.epornerId ? "" : sessionOrigin, send);
  if (item?.pornhubPage) request = playerMediaRequest(item, request);
  if (item?.kind !== "dash" || !item.inlineDash) return request;
  return (input, init = {}) => {
    if (input !== item.url) return request(input, init);
    init.signal?.throwIfAborted();
    return Promise.resolve(new Response(item.inlineDash, {headers:{"Content-Type":"application/dash+xml"}}));
  };
}
