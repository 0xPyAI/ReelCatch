import {BufferSource, CustomPathedSource, HLS_FORMATS, Input} from "./vendor/mediabunny.mjs";
import {attributes, drmMessage, httpUrl, readPlaybackKey, readPlaylist, segmentDownloads, withMediaRetry} from "./hls.js";

function byteRange(text, previous, url) {
  if (text == null) return null;
  const match = /^(\d+)(?:@(\d+))?$/.exec(text);
  const start = match?.[2] != null ? Number(match[2]) : previous?.url === url ? previous.range?.end : null;
  const end = start + Number(match?.[1]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
    throw new Error("The live playlist contains an invalid byte range.");
  }
  return {start, end};
}

function sequence(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("The live playlist contains an invalid sequence number.");
  return number;
}

function readWindow(playlist) {
  let next = 0, disc = 0, target = 0, duration, rangeText, time = null, key = null, map = null, gap = false;
  const parts = [];
  for (const line of playlist.lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) next = sequence(line.split(":")[1]);
    else if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) disc = sequence(line.split(":")[1]);
    else if (line.startsWith("#EXT-X-SKIP:")) next += sequence(attributes(line).get("SKIPPED-SEGMENTS"));
    else if (line === "#EXT-X-DISCONTINUITY") disc++;
    else if (line.startsWith("#EXT-X-TARGETDURATION:")) target = Number(line.split(":")[1]);
    else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      const date = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length));
      time = Number.isFinite(date) ? date : null;
    } else if (line.startsWith("#EXT-X-KEY:")) {
      key = line === "#EXT-X-KEY:METHOD=NONE" ? null : line;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const fields = attributes(line);
      if (!fields.get("URI")) throw new Error("The live initialization segment has no media URL.");
      const url = httpUrl(fields.get("URI"), playlist.url);
      map = {url, range: byteRange(fields.get("BYTERANGE"), null, url), key};
    } else if (line.startsWith("#EXTINF:")) {
      duration = Number(line.slice(8).split(",")[0]);
      if (!Number.isFinite(duration) || duration < 0) throw new Error("The live playlist contains an invalid segment duration.");
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      rangeText = line.slice("#EXT-X-BYTERANGE:".length);
    } else if (line === "#EXT-X-GAP") {
      gap = true;
    } else if (line === "#EXT-X-I-FRAMES-ONLY") {
      throw new Error("This live playlist contains only preview frames.");
    } else if (!line.startsWith("#")) {
      if (duration === undefined) throw new Error("A live segment is missing its duration.");
      const url = httpUrl(line, playlist.url);
      const range = byteRange(rangeText, parts.at(-1), url);
      parts.push({n: next++, disc, duration, time, url, range, map, key, gap});
      if (time !== null) time += duration * 1000;
      duration = undefined;
      rangeText = undefined;
      gap = false;
    }
  }
  if (!parts.length) throw new Error("The live playlist has no complete media segments yet.");
  const longest = Math.ceil(Math.max(1, ...parts.slice(-100).map(part => part.duration)));
  if (!Number.isFinite(target) || target < longest) target = longest;
  return {parts, target, ended: playlist.lines.includes("#EXT-X-ENDLIST")};
}

function renderWindow(feed, sealed) {
  const [first] = feed.parts;
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:" + feed.target,
    "#EXT-X-MEDIA-SEQUENCE:" + first.n, "#EXT-X-DISCONTINUITY-SEQUENCE:" + first.disc];
  let activeKey = null, activeMap = null, disc = first.disc;
  function setKey(key) {
    if (key === activeKey) return;
    lines.push(key ?? "#EXT-X-KEY:METHOD=NONE");
    activeKey = key;
  }
  for (const part of feed.parts) {
    if (part.disc !== disc) { lines.push("#EXT-X-DISCONTINUITY"); disc = part.disc; }
    if (part.map && part.map.alias !== activeMap) {
      setKey(part.map.key);
      const range = part.map.range;
      lines.push(`#EXT-X-MAP:URI="${part.map.alias}"${range ? `,BYTERANGE="${range.end-range.start}@${range.start}"` : ""}`);
      activeMap = part.map.alias;
    }
    setKey(part.key);
    if (part.time !== null) lines.push("#EXT-X-PROGRAM-DATE-TIME:" + new Date(part.time).toISOString());
    lines.push(`#EXTINF:${part.duration},`);
    if (part.range) lines.push(`#EXT-X-BYTERANGE:${part.range.end-part.range.start}@${part.range.start}`);
    lines.push(part.alias);
  }
  if (sealed || feed.ended) lines.push("#EXT-X-ENDLIST");
  return new BufferSource(new TextEncoder().encode(lines.join("\n") + "\n"));
}

