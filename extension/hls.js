import {
  BufferSource, Conversion, CustomPathedSource, HLS_FORMATS, Input,
  Mp4OutputFormat, Output, StreamTarget, UrlSource,
} from "./vendor/mediabunny.mjs";

const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
const PARALLEL_REQUESTS = 5;
const MAX_BUFFERED_SEGMENT = 4 * 1024 * 1024;
const drmMessage = "This HLS stream declares DRM protection. DRM-protected streams cannot be saved.";
const liveMessage = "This HLS stream is live or unfinished. Try again after the broadcast ends.";

function httpUrl(value, base) {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("The playlist contains an unsupported media URL.");
  }
  return url.href;
}

// HLS quoted strings can contain commas (for example the CODECS attribute).
function attributes(line, strict = false) {
  const text = line.slice(line.indexOf(":") + 1);
  const fields = new Map();
  let end = 0;
  for (const match of text.matchAll(/(?:^|,)([A-Z0-9-]+)=("[^"]*"|[^,"]*)/g)) {
    const [full, name, value] = match;
    if (strict && (match.index !== end || fields.has(name))) throw new Error("The HLS key tag is malformed.");
    end = match.index + full.length;
    fields.set(name, value.replace(/^"|"$/g, ""));
  }
  if (strict && end !== text.length) throw new Error("The HLS key tag is malformed.");
  return fields;
}

function playbackKeyTag(line, base, keyUrls) {
  const fields = attributes(line, true);
  const method = fields.get("METHOD");
  const sessionKey = line.startsWith("#EXT-X-SESSION-KEY:");
  if ((fields.get("KEYFORMAT") ?? "identity") !== "identity") throw new Error(drmMessage);
  if (method === "NONE") {
    if (sessionKey || fields.size !== 1) throw new Error("The HLS playlist has an invalid METHOD=NONE key tag.");
    return "#EXT-X-KEY:METHOD=NONE";
  }
  if (method === "SAMPLE-AES" || method === "SAMPLE-AES-CTR") {
    throw new Error("This HLS stream uses unsupported SAMPLE-AES sample encryption.");
  }
  if (method !== "AES-128") throw new Error("This HLS encryption method is unsupported.");
  if (!(fields.get("KEYFORMATVERSIONS") ?? "1").split("/").includes("1")) {
    throw new Error("This HLS stream requests an unsupported playback key format version.");
  }
  const path = fields.get("URI");
  if (!path) throw new Error("The HLS playlist did not provide an AES-128 playback key URL.");
  let url;
  try { url = httpUrl(path, base); } catch { throw new Error("The HLS playback key must use an HTTP or HTTPS URL."); }
  const iv = fields.get("IV");
  if (iv !== undefined && !/^0x[0-9a-f]{1,32}$/i.test(iv)) throw new Error("The HLS playlist has an invalid AES-128 IV.");

  // Session keys are preload hints. The child media playlists specify which
  // key and IV apply to each segment, including rotation and clear segments.
  if (sessionKey) return null;
  keyUrls.add(url);
  return `#EXT-X-KEY:METHOD=AES-128,URI="${url}"${iv ? ",IV=" + iv : ""}`;
}

async function readPlaybackKey(url, signal) {
  const timeout = AbortSignal.timeout(30000);
  let response;
  try {
    response = await fetch(url, {
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      signal: AbortSignal.any([signal, timeout]),
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(timeout.aborted ? "The HLS playback key request timed out." : "The HLS playback key could not be reached.");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    const reason = response.status === 401 || response.status === 403 ? "denied access to" : "did not provide";
    throw new Error(`The site ${reason} the HLS playback key (HTTP ${response.status}).`);
  }
  const invalidKey = "The HLS playback key must contain exactly 16 bytes.";
  const key = new Uint8Array(16);
  const reader = response.body.getReader();
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > key.length) {
        await reader.cancel();
        throw new Error(invalidKey);
      }
      key.set(value, length);
      length += value.length;
    }
    if (length !== key.length) throw new Error(invalidKey);
    return new BufferSource(key);
  } finally {
    reader.releaseLock();
  }
}

async function playlistText(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`The site returned HTTP ${response.status} for the HLS playlist.`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_PLAYLIST_BYTES) {
        await reader.cancel();
        throw new Error("The HLS playlist is too large to read.");
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}

