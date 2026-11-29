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