// The muxer consumes live data continuously. Sealing the synthetic playlists
// gives both media tracks a real ENDLIST and lets the ordinary MP4 muxer flush.
export function createLiveInput(root, media, master, signal, {finishSignal, maxDuration = 0, onActivity, fetchMedia}) {
  const feeds = new Map(), assets = new Map(), keyUrls = new Set(), mediaUrls = new Set(), initMaps = new Map();
  const playlistUrls = new Set([root.url, ...media.keys(), ...[...media.values()].map(doc => doc.url)]);
  const started = performance.now();
  let sealed = false, completed = 0, bytes = 0, declared = 0, warning;
  let tick, deadline;
  const stopPolling = new AbortController();
  const refreshSignal = AbortSignal.any([signal, stopPolling.signal]);
  function report(forceAssembly = false) {
    if (signal.aborted) return;
    const assembling = forceAssembly || (sealed && declared > 0 && completed >= declared);
    onActivity?.({phase: assembling ? "assembling" : "recording", completed,
      total: sealed ? declared : 0, bytes, elapsedSeconds: (performance.now() - started) / 1000,
      ...(warning ? {warning} : {})});
  }
  function seal() {
    if (sealed) return;
    sealed = true;
    stopPolling.abort();
    report();
  }
  function registerKey(tag) {
    if (!tag) return;
    const url = attributes(tag).get("URI");
    if (mediaUrls.has(url) || playlistUrls.has(url)) throw new Error("The live playlist uses one URL for both media and a key.");
    keyUrls.add(url);
  }
  function asset(part, track) {
    registerKey(part.key);
    if (keyUrls.has(part.url)) throw new Error("The live playlist uses one URL for both media and a key.");
    mediaUrls.add(part.url);
    const alias = "reelcatch-live://media/" + assets.size;
    const resource = {url: part.url, segments: [], ranged: Boolean(part.range)};
    if (track) {
      const segment = {resource, track, index: track.length, start: part.range?.start ?? 0, end: part.range?.end ?? null, done: false};
      track.push(segment);
      resource.segments.push(segment);
      declared++;
    }
    assets.set(alias, resource);
    return alias;
  }
  function append(feed, window, initial, anchor) {
    feed.target = window.target;
    const entries = window.parts;
    let first = initial ? entries.length - 1 : entries.findIndex(p => p.n > feed.last);
    if (initial && anchor != null) {
      // Align external renditions using the broadcaster's UTC timeline when available.
      const matching = entries.findIndex(p => p.time !== null && p.time <= anchor && p.time + p.duration * 1000 > anchor);
      if (matching !== -1) first = matching;
    }
    if (!initial && first !== -1 && entries[first].n !== feed.last + 1) {
      warning = "The live window moved past a segment. The recording ends at the last continuous segment.";
      seal();
      return;
    }
    const fresh = [];
    for (const part of first === -1 ? [] : entries.slice(first)) {
      if (part.gap) {
        if (!feed.parts.length && !fresh.length) throw new Error("The broadcaster marked the current live segment unavailable.");
        warning = "The broadcaster marked a segment unavailable. The recording ends before the gap.";
        seal();
        break;
      }
      if (part.map) {
        const id = JSON.stringify([part.map.url, part.map.range, part.map.key]);
        if (!initMaps.has(id)) initMaps.set(id, asset(part.map, null));
        part.map.alias = initMaps.get(id);
      }
      part.alias = asset(part, feed.track);
      fresh.push(part);
      feed.last = part.n;
      feed.duration += part.duration;
      if (maxDuration > 0 && feed.duration >= maxDuration) { feed.ended = true; break; }
    }
    if (fresh.length) feed.parts = feed.parts.length ? [feed.parts.at(-1), ...fresh] : fresh;
    feed.ended ||= window.ended;
    feed.nextPoll = performance.now() + Math.max(300, window.target * 500);
  }

  const initial = [...media].map(([url, document]) => ({url, window: readWindow(document)}));
  const times = initial.map(item => item.window.parts.at(-1).time);
  const anchor = times.every(time => time !== null) ? Math.min(...times) : null;
  for (const {url, window} of initial) {
    const feed = {url, track: [], parts: [], last: -1, duration: 0, ended: false, issued: false, reading: null};
    feeds.set(url, feed);
    append(feed, window, true, anchor);
  }
  async function snapshot(feed) {
    if (feed.issued && !feed.ended && !sealed && performance.now() >= feed.nextPoll) {
      feed.reading ??= (async () => {
        try {
          const current = await withMediaRetry(refreshSignal, () => readPlaylist(feed.url, refreshSignal, {
            inherited: root.definitions, cache: "no-store", fetchMedia,
          }));
          if (!sealed) append(feed, readWindow(current), false);
        } catch (error) {
          if (signal.aborted) throw error;
          if (!sealed) {
            if (!completed) throw error;
            warning = `The recording ends at the last available segment. ${error.message}`;
            seal();
          }
        } finally { feed.reading = null; }
      })();
      await feed.reading;
    }
    feed.issued = true;
    if ([...feeds.values()].every(f => f.ended)) seal();
    return renderWindow(feed, sealed);
  }
  const download = segmentDownloads(assets, signal, event => {
    completed = event.completed;
    bytes = event.bytes;
    report();
  }, {fetchMedia});
  const source = new CustomPathedSource(root.url, ({path}) => {
    signal.throwIfAborted();
    if (master && path === root.url) return new BufferSource(master);
    if (feeds.has(path)) return snapshot(feeds.get(path));
    if (keyUrls.has(path)) return readPlaybackKey(path, signal, fetchMedia);
    if (assets.has(path)) return download(assets.get(path));
    throw new Error("The live playlist requested an undeclared resource.");
  });
  const input = new Input({source, formats: HLS_FORMATS, formatOptions: {
    hls: {offsetTimestampsByDateTime: false},
    isobmff: {resolveKeyId: () => { throw new Error(drmMessage); }},
  }});
  finishSignal?.addEventListener("abort", seal, {once: true});
  if (finishSignal?.aborted) seal();
  if (Number.isFinite(maxDuration) && maxDuration > 0 && maxDuration < 2147483) deadline = setTimeout(seal, maxDuration * 1000);
  tick = setInterval(report, 1000);
  return {input, recording: {
    finish() { seal(); report(true); },
    dispose() {
      clearInterval(tick);
      clearTimeout(deadline);
      finishSignal?.removeEventListener("abort", seal);
      stopPolling.abort();
    },
  }};
}
