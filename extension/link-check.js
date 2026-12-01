// Publisher mirrors are interchangeable only within one explicitly declared resource.
export async function tryMediaMirrors(urls, signal, read) {
  let lastError;
  for (const url of urls) {
    signal?.throwIfAborted();
    try { return await read(url); }
    catch (error) {
      signal?.throwIfAborted();
      if ([401,402,403,407,429,451].includes(error.status) ||
          ["AbortError","NotAllowedError","QuotaExceededError","SecurityError","NotFoundError"].includes(error.name)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

async function readSample(address, offset, sniff, signal, request, publicCdn) {
    signal?.throwIfAborted();
    const res = await request(address, {headers:{Range:"bytes=" + offset + "-" + (offset + (sniff ? 15 : 0))}, cache:"no-store", signal,
      ...(publicCdn ? {credentials:"omit",referrerPolicy:"no-referrer"} : {})});
    const reader = res.body?.getReader();
    try {
      if (!res.ok || !reader) {
        const error = Object.assign(new Error("The media server returned HTTP " + res.status + "."),{status:res.status});
        error.restricted = [401,402,407,429,451].includes(res.status) || res.headers.has("www-authenticate") || res.headers.has("retry-after");
        if (publicCdn && res.status === 403 && !error.restricted && reader) {
          const body = (await reader.read()).value;
          const reason = body && new TextDecoder().decode(body.subarray(0,2048));
          error.restricted = /geo.?block|geo.?restrict|not.{0,30}(?:country|region)|territor|sign.?in|log.?in|authenticat|subscription|rate.?limit|\bDRM\b/i.test(reason || "");
        }
        throw error;
      }
      if (/text\/html|application\/(?:json|problem\+json)/i.test(res.headers.get("content-type") || "")) {
        throw new Error("The link returned a web page or error document.");
      }
      let first = await reader.read();
      if (!first.value?.byteLength) throw new Error("The media server returned an empty response.");
      if (sniff) {
        const header = new Uint8Array(8);
        let count = 0;
        while (first.value?.length) {
          const part = first.value.subarray(0,header.length-count);
          header.set(part,count); count += part.length;
          if (count === header.length) break;
          first = await reader.read();
        }
        const webm = count >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
        const mp4 = count === 8 && /^(ftyp|styp|moov|moof|free|skip|wide|mdat|sidx|uuid)$/.test(String.fromCharCode(...header.subarray(4)));
        if (!(webm || mp4)) throw new Error("The DASH mirror did not return recognizable MP4 or WebM media.");
      }
      let total;
      if (sniff && res.status === 206) {
        const span = /^bytes 0-(\d+)\/(\d+)$/i.exec(res.headers.get("content-range") || "");
        if (span && Number.isSafeInteger(Number(span[2])) && Number(span[1]) === Math.min(15,Number(span[2])-1)) total = Number(span[2]);
      }
      return {url:address,total};
    } finally {
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
}

export async function probeMediaSample(sample, signal, request) {
  const {url, offset = 0, mirrors = []} = sample, urls = [url,...mirrors];
  const sniff = (mirrors.length > 0 || sample.wholeFile) && offset === 0;
  if (!sample.publicCdns || !sniff) {
    return tryMediaMirrors(urls,signal,address => readSample(address,offset,sniff,signal,request,false));
  }
  // Check the player's own public CDN locations independently before selecting a file server.
  const controller = new AbortController(), timeout = AbortSignal.timeout(5000);
  const active = AbortSignal.any([controller.signal,timeout,...(signal ? [signal] : [])]);
  active.throwIfAborted();
  const attempts = urls.map(address => readSample(address,offset,true,active,request,true).catch(error => {
    if (error.restricted) controller.abort(error);
    throw error;
  }));
  try {
    const response = await Promise.any(attempts);
    active.throwIfAborted();
    return response;
  } catch (error) {
    active.throwIfAborted();
    // All mirrors failed. Preserve the publisher's primary response, including an authorization denial.
    throw error.errors?.[0] || error;
  } finally { controller.abort(); }
}

export async function checkLink(item, options, signal, fetchMedia) {
  // A signed playlist can lend its query to the segments it lists. The sample requests use that same reader.
  if (item.kind === "hls") fetchMedia = (await import("./hls.js")).signedPlaylistFetch(fetchMedia);
  const request = (url, init) => fetchMedia(url, {...init, cache:"no-store"});
  if (fetchMedia.learn) request.learn = fetchMedia.learn;
  try {
    let samples = [{url:item.url, offset:0}];
    if (item.kind === "hls") samples = await (await import("./hls.js")).hlsSamples(item.url, options, signal, request);
    if (item.kind === "dash") samples = await (await import("./dash.js")).dashSamples(item.url, options, signal, request);
    for (const sample of samples) await probeMediaSample(sample,signal,fetchMedia);
    return {ok:true, message:item.kind === "file" ? "The file responded with media data." : "The selected playlist and its first media data are reachable."};
  } catch (error) {
    const status = Number(/HTTP (\d{3})/.exec(error.message)?.[1]);
    const messages = {401:"The site requires a signed-in session (HTTP 401).", 403:"The site declined this link (HTTP 403).", 404:"The site could not find this link (HTTP 404).", 410:"The site reports that this link is gone (HTTP 410)."};
    return {ok:false, message:messages[status] || (signal?.aborted ? "The link check timed out." : error.message)};
  }
}
