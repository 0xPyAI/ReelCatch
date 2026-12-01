import {
  BlobSource, BufferSource, Conversion, CustomPathedSource, HLS_FORMATS, Input,
  Mp4OutputFormat, Output, StreamTarget, UrlSource,
} from "./vendor/mediabunny.mjs";
import {byteCount} from "./discovery.js";
import {signedResource} from "./catalog.js";
import {outputKey} from "./output-key.js";
import { preferredVideoChoice } from "./preferences.js";

const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
const PARALLEL_REQUESTS = 5;
const drmMessage = "This HLS stream declares DRM protection. DRM-protected streams cannot be saved.";
const liveMessage = "This HLS stream is live. Choose Record live to capture the broadcast.";

function anonymousFetch(url, init) {
  return fetch(url, {...init, credentials: "omit"});
}

// A signed playlist can expect its own query string on every address it lists. When a listed address
// without a query is refused, ask once more with the query of the playlist above it. After one such
// success, the addresses under that playlist carry the query from the start. The query never leaves
// the playlist's own server and folder.
export function signedPlaylistFetch(fetchMedia = anonymousFetch) {
  if (fetchMedia.learn) return fetchMedia;
  const scopes = [];
  const send = async (input, init) => {
    const text = typeof input === "string" ? input : input.url || input.href;
    const url = new URL(text);
    const scope = url.search ? null : scopes.find(s => s.origin === url.origin && url.pathname.startsWith(s.folder));
    if (!scope) return fetchMedia(input, init);
    if (scope.needed) return fetchMedia(text + scope.search, init);
    const response = await fetchMedia(input, init);
    if (![401, 403].includes(response.status)) return response;
    const signed = await fetchMedia(text + scope.search, init);
    if (!signed.ok) {
      await signed.body?.cancel();
      return response;
    }
    await response.body?.cancel();
    scope.needed = true;
    return signed;
  };
  send.learn = address => {
    const url = new URL(address);
    if (!url.search) return;
    const folder = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    const known = scopes.findIndex(s => s.origin === url.origin && s.folder === folder);
    const needed = known >= 0 && scopes[known].needed && scopes[known].search === url.search;
    if (known >= 0) scopes.splice(known, 1);
    scopes.push({origin: url.origin, folder, search: url.search, needed});
    // The deepest folder wins for an address below several signed playlists.
    scopes.sort((a, b) => b.folder.length - a.folder.length);
    if (scopes.length > 16) scopes.pop();
  };
  return send;
}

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

