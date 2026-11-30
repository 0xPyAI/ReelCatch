export async function checkLink(item, options, signal, fetchMedia) {
  const request = (url, init) => fetchMedia(url, {...init, cache:"no-store"});
  try {
    let samples = [{url:item.url, offset:0}];
    if (item.kind === "hls") samples = await (await import("./hls.js")).hlsSamples(item.url, options, signal, request);
    if (item.kind === "dash") samples = await (await import("./dash.js")).dashSamples(item.url, options, signal, request);
    for (const {url, offset} of samples) {
      const res = await fetchMedia(url, {headers:{Range:"bytes=" + offset + "-" + offset}, cache:"no-store", signal});
      const reader = res.body?.getReader();
      try {
        if (!res.ok || !reader) throw new Error("The media server returned HTTP " + res.status + ".");
        if (/text\/html|application\/(?:json|problem\+json)/i.test(res.headers.get("content-type") || "")) {
          throw new Error("The link returned a web page or error document.");
        }
        if (!(await reader.read()).value?.byteLength) throw new Error("The media server returned an empty response.");
      } finally { if (reader) await reader.cancel().catch(() => {}); }
    }
    return {ok:true, message:item.kind === "file" ? "The file responded with media data." : "The selected playlist and its first media data are reachable."};
  } catch (error) {
    const status = Number(/HTTP (\d{3})/.exec(error.message)?.[1]);
    const messages = {401:"The site requires a signed-in session (HTTP 401).", 403:"The site declined this link (HTTP 403).", 404:"The site could not find this link (HTTP 404).", 410:"The site reports that this link is gone (HTTP 410)."};
    return {ok:false, message:messages[status] || (signal.aborted ? "The link check timed out." : error.message)};
  }
}