async function readPlaylist(url, signal, inherited = new Map()) {
  const timeout = AbortSignal.timeout(30000);
  const response = await fetch(httpUrl(url), {
    credentials: "omit",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const finalUrl = httpUrl(response.url);
  const raw = (await playlistText(response)).trim().split(/\r\n|[\r\n]/);
  if (raw[0].trim() !== "#EXTM3U") {
    throw new Error("The site did not return an HLS playlist.");
  }
  const definitions = new Map();
  const keyUrls = new Set();
  const lines = [];
  let expandedSize = 0;
  for (const rawLine of raw) {
    const line = rawLine.trim();
    if (!line || (line.startsWith("#") && !line.startsWith("#EXT"))) continue;
    const expanded = line.replace(/\{\$([\w-]+)\}/g, (_, name) => {
      const value = definitions.get(name);
      if (value === undefined) throw new Error("The HLS playlist contains an undefined variable.");
      expandedSize += value.length;
      if (expandedSize > MAX_PLAYLIST_BYTES) throw new Error("The expanded HLS playlist is too large.");
      return value;
    });
    if (expanded.startsWith("#EXT-X-DEFINE:")) {
      const fields = attributes(expanded);
      const name = fields.get("NAME") ?? fields.get("IMPORT") ?? fields.get("QUERYPARAM");
      const value = fields.has("IMPORT") ? inherited.get(name)
        : fields.has("QUERYPARAM") ? new URL(finalUrl).searchParams.get(name) : fields.get("VALUE");
      if (!name || value == null || definitions.has(name) || /[\r\n"]/.test(value)) {
        throw new Error("The HLS playlist contains an invalid variable definition.");
      }
      definitions.set(name, value);
    } else if (expanded.startsWith("#EXT-X-SESSION-KEY:") || expanded.startsWith("#EXT-X-KEY:")) {
      const tag = playbackKeyTag(expanded, finalUrl, keyUrls);
      if (tag) lines.push(tag);
    } else {
      lines.push(expanded);
    }
  }
  return { url: finalUrl, lines, definitions, keyUrls };
}

function assertMediaPlaylist({ lines }) {
  if (!lines.some(line => line.startsWith("#EXTINF:"))) {
    throw new Error("The HLS playlist contains no complete media segments.");
  }
  if (!lines.includes("#EXT-X-ENDLIST")) throw new Error(liveMessage);
  if (lines.includes("#EXT-X-I-FRAMES-ONLY")) {
    throw new Error("This HLS playlist contains only preview frames.");
  }
}

function choices(playlist) {
  const variants = [];
  for (const [index, line] of playlist.lines.entries()) {
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const path = playlist.lines[index + 1];
    if (!path || path.startsWith("#")) throw new Error("An HLS quality is missing its playlist URL.");
    const fields = attributes(line);
    const height = Number(fields.get("RESOLUTION")?.split("x")[1]) || 0;
    const bitrate = Number(fields.get("AVERAGE-BANDWIDTH") ?? fields.get("BANDWIDTH")) || 0;
    const labels = [];
    if (height) labels.push(`${height}p`);
    if (bitrate >= 1e6) labels.push(`${Number((bitrate / 1e6).toFixed(2))} Mbps`);
    else if (bitrate > 0) labels.push(`${Math.round(bitrate / 1000)} kbps`);
    variants.push({
      id: `v-${variants.length}-${height}-${bitrate}`, label: labels.join(" · ") || `Quality ${variants.length + 1}`,
      height, bitrate, fields, line, url: httpUrl(path, playlist.url),
    });
  }
  if (variants.length) return variants.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
  assertMediaPlaylist(playlist);
  return [{ id: "source", label: "Source quality", url: playlist.url }];
}

export async function inspectHls(url, signal) {
  return choices(await readPlaylist(url, signal)).map(({ id, label }) => ({ id, label }));
}

function replaceUri(line, value) {
  return line.replace(/([:,]URI=)("[^"]*"|[^,]*)/, (_, prefix) => `${prefix}"${value}"`);
}

function prepareSegments(playlist, resources, keyUrls) {
  assertMediaPlaylist(playlist);
  for (const key of playlist.keyUrls) keyUrls.add(key);
  const track = [];
  let byteRange;
  let previous;
  const register = (path, isSegment, range) => {
    const url = httpUrl(path, playlist.url);
    if (!resources.has(url)) resources.set(url, {url, segments: [], ranged: false});
    const resource = resources.get(url);
    if (range) resource.ranged = true;
    if (isSegment) {
      let start = 0, end = null;
      if (range) {
        const match = /^(\d+)(?:@(\d+))?$/.exec(range);
        if (!match) throw new Error("The HLS playlist contains an invalid byte range.");
        start = match[2] ? Number(match[2]) : previous?.resource === resource ? previous.end : null;
        end = start + Number(match[1]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
          throw new Error("The HLS playlist contains an invalid byte range.");
        }
      }
      const segment = {resource, track, index: track.length, start, end, done: false};
      resource.segments.push(segment);
      track.push(segment);
      previous = segment;
    }
    return url;
  };
  return playlist.lines.map(line => {
    if (!line.startsWith("#")) {
      const url = register(line, true, byteRange);
      byteRange = undefined;
      return url;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) byteRange = line.slice("#EXT-X-BYTERANGE:".length);
    if (line.startsWith("#EXT-X-MAP:")) {
      const fields = attributes(line);
      const path = fields.get("URI");
      if (!path) throw new Error("An HLS initialization segment is missing its URL.");
      return replaceUri(line, register(path, false, fields.get("BYTERANGE")));
    }
    return line;
  }).join("\n");
}

// Hold a slot until the response body has been consumed. A demuxer request
// takes priority over speculative work queued by a different rendition.
function requestSlots() {
  const waiting = [];
  let used = 0;
  function release() {
    const urgent = waiting.findIndex(waiter => waiter.job.required);
    const [waiter] = waiting.splice(urgent >= 0 ? urgent : 0, 1);
    if (!waiter) { used--; return; }
    waiter.signal.removeEventListener("abort", waiter.cancel);
    waiter.resolve(release);
  }
  return (job, signal) => {
    signal.throwIfAborted();
    if (used < PARALLEL_REQUESTS) {
      used++;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const waiter = {job, signal, resolve, cancel: () => {
        waiting.splice(waiting.indexOf(waiter), 1);
        reject(signal.reason);
      }};
      waiting.push(waiter);
      signal.addEventListener("abort", waiter.cancel, {once: true});
    });
  };
}

async function mediaResponse(url, init, allow416 = false) {
  const response = await fetch(url, {...init, credentials: "omit"});
  if (response.ok || (allow416 && response.status === 416)) return response;
  await response.body?.cancel();
  const error = new Error(`The site returned HTTP ${response.status} for an HLS segment.`);
  error.transient = [408, 500, 502, 503, 504].includes(response.status);
  throw error;
}

async function withMediaRetry(signal, run) {
  try {
    return await run();
  } catch (error) {
    signal.throwIfAborted();
    if (!(error.transient || error instanceof TypeError || error.name === "TimeoutError")) throw error;
    await new Promise((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, 250);
      signal.addEventListener("abort", cancel, {once: true});
    });
    return run();
  }
}

function segmentDownloads(resources, signal, onActivity) {
  let completed = 0, bytes = 0;
  const jobs = new Map();
  const acquire = requestSlots();
  const total = Array.from(resources.values()).reduce((n, r) => n + r.segments.length, 0);
  const report = () => {
    if (!signal.aborted) onActivity?.({phase: completed === total ? "assembling" : "fetching", completed, total, bytes});
  };
  const received = size => { bytes += size; report(); };
  function finish(segment) {
    if (segment.done) return;
    segment.done = true;
    completed++;
    report();
  }
  report();

  async function bufferSegment(resource, active, touch) {
    const response = await mediaResponse(resource.url, {signal: active});
    touch();
    const promised = response.headers.has("Content-Encoding") ? NaN : Number(response.headers.get("Content-Length") ?? NaN);
    const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
    const partial = response.status === 206 && !(range && Number(range[1]) + 1 === Number(range[2]));
    if (promised > MAX_BUFFERED_SEGMENT || partial) {
      await response.body?.cancel();
      resource.streaming = true;
      return null;
    }
    if (!response.body) throw new Error("The site returned an empty HLS segment.");
    const reader = response.body.getReader();
    const preallocated = Number.isSafeInteger(promised) && promised > 0 ? new Uint8Array(promised) : null;
    const parts = [];
    let size = 0;
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        touch();
        size += value.length;
        received(value.length);
        if (size > MAX_BUFFERED_SEGMENT) {
          await reader.cancel();
          resource.streaming = true;
          return null;
        }
        if (preallocated) {
          if (size > preallocated.length) throw new Error("An HLS segment exceeded its declared size.");
          preallocated.set(value, size - value.length);
        } else {
          parts.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (!size || (Number.isFinite(promised) && promised !== size)) {
      const error = new Error("The site returned an incomplete HLS segment.");
      error.transient = true;
      throw error;
    }
    const data = preallocated ?? (parts.length === 1 ? parts[0] : new Uint8Array(size));
    if (parts.length > 1) {
      let offset = 0;
      for (const part of parts) { data.set(part, offset); offset += part.length; }
    }
    for (const segment of resource.segments) finish(segment);
    return data;
  }

  // Keep shared byte-range files as a single seekable source. A server that
  // ignores Range can then serve all its slices from a single sequential GET.
  function streamingSource(resource) {
    const ranges = resource.segments.slice().sort((a, b) => a.start - b.start);
    const spans = resource.spans ??= [];
    let next = 0;
    function cover(start, end, size) {
      if (start >= end || next === ranges.length) return;
      let i = 0;
      while (i < spans.length && spans[i][1] < start) i++;
      let j = i;
      while (j < spans.length && spans[j][0] <= end) {
        start = Math.min(start, spans[j][0]);
        end = Math.max(end, spans[j++][1]);
      }
      spans.splice(i, j - i, [start, end]);
      while (next < ranges.length) {
        const segment = ranges[next];
        const limit = segment.end ?? size;
        if (!segment.done && !(limit != null && spans.some(([a,b]) => a <= segment.start && b >= limit))) break;
        finish(segment);
        next++;
      }
    }
    return new UrlSource(resource.url, {
      parallelism: 1, maxCacheSize: 8 * 1024 * 1024, getRetryDelay: () => null,
      fetchFn: async (request, init) => {
        const active = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
        const release = await acquire({required: true}, active);
        let released = false;
        const free = () => { if (!released) { released = true; release(); } };
        try {
          const response = await withMediaRetry(active, () => mediaResponse(request, {...init, signal: active}, true));
          if (!response.body || !response.ok) { free(); return response; }
          const range = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(response.headers.get("Content-Range") ?? "");
          const requested = /^bytes=(\d+)-/.exec(new Headers(init.headers).get("Range") ?? "");
          let pos = range ? Number(range[1]) : response.status === 206 && requested ? Number(requested[1]) : 0;
          const length = range?.[2] ?? (response.status === 200 ? response.headers.get("Content-Length") : null);
          const size = length && length !== "*" && !response.headers.has("Content-Encoding") ? Number(length) : null;
          const reader = response.body.getReader();
          active.addEventListener("abort", free, {once: true});
          const close = () => { active.removeEventListener("abort", free); free(); };
          const body = new ReadableStream({
            async pull(controller) {
              try {
                const {value, done} = await reader.read();
                if (done) {
                  if (response.status === 200 && size === null) cover(0, pos, pos);
                  close(); controller.close(); return;
                }
                received(value.length);
                cover(pos, pos + value.length, size);
                pos += value.length;
                controller.enqueue(value);
              } catch (error) { close(); controller.error(error); }
            },
            cancel(reason) { close(); return reader.cancel(reason); },
          });
          return new Response(body, response);
        } catch (error) { free(); throw error; }
      },
    });
  }

  function queue(resource, required) {
    const previous = jobs.get(resource);
    if (previous) { previous.required ||= required; return previous; }
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const job = {required, controller};
    job.promise = (async () => {
      const release = await acquire(job, active);
      try {
        return await withMediaRetry(active, async () => {
          const idle = new AbortController();
          let timer;
          const touch = () => {
            clearTimeout(timer);
            timer = setTimeout(() => idle.abort(new DOMException("The HLS segment stopped responding.", "TimeoutError")), 45000);
          };
          touch();
          try { return await bufferSegment(resource, AbortSignal.any([active, idle.signal]), touch); }
          finally { clearTimeout(timer); }
        });
      }
      finally { release(); }
    })();
    // A speculative transfer may fail before the demuxer requests it. The
    // original promise retains that error and delivers it on demand.
    job.promise.catch(() => {});
    jobs.set(resource, job);
    return job;
  }

  return async resource => {
    signal.throwIfAborted();
    const job = jobs.get(resource) ?? (resource.streaming || resource.ranged ? null : queue(resource, true));
    if (job) job.required = true;
    const segment = resource.segments[0];
    if (segment && resource.segments.length === 1) {
      const {track, index} = segment;
      for (const [other, pending] of jobs) {
        const ahead = other.segments[0];
        if (!pending.required && ahead?.track === track && (ahead.index < index || ahead.index >= index + PARALLEL_REQUESTS)) {
          pending.controller.abort();
          jobs.delete(other);
        }
      }
      for (const following of track.slice(index + 1, index + PARALLEL_REQUESTS)) {
        if (!following.done && !following.resource.ranged && !following.resource.streaming) queue(following.resource, false);
      }
    }
    if (!job) return streamingSource(resource);
    try {
      const data = await job.promise;
      return data ? new BufferSource(data) : streamingSource(resource);
    } finally {
      if (jobs.get(resource) === job) jobs.delete(resource);
    }
  };
}

function preferredRendition(playlist, variant, type) {
  const group = variant.fields.get(type);
  if (!group) return null;
  const renditions = playlist.lines.filter(line => line.startsWith("#EXT-X-MEDIA:"))
    .map(line => ({ line, fields: attributes(line) }))
    .filter(({ fields }) => fields.get("TYPE") === type && fields.get("GROUP-ID") === group);
  if (!renditions.length) throw new Error(`The HLS ${type.toLowerCase()} rendition is missing.`);
  return renditions.find(r => r.fields.get("DEFAULT") === "YES")
    ?? renditions.find(r => r.fields.get("AUTOSELECT") === "YES") ?? renditions[0];
}

async function createInput(playlist, variant, signal, onActivity) {
  const buffers = new Map();
  const resources = new Map();
  const keyUrls = new Set();
  const encode = text => new TextEncoder().encode(text + "\n");
  if (variant.line) {
    const rootLines = ["#EXTM3U"];
    const children = new Set([variant.url]);
    for (const type of ["AUDIO", "VIDEO"]) {
      const rendition = preferredRendition(playlist, variant, type);
      if (!rendition) continue;
      const path = rendition.fields.get("URI");
      if (path) {
        const url = httpUrl(path, playlist.url);
        children.add(url);
        rootLines.push(replaceUri(rendition.line, url));
      } else {
        rootLines.push(rendition.line);
      }
    }
    await Promise.all(Array.from(children, async url => {
      const child = await readPlaylist(url, signal, playlist.definitions);
      buffers.set(url, encode(prepareSegments(child, resources, keyUrls)));
    }));
    rootLines.push(variant.line, variant.url);
    buffers.set(playlist.url, encode(rootLines.join("\n")));
  } else {
    buffers.set(playlist.url, encode(prepareSegments(playlist, resources, keyUrls)));
  }

  // Only prechecked playlists and their declared media and identity keys
  // reach the demuxer. Keys use a separate, size-limited, uncached HTTP read.
  const download = segmentDownloads(resources, signal, onActivity);
  const source = new CustomPathedSource(playlist.url, ({ path }) => {
    signal.throwIfAborted();
    const url = httpUrl(path);
    if (keyUrls.has(url)) {
      if (buffers.has(url) || resources.has(url)) throw new Error("The playlist uses one URL for both media and a key.");
      return readPlaybackKey(url, signal);
    }
    if (buffers.has(url)) return new BufferSource(buffers.get(url));
    const resource = resources.get(url);
    if (!resource) throw new Error("The HLS playlist requested an undeclared resource.");
    return download(resource);
  });
  return new Input({
    source, formats: HLS_FORMATS,
    formatOptions: {
      hls: { offsetTimestampsByDateTime: false },
      isobmff: { resolveKeyId: () => { throw new Error(drmMessage); } },
    },
  });
}

export async function saveHls(url, choiceId, writable, { signal, onProgress, onActivity } = {}) {
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let input;
  let conversion;
  let output;
  try {
    const playlist = await readPlaylist(url, active);
    const options = choices(playlist);
    const variant = !choiceId || choiceId === "auto" ? options[0] : options.find(item => item.id === choiceId);
    if (!variant) throw new Error("This quality is no longer available. Refresh the list of qualities.");
    input = await createInput(playlist, variant, active, onActivity);
    const video = await input.getPrimaryVideoTrack();
    const audio = video ? await video.getPrimaryPairableAudioTrack() : await input.getPrimaryAudioTrack();
    if (!video && !audio) throw new Error("The HLS playlist contains no supported video or audio.");
    output = new Output({
      format: new Mp4OutputFormat({ fastStart: false }),
      target: new StreamTarget(writable, { chunked: true, chunkSize: 1024 * 1024 }),
    });
    conversion = await Conversion.init({
      input, output, tracks: "all", copy: { mode: "forced" }, showWarnings: false,
      video: track => ({ discard: track !== video }),
      audio: track => ({ discard: track !== audio }),
    });
    if (!conversion.isValid || [video, audio].some(track => track && !conversion.utilizedTracks.includes(track))) {
      throw new Error("The original HLS tracks cannot be saved together as MP4.");
    }
    active.throwIfAborted();
    const cancel = () => { void conversion.cancel().catch(() => {}); };
    active.addEventListener("abort", cancel, { once: true });
    try {
      conversion.onProgress = onProgress;
      await conversion.execute();
      active.throwIfAborted();
    } finally {
      active.removeEventListener("abort", cancel);
    }
  } finally {
    controller.abort();
    input?.dispose();
    if (output && output.state !== "finalized" && output.state !== "canceled") {
      await output.cancel().catch(() => {});
    }
  }
}