async function readPlaybackKey(url, signal, fetchMedia = anonymousFetch) {
  const timeout = AbortSignal.timeout(30000);
  let response;
  try {
    response = await fetchMedia(url, {
      cache: "no-store", referrerPolicy: "no-referrer",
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
    const error = new Error(`The site returned HTTP ${response.status} for the HLS playlist.`);
    error.transient = [408, 500, 502, 503, 504].includes(response.status);
    throw error;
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

async function readPlaylist(url, signal, {inherited = new Map(), cache = "default", fetchMedia = anonymousFetch} = {}) {
  const timeout = AbortSignal.timeout(30000);
  const response = await fetchMedia(httpUrl(url), {
    cache,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const finalUrl = httpUrl(response.url || url);
  const raw = (await playlistText(response)).trim().split(/\r\n|[\r\n]/);
  if (raw[0].trim() !== "#EXTM3U") {
    throw new Error("The site did not return an HLS playlist.");
  }
  fetchMedia.learn?.(finalUrl);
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
  return { url: finalUrl, lines, definitions, keyUrls, revision:response.headers.get("etag") || response.headers.get("last-modified") || "" };
}

function assertMediaPlaylist({ lines }, allowLive = false) {
  if (!lines.some(line => line.startsWith("#EXTINF:"))) {
    throw new Error("The HLS playlist contains no complete media segments.");
  }
  if (!allowLive && !lines.includes("#EXT-X-ENDLIST")) throw new Error(liveMessage);
  if (lines.includes("#EXT-X-I-FRAMES-ONLY")) {
    throw new Error("This HLS playlist contains only preview frames.");
  }
}

async function choices(playlist) {
  const variants = [];
  const descriptions = new Map(), sizes = new Map();
  for (const [index, line] of playlist.lines.entries()) {
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const path = playlist.lines[index + 1];
    if (!path || path.startsWith("#")) throw new Error("An HLS quality is missing its playlist URL.");
    const fields = attributes(line);
    const [width = 0, height = 0] = (fields.get("RESOLUTION") || "").toLowerCase().split("x").map(Number);
    const bitrate = Number(fields.get("AVERAGE-BANDWIDTH") ?? fields.get("BANDWIDTH")) || 0;
    const labels = [];
    if (height > 0) labels.push(`${height}p`);
    if (width > 0 && height > 0) labels.push(`${width} × ${height}`);
    const fps = Number(fields.get("FRAME-RATE"));
    if (fps > 0) labels.push(fps + " fps");
    const codecs = (fields.get("CODECS") || "").split(",").map(value => value.trim().split(".")[0]);
    const audio = !height && !fields.has("VIDEO") && codecs.every(value => /^(?:mp4a|aac|ac-3|ec-3|opus|flac|alac|mp3)$/i.test(value));
    const codec = codecs.find(value => /^(?:avc[13]|hev1|hvc1|dvhe|dvh1|av01|vp09|vp9|vp8|mp4v|theora)$/i.test(value)) || codecs[0];
    if (codec) labels.push(codec);
    if (bitrate >= 1e6) labels.push(`${Number((bitrate / 1e6).toFixed(2))} Mbps`);
    else if (bitrate > 0) labels.push(`${Math.round(bitrate / 1000)} kbps`);
    const description = fields.get("STABLE-VARIANT-ID") || JSON.stringify([...fields].sort(([a],[b]) => a.localeCompare(b)));
    descriptions.set(description, (descriptions.get(description) || 0) + 1);
    const size = [height || 0,bitrate].join("-");
    sizes.set(size,(sizes.get(size) || 0) + 1);
    variants.push({
      id: `v-${variants.length}-${height || 0}-${bitrate}`, label: labels.join(" · ") || `Quality ${variants.length + 1}`,
      width, height:height || 0, bitrate, audio, description, size, fields, line, url: httpUrl(path, playlist.url),
    });
  }
  if (variants.length) {
    await Promise.all(variants.map(async variant => {
      // Keep old bare quality IDs when dimensions and bitrate already distinguish each stream.
      if (sizes.get(variant.size) === 1 && [...variant.fields.keys()].every(k => ["RESOLUTION","BANDWIDTH","AVERAGE-BANDWIDTH"].includes(k))) return;
      const duplicate = descriptions.get(variant.description) > 1;
      variant.id = "v-id-" + await outputKey([variant.description, duplicate ? signedResource(variant.url) || variant.url : ""]);
    }));
    return variants.sort((a, b) => Number(a.audio) - Number(b.audio) || b.height - a.height || b.bitrate - a.bitrate);
  }
  assertMediaPlaylist(playlist, true);
  return [{ id: "source", label: "Source quality", url: playlist.url }];
}

function selectedVariant(variants, choice, ceiling) {
  if (!choice || choice === "auto") return preferredVideoChoice(variants, ceiling);
  const match = variants.find(v => v.id === choice);
  if (match) return match;
  const legacy = /^v-\d+-(\d+)-(\d+)$/.exec(choice);
  if (!legacy) return;
  // An old positional ID has no codec information. Only restore it when the original size/rate identifies one track.
  const same = variants.filter(v => v.height === Number(legacy[1]) && v.bitrate === Number(legacy[2]));
  if (same.length === 1) return same[0];
}

function audioPlaylists(playlist) {
  const tracks = new Map();
  for (const line of playlist.lines) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const fields = attributes(line), uri = fields.get("URI");
    if (fields.get("TYPE") !== "AUDIO" || !uri) continue;
    const url = httpUrl(uri, playlist.url), language = fields.get("LANGUAGE"), name = fields.get("NAME");
    const group = fields.get("GROUP-ID");
    const id = "audio-hls/" + JSON.stringify([group, name, language || ""]);
    tracks.set(id, {id, url, audio:true, language, default:fields.get("DEFAULT") === "YES",
      label:["Audio", name || language || group, group !== name ? group : ""].filter(Boolean).join(" · ")});
  }
  return [...tracks.values()];
}

function vodDuration(playlist) {
  if (!playlist.lines.includes("#EXT-X-ENDLIST")) return 0;
  return playlist.lines.reduce((sum, line) => sum + (line.startsWith("#EXTINF:") ? parseFloat(line.slice(8)) : 0), 0);
}

async function sampleVodBitrate(playlist, signal, fetchMedia = anonymousFetch) {
  let seconds = 0, range = 0, declared = 0, bytes = 0, measured = 0, first;
  for (const line of playlist.lines) {
    if (line.startsWith("#EXTINF:")) seconds = parseFloat(line.slice(8));
    else if (line.startsWith("#EXT-X-BYTERANGE:")) range = parseInt(line.slice(17), 10);
    else if (line.startsWith("#EXT-X-BITRATE:")) declared = Number(line.slice(15)) * 1000;
    else if (!line.startsWith("#") && seconds > 0) {
      if (range > 0 || declared > 0) { bytes += range || declared * seconds / 8; measured += seconds; }
      else first ||= {url:httpUrl(line, playlist.url), seconds};
      range = 0; seconds = 0;
    }
  }
  if (measured) return 8 * bytes / measured;
  if (!first || playlist.keyUrls.has(first.url)) return 0;
  const budget = AbortSignal.timeout(1600);
  try {
    const res = await fetchMedia(first.url, {headers:{Range:"bytes=0-0"}, signal:signal ? AbortSignal.any([signal,budget]) : budget});
    await res.body?.cancel();
    return res.ok && !res.headers.has("content-encoding") ? 8 * (byteCount(res.headers, res.status) || 0) / first.seconds : 0;
  } catch { signal?.throwIfAborted(); return 0; }
}

export async function inspectHls(url, signal, fetchMedia, details = false) {
  fetchMedia = signedPlaylistFetch(fetchMedia);
  const playlist = await readPlaylist(url, signal, {fetchMedia});
  const variants = await choices(playlist);
  let sample = playlist;
  if (details && variants[0].line && !(details.duration > 0)) {
    const budget = AbortSignal.timeout(3500);
    try { sample = await readPlaylist(variants[0].url, signal ? AbortSignal.any([signal,budget]) : budget, {inherited:playlist.definitions, fetchMedia}); }
    catch { signal?.throwIfAborted(); sample = null; }
  }
  const duration = details && (details.duration || sample && vodDuration(sample));
  const live = details && sample?.lines.some(line => line.startsWith("#EXTINF:")) && !sample.lines.includes("#EXT-X-ENDLIST");
  const sampledRate = details && !variants[0].bitrate && sample?.lines.includes("#EXT-X-ENDLIST")
    ? await sampleVodBitrate(sample, signal, fetchMedia) : 0;
  const results = variants.map(({ id, label, line, url, width, height, bitrate, audio }) => {
    const quality = {id, label};
    if (line) quality.url = url;
    if (width > 0) quality.width = width;
    if (height > 0) quality.height = height;
    if (bitrate > 0) quality.bitrate = bitrate;
    else if (id === variants[0].id && sampledRate > 0) quality.outputBitrate = sampledRate;
    if (audio) quality.audio = true;
    if (!line && !playlist.lines.includes("#EXT-X-ENDLIST")) quality.live = true;
    return quality;
  }).concat(audioPlaylists(playlist));
  return results.map(q => duration > 0 ? {...q, duration} : live ? {...q, live:true} : q);
}

export async function hlsSamples(url, options, signal, fetchMedia) {
  fetchMedia = signedPlaylistFetch(fetchMedia);
  const root = await readPlaylist(url, signal, {fetchMedia});
  const variants = await choices(root);
  const track = options.choice?.startsWith("audio-hls/") && audioPlaylists(root).find(t => t.id === options.choice);
  const variant = track || selectedVariant(variants, options.choice, options.qualityHeight);
  if (!variant) throw new Error("The selected HLS quality is no longer listed.");
  const urls = new Set([variant.url]);
  if (variant.line) for (const type of ["VIDEO","AUDIO"]) {
    const path = preferredRendition(root, variant, type, options.audioLanguage)?.fields.get("URI");
    if (path) urls.add(httpUrl(path, root.url));
  }
  const samples = [];
  for (const path of urls) {
    const child = path === root.url ? root : await readPlaylist(path, signal, {inherited:root.definitions, fetchMedia});
    assertMediaPlaylist(child, true);
    const segment = child.lines.findIndex(line => !line.startsWith("#"));
    const head = child.lines.slice(0, segment);
    const init = head.findLast(line => line.startsWith("#EXT-X-MAP:"));
    if (init) {
      const fields = attributes(init);
      samples.push({url:httpUrl(fields.get("URI"), child.url), offset:Number(fields.get("BYTERANGE")?.split("@")[1] || 0)});
    }
    const range = head.findLast(line => line.startsWith("#EXT-X-BYTERANGE:"));
    samples.push({url:httpUrl(child.lines[segment], child.url), offset:Number(range?.split("@")[1] || 0)});
    if (samples.some(sample => child.keyUrls.has(sample.url))) throw new Error("The playlist uses one URL for both media and a key.");
  }
  return samples;
}

export async function inspectHlsTracks(url, signal, fetchMedia, choice) {
  fetchMedia = signedPlaylistFetch(fetchMedia);
  const playlist = await readPlaylist(url, signal, {fetchMedia});
  const group = choice && choice !== "auto" && !choice.startsWith("audio-hls/")
    ? selectedVariant(await choices(playlist), choice)?.fields?.get("AUDIO") : undefined;
  const languages = new Map();
  for (const line of playlist.lines) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const fields = attributes(line);
    const language = fields.get("LANGUAGE")?.trim();
    if (fields.get("TYPE") === "AUDIO" && (!group || fields.get("GROUP-ID") === group) && language && !languages.has(language.toLowerCase())) {
      languages.set(language.toLowerCase(), {language, label: fields.get("NAME") || language});
    }
  }
  return [...languages.values()];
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

async function mediaResponse(url, init, fetchMedia, allow416 = false) {
  const response = await fetchMedia(url, init);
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

async function whenResumed(waitIfPaused, signal) {
  signal.throwIfAborted();
  const gate = waitIfPaused();
  if (!gate) return;
  let interrupted;
  const cancelled = new Promise((_, reject) => {
    interrupted = () => reject(signal.reason);
    signal.addEventListener("abort", interrupted, {once: true});
    if (signal.aborted) interrupted();
  });
  try { await Promise.race([gate, cancelled]); }
  finally { signal.removeEventListener("abort", interrupted); }
  signal.throwIfAborted();
}

function segmentDownloads(resources, signal, onActivity, {waitIfPaused, fetchMedia = anonymousFetch} = {}) {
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
    const response = await mediaResponse(resource.url, {signal: active}, fetchMedia);
    touch();
    const promised = response.headers.has("Content-Encoding") ? NaN : Number(response.headers.get("Content-Length") ?? NaN);
    const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
    const partial = response.status === 206 && !(range && Number(range[1]) + 1 === Number(range[2]));
    if (partial) {
      await response.body?.cancel();
      resource.streaming = true;
      return null;
    }
    if (!response.body) throw new Error("The site returned an empty HLS segment.");
    // A standalone fragment may be larger than the demuxer's seek cache. A Blob remains seekable
    // even when the CDN ignores Range, and the browser can back large blobs with temporary files.
    let size = 0;
    const progress = new TransformStream({
      transform(chunk, controller) {
        touch();
        size += chunk.byteLength;
        received(chunk.byteLength);
        controller.enqueue(chunk);
      }
    });
    const blob = await new Response(response.body.pipeThrough(progress, {signal:active})).blob();
    if (!size || (Number.isFinite(promised) && promised !== size)) {
      const error = new Error("The site returned an incomplete HLS segment.");
      error.transient = true;
      throw error;
    }
    for (const segment of resource.segments) finish(segment);
    return new BlobSource(blob);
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
          const response = await withMediaRetry(active, async () => {
            if (waitIfPaused) await whenResumed(waitIfPaused, active);
            return mediaResponse(request, {...init, signal: active}, fetchMedia, true);
          });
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
                if (waitIfPaused) await whenResumed(waitIfPaused, active);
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
          if (waitIfPaused) await whenResumed(waitIfPaused, active);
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
    if (waitIfPaused) await whenResumed(waitIfPaused, signal);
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
      return await job.promise || streamingSource(resource);
    } finally {
      if (jobs.get(resource) === job) jobs.delete(resource);
    }
  };
}

function matchLanguage(items, languageOf, preferences) {
  if (typeof preferences !== "string" || !preferences.trim()) return null;
  const normalize = value => {
    if (!value) return "";
    try { return new Intl.Locale(value.trim()).baseName.toLowerCase(); }
    catch { return value.trim().toLowerCase(); }
  };
  const tagged = items.map(item => ({item, language: normalize(languageOf(item))}));
  for (const requested of preferences.split(",").map(normalize).filter(Boolean)) {
    const exact = tagged.find(option => option.language === requested);
    const primary = requested.split("-")[0];
    const match = exact ?? tagged.find(option => option.language.split("-")[0] === primary);
    if (match) return match.item;
  }
  return null;
}

function preferredRendition(playlist, variant, type, audioLanguage) {
  const group = variant.fields.get(type);
  if (!group) return null;
  const renditions = playlist.lines.filter(line => line.startsWith("#EXT-X-MEDIA:"))
    .map(line => ({ line, fields: attributes(line) }))
    .filter(({ fields }) => fields.get("TYPE") === type && fields.get("GROUP-ID") === group);
  if (!renditions.length) throw new Error(`The HLS ${type.toLowerCase()} rendition is missing.`);
  const priority = r => r.fields.get("DEFAULT") === "YES" ? 2 : r.fields.get("AUTOSELECT") === "YES" ? 1 : 0;
  renditions.sort((a,b) => priority(b) - priority(a));
  return (type === "AUDIO" && matchLanguage(renditions, r => r.fields.get("LANGUAGE"), audioLanguage)) || renditions[0];
}

async function audioForInput(input, video, preference) {
  if (typeof preference === "string" && preference.trim()) {
    const tracks = video ? await video.getPairableAudioTracks() : await input.getAudioTracks();
    if (tracks.length === 1) return tracks[0];
    const tagged = await Promise.all(tracks.map(async track => ({track, language: await track.getLanguageCode()})));
    const selected = matchLanguage(tagged, item => item.language, preference);
    if (selected) return selected.track;
  }
  return video ? video.getPrimaryPairableAudioTrack() : input.getPrimaryAudioTrack();
}

function variantMaster(playlist, variant, language) {
  const lines = ["#EXTM3U"], children = new Set([variant.url]);
  for (const [name,value] of playlist.definitions) lines.push('#EXT-X-DEFINE:NAME="' + name + '",VALUE="' + value + '"');
  for (const type of ["AUDIO","VIDEO"]) {
    const rendition = preferredRendition(playlist, variant, type, language);
    if (!rendition) continue;
    const path = rendition.fields.get("URI");
    if (path) {
      const url = httpUrl(path,playlist.url);
      children.add(url);
      lines.push(replaceUri(rendition.line,url));
    } else lines.push(rendition.line);
  }
  lines.push(variant.line,variant.url);
  return {children, text:lines.join("\n") + "\n"};
}

// Give an explicit preview the selected variant and its matching soundtrack, keeping relative child playlists on their real URLs.
export async function hlsPreviewSource(url, choice, language, signal, fetchMedia) {
  fetchMedia = signedPlaylistFetch(fetchMedia);
  const root = await readPlaylist(url,signal,{fetchMedia});
  if (choice.startsWith("audio-hls/")) {
    const track = audioPlaylists(root).find(q => q.id === choice);
    if (!track) throw new Error("This HLS soundtrack is no longer available.");
    return {url:track.url};
  }
  const variant = selectedVariant(await choices(root),choice);
  if (!variant) throw new Error("This HLS quality is no longer available.");
  return variant.line ? {manifest:variantMaster(root,variant,language).text} : {url:variant.url};
}

async function createInput(playlist, variant, signal, settings) {
  const buffers = new Map();
  const resources = new Map();
  const keyUrls = new Set();
  const encode = text => new TextEncoder().encode(text + "\n");
  const media = new Map();
  let master;
  if (variant.line) {
    const {children,text} = variantMaster(playlist,variant,settings.audioLanguage);
    const snapshots = await Promise.all(Array.from(children, async url =>
      [url, await readPlaylist(url, signal, {inherited: playlist.definitions, fetchMedia: settings.fetchMedia})]));
    for (const [url, child] of snapshots) media.set(url, child);
    master = encode(text);
  } else {
    media.set(playlist.url, playlist);
  }
  if (settings.recordLive) {
    if ([...media.values()].every(doc => doc.lines.includes("#EXT-X-ENDLIST"))) {
      throw new Error("This HLS video is already complete. Choose Download to save it.");
    }
    const {createLiveInput} = await import("./live-hls.js");
    return createLiveInput(playlist, media, master, signal, settings);
  }
  for (const [url, doc] of media) buffers.set(url, encode(prepareSegments(doc, resources, keyUrls)));
  if (master) buffers.set(playlist.url, master);

  // Only prechecked playlists and their declared media and identity keys
  // reach the demuxer. Keys use a separate, size-limited, uncached HTTP read.
  const fetchParts = settings.checkpoint ? await settings.checkpoint.wrap(settings.fetchMedia, JSON.stringify(
    Array.from(media, ([url, doc]) => [url, doc.url, doc.revision, doc.lines]))) : settings.fetchMedia;
  const download = segmentDownloads(resources, signal, settings.onActivity, {...settings, fetchMedia:fetchParts});
  const source = new CustomPathedSource(playlist.url, async ({ path }) => {
    signal.throwIfAborted();
    const url = httpUrl(path);
    if (keyUrls.has(url)) {
      if (buffers.has(url) || resources.has(url)) throw new Error("The playlist uses one URL for both media and a key.");
      if (settings.waitIfPaused) await whenResumed(settings.waitIfPaused, signal);
      return readPlaybackKey(url, signal, settings.fetchMedia);
    }
    if (buffers.has(url)) return new BufferSource(buffers.get(url));
    const resource = resources.get(url);
    if (!resource) throw new Error("The HLS playlist requested an undeclared resource.");
    return download(resource);
  });
  const input = new Input({
    source, formats: HLS_FORMATS,
    formatOptions: {
      hls: { offsetTimestampsByDateTime: false },
      isobmff: { resolveKeyId: () => { throw new Error(drmMessage); } },
    },
  });
  const main = media.get(variant.url) || media.values().next().value;
  const duration = main.lines.reduce((sum, line) => sum + (line.startsWith("#EXTINF:") ? parseFloat(line.slice(8)) || 0 : 0), 0);
  return {input, duration};
}

export async function saveHls(url, choiceId, writable, settings = {}) {
  settings = {...settings, fetchMedia: signedPlaylistFetch(settings.fetchMedia)};
  const {signal, onProgress, recordLive, maxDuration} = settings;
  const audioChoice = choiceId?.startsWith("audio-hls/") && choiceId;
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let input;
  let conversion;
  let output;
  let recording;
  let duration;
  try {
    if (!recordLive && settings.waitIfPaused) await whenResumed(settings.waitIfPaused, active);
    let playlist = await readPlaylist(url, active, {fetchMedia: settings.fetchMedia});
    if (choiceId?.startsWith("audio-hls/")) {
      const track = audioPlaylists(playlist).find(q => q.id === choiceId);
      if (!track) throw new Error("This HLS audio track is no longer available.");
      playlist = await readPlaylist(track.url, active, {inherited:playlist.definitions, fetchMedia:settings.fetchMedia});
      if (track.language) settings = {...settings, audioLanguage:track.language};
      choiceId = "auto";
    }
    const options = await choices(playlist);
    const variant = selectedVariant(options, choiceId, settings.qualityHeight);
    if (!variant) throw new Error("This quality is no longer available. Refresh the list of qualities.");
    settings.onChoice?.(audioChoice || variant.id, variant);
    ({input, recording, duration} = await createInput(playlist, variant, active, settings));
    const video = await input.getPrimaryVideoTrack();
    const audio = await audioForInput(input, video, settings.audioLanguage);
    if (!video && !audio) throw new Error("The HLS playlist contains no supported video or audio.");
    output = new Output({
      format: new Mp4OutputFormat({ fastStart: false }),
      target: new StreamTarget(writable, { chunked: true, chunkSize: 1024 * 1024 }),
    });
    const timed = recordLive && Number.isFinite(maxDuration) && maxDuration > 0;
    conversion = await Conversion.init({
      input, output, tracks: "all", copy: {mode: "forced", boundaryPolicy: timed ? "shrink" : "expand"}, showWarnings: false,
      ...(timed ? {trim: {end: maxDuration}} : {}),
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
      if (!recordLive) conversion.onProgress = onProgress;
      await conversion.execute();
      active.throwIfAborted();
      recording?.finish();
      const codecs = variant.fields?.get("CODECS") || "";
      return {video:!!video || !!variant.height, audio:!!audio || !!variant.fields?.get("AUDIO") || !!audioChoice || /(?:mp4a|aac|opus|ac-3|ec-3)/i.test(codecs),
        width:variant.width || (video && await video.getDisplayWidth()), height:variant.height || (video && await video.getDisplayHeight()), duration,
        language:audio && await audio.getLanguageCode()};
    } finally {
      active.removeEventListener("abort", cancel);
    }
  } finally {
    recording?.dispose();
    controller.abort();
    input?.dispose();
    if (output && output.state !== "finalized" && output.state !== "canceled") {
      await output.cancel().catch(() => {});
    }
  }
}

// Shared by the live recorder. All playlist URLs, key tags, and key responses
// pass the same validation as their on-demand counterparts.
export {attributes, httpUrl, readPlaylist, readPlaybackKey, segmentDownloads, withMediaRetry, drmMessage};
