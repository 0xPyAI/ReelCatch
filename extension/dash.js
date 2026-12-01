import {
  BlobSource, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource,
  Input, MP4, WEBM, Mp4OutputFormat, Output, StreamTarget,
} from './vendor/mediabunny.mjs';
import { isoLanguage, languagePreferences, languageRank, preferredAudioTrack } from './export-media.js';
import { preferredVideoChoice } from './preferences.js';
import { probeMediaSample, tryMediaMirrors } from './link-check.js';

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENTS = 30000;
const MAX_REPRESENTATIONS = 256;
const MAX_URL_LENGTH = 16384;
const MAX_SEGMENT_URL_CHARS = 16 * 1024 * 1024;
const MAX_FILE_LOCATIONS = 8;
const FILE_RANGE_BYTES = 2 * 1024 * 1024;
const addressing = new Set(['SegmentBase', 'SegmentList', 'SegmentTemplate']);
const anonymousMedia = (url, init) => fetch(url,{...init,credentials:'omit',referrerPolicy:'no-referrer'});

function children(node, name) {
  return Array.from(node.children).filter(child => child.localName === name);
}

function attr(nodes, name, fallback = null) {
  for (const node of nodes) {
    if (node.hasAttribute(name)) return node.getAttribute(name);
  }
  return fallback;
}

function nearestChildren(nodes, name) {
  for (const node of nodes) {
    const elements = children(node, name);
    if (elements.length) return elements;
  }
  return [];
}

function httpUrl(value, base) {
  if (value.length > MAX_URL_LENGTH) throw new Error('A DASH media address is too long.');
  const url = new URL(value, base);
  if (url.href.length > MAX_URL_LENGTH) throw new Error('A DASH media address is too long.');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('DASH requires HTTP or HTTPS media addresses without embedded credentials.');
  }
  return url.href;
}

async function request(url, signal, fetchMedia, headers) {
  const init = { signal, headers, referrerPolicy: 'no-referrer' };
  if (!fetchMedia) init.credentials = 'omit';
  const response = await (fetchMedia ?? fetch)(url, init);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Object.assign(new Error('DASH request failed (HTTP ' + response.status + ').'), {status:response.status});
  }
  return response;
}

async function readManifest(url, signal, fetchMedia) {
  const response = await request(httpUrl(url), signal, fetchMedia);
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MANIFEST_BYTES) throw new Error('The DASH manifest exceeds the 2 MiB limit.');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const xml = await new Blob(parts).text();
  if (/<!DOCTYPE\b/i.test(xml)) throw new Error('DASH manifests with document types are unsupported.');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const mpd = doc.documentElement;
  if (mpd.localName !== 'MPD' || doc.getElementsByTagNameNS('*', 'parsererror').length) {
    throw new Error('The server did not return a valid DASH manifest.');
  }
  if (mpd.getAttribute('type') === 'dynamic') {
    throw new Error('This is a live DASH stream. Select a finished video.');
  }
  if (doc.getElementsByTagNameNS('*', 'ContentProtection').length) {
    throw new Error('This DASH manifest declares protected media.');
  }
  const periods = children(mpd, 'Period');
  if (periods.length !== 1) throw new Error('Only single-period DASH videos are supported.');
  const period = periods[0];
  const mpdDuration = seconds(mpd.getAttribute('mediaPresentationDuration'));
  const periodStart = seconds(period.getAttribute('start')) ?? 0;
  const duration = seconds(period.getAttribute('duration')) ?? (mpdDuration === null ? null : mpdDuration - periodStart);
  const base = response.url || url;
  const tracks = [];
  const declared = new Set();
  let addressingError;
  if (doc.getElementsByTagNameNS('*', 'Representation').length > MAX_REPRESENTATIONS) {
    throw new Error('This DASH manifest contains too many representations.');
  }
  for (const [setIndex, set] of children(period, 'AdaptationSet').entries()) {
    const main = children(set, 'Role').some(role => role.getAttribute('value') === 'main');
    for (const [repIndex, rep] of children(set, 'Representation').entries()) {
      const nodes = [rep, set, period, mpd];
      const mime = (attr(nodes, 'mimeType', '')).toLowerCase();
      const kind = attr(nodes, 'contentType') || mime.split('/')[0];
      if (kind !== 'video' && kind !== 'audio') continue;
      declared.add(kind);
      if (mime && !['video/mp4', 'audio/mp4', 'application/mp4', 'video/webm', 'audio/webm'].includes(mime)) continue;
      const setId = set.getAttribute('id') ?? setIndex;
      const repId = rep.getAttribute('id') ?? repIndex;
      const track = {
        id: JSON.stringify([kind, setId, repId]), nodes, kind, main,
        setIndex, width: Number(attr(nodes, 'width')), height: Number(attr(nodes, 'height')), bandwidth: Number(rep.getAttribute('bandwidth')),
        codecs: attr(nodes, 'codecs', ''), language: attr(nodes, 'lang', 'und'),
        label: nearestChildren(nodes, 'Label')[0]?.textContent.trim() || '',
      };
      try {
        track.file = plan(track, {base, duration}, true).file;
        tracks.push(track);
      } catch (error) {
        addressingError ||= error;
      }
    }
  }
  const video = tracks.filter(track => track.kind === 'video');
  const audio = tracks.filter(track => track.kind === 'audio');
  if (!video.length && declared.has('video')) throw addressingError || new Error('This DASH video has no supported video representation.');
  if (!video.length && !audio.length) throw addressingError || new Error('This DASH manifest has no supported media.');
  audio.sort((a, b) => Number(b.main) - Number(a.main) || a.setIndex - b.setIndex || b.bandwidth - a.bandwidth);
  video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return { choices: video.length ? video : audio, audio, hasAudio: declared.has('audio'), duration, base, xml,
    revision:response.headers.get('etag') || response.headers.get('last-modified') || '' };
}

function seconds(value) {
  if (!value) return null;
  const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match || !match.slice(1).some(Boolean)) throw new Error('Unsupported DASH duration.');
  const [, days, hours, minutes, secs] = match;
  return Number(days || 0) * 86400 + Number(hours || 0) * 3600 + Number(minutes || 0) * 60 + Number(secs || 0);
}

function integer(value, label, min = 0) {
  const n = Number(value);
  if (value === null || !/^-?\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < min) {
    throw new Error('Invalid DASH ' + label + '.');
  }
  return n;
}

export async function inspectDash(url, signal, fetchMedia) {
  const manifest = await readManifest(url, signal, fetchMedia);
  const { choices, audio, duration } = manifest;
  const all = choices === audio ? choices : [...choices, ...audio];
  return all.map(rep => {
    const {id, kind, width, height, bandwidth, codecs, language, label, main, file} = rep;
    const quality = kind === 'audio' ? 'Audio' : height > 0 ? height + 'p' : 'Video';
    const size = width && height ? width + ' × ' + height : '';
    const codec = codecs.split(/[.,]/)[0];
    const bitrate = bandwidth > 0 ? Math.round(bandwidth / 1000) + ' kb/s' : '';
    const track = kind === 'audio' ? label || (language !== 'und' && language) : '';
    return { id, label: [quality, track, size, codec, bitrate].filter(Boolean).join(' · '), width, height, bitrate: bandwidth,
      audio: kind === 'audio', language, default:main, duration, ...(file ? {url:file} : {}),
      outputBitrate: bandwidth + (kind === 'video' ? audio[0]?.bandwidth || 0 : 0) };
  });
}

export async function resolveDashQuality(url, options, signal, fetchMedia) {
  const {choices} = await readManifest(url, signal, fetchMedia);
  return automaticChoice(choices, options.qualityHeight, languagePreferences(options.audioLanguage)).id;
}

export async function dashPreviewManifest(url, choice, audioLanguage, signal, fetchMedia) {
  const manifest = await readManifest(url,signal,fetchMedia);
  const selected = [...manifest.choices,...manifest.audio].find(t => t.id === choice);
  if (!selected) throw new Error('This DASH quality is no longer available.');
  const retained = [selected];
  if (selected.kind === 'video' && manifest.audio.length) {
    retained.push(preferredRepresentation(manifest.audio,languagePreferences(audioLanguage)));
  }
  const keep = new Set(retained.map(t => t.nodes[0]));
  for (const track of retained) {
    const {locations,segments} = plan(track,manifest,true);
    if (!locations || locations.length < 2) continue;
    const chosen = await probeMediaSample(segments[0],signal,fetchMedia || anonymousMedia);
    const node = locations.find(s => s.url === chosen.url).node;
    const rep = track.nodes[0];
    if (node !== locations[0].node) rep.insertBefore(node,locations[0].node);
  }
  const [, , period, mpd] = selected.nodes;
  for (const set of children(period,'AdaptationSet')) {
    for (const rep of children(set,'Representation')) if (!keep.has(rep)) set.removeChild(rep);
    if (!children(set,'Representation').length) period.removeChild(set);
  }
  const doc = mpd.ownerDocument, bases = children(mpd,'BaseURL');
  if (bases.length) {
    for (const node of bases) node.textContent = httpUrl(node.textContent.trim(),manifest.base);
  } else {
    const node = doc.createElementNS(mpd.namespaceURI,'BaseURL');
    node.textContent = manifest.base;
    mpd.insertBefore(node,period);
  }
  return new XMLSerializer().serializeToString(mpd);
}

export async function dashSamples(url, options, signal, fetchMedia) {
  const manifest = await readManifest(url, signal, fetchMedia);
  const preferences = languagePreferences(options.audioLanguage);
  const track = options.choice && options.choice !== 'auto'
    ? [...manifest.choices, ...manifest.audio].find(t => t.id === options.choice)
    : automaticChoice(manifest.choices, options.qualityHeight, preferences);
  if (!track) throw new Error('The selected DASH quality is no longer listed.');
  const tracks = [track];
  if (track.kind === 'video' && manifest.audio.length) tracks.push(preferredRepresentation(manifest.audio, preferences));
  return tracks.flatMap(t => {
    const segments = plan(t, manifest).segments;
    return [segments.find(s => s.initialization), segments.find(s => !s.initialization)].filter(Boolean)
      .map(s => ({url:s.url, offset:s.range?.start || 0, ...(s.mirrors?.length ? {mirrors:s.mirrors,publicCdns:s.publicCdns} : {})}));
  });
}

export async function inspectDashTracks(url, signal, fetchMedia) {
  const { audio } = await readManifest(url, signal, fetchMedia);
  const tracks = new Map();
  const names = new Intl.DisplayNames(undefined, { type: 'language' });
  for (const { language, label } of audio) {
    if (tracks.has(language)) continue;
    let name = label;
    if (!name) {
      try { name = names.of(language); } catch { name = language; }
    }
    tracks.set(language, { language, label: name || language });
  }
  return [...tracks.values()];
}

function automaticChoice(choices, height, preferences) {
  if (choices[0].kind === 'audio') return preferredRepresentation(choices, preferences);
  const preferred = preferredVideoChoice(choices, height);
  // Keep the highest DASH bitrate at the selected resolution, including the lowest-height fallback.
  return choices.find(track => track.height === preferred.height) || preferred;
}

function preferredRepresentation(audio, preferences) {
  return audio.reduce((best, track) =>
    languageRank(track.language, preferences) < languageRank(best.language, preferences) ? track : best);
}

function expandTemplate(template, values) {
  if (template.length > MAX_URL_LENGTH) throw new Error('The DASH URL template is too long.');
  let addedLength = 0;
  return template.replace(/\$\$|\$([^$]+)\$|\$/g, (token, field) => {
    if (token === '$$') return '$';
    const match = /^(RepresentationID|Bandwidth|Number|Time)(?:%0(\d{1,2})d)?$/.exec(field ?? '');
    if (!match || values[match[1]] == null) throw new Error('Unsupported or missing DASH template variable.');
    const width = Number(match[2] || 0);
    if (width > 20 || (width && match[1] === 'RepresentationID')) throw new Error('Unsupported DASH template format.');
    const value = String(values[match[1]]).padStart(width, '0');
    addedLength += value.length;
    if (addedLength > MAX_URL_LENGTH) throw new Error('A DASH media address is too long.');
    return value;
  });
}

function segment(url, base, range = null) {
  const ref = { url: httpUrl(url, base), range: null };
  if (range !== null) {
    const match = /^(\d+)-(\d+)$/.exec(range);
    if (!match) throw new Error('Invalid DASH byte range.');
    const start = integer(match[1], 'range start');
    const end = integer(match[2], 'range end', start);
    ref.range = { start, end };
  }
  return ref;
}

function templateSegments(nodes, rep, base, periodDuration, scale, offset, checkOnly) {
  const media = attr(nodes, 'media');
  if (!media) throw new Error('DASH segment template has no media URL.');
  const initial = attr(nodes, 'initialization');
  const values = { RepresentationID: rep.getAttribute('id'), Bandwidth: rep.getAttribute('bandwidth') };
  const result = initial ? [segment(expandTemplate(initial, values), base)] : [];
  const initElement = nearestChildren(nodes, 'Initialization')[0];
  if (!initial && initElement) result.push(segment(initElement.getAttribute('sourceURL') || base, base, initElement.getAttribute('range')));
  if (result.length) result[0].initialization = true;
  let totalLength = 0;
  const start = integer(attr(nodes, 'startNumber', 1), 'start number');
  const endAttr = attr(nodes, 'endNumber');
  const end = endAttr === null ? null : integer(endAttr, 'end number', start);
  let number = start;
  function append(firstTime, duration, count) {
    if (!Number.isSafeInteger(count) || count < 1 || number - start + count > MAX_SEGMENTS) {
      throw new Error('DASH segment count is invalid or exceeds the supported limit.');
    }
    for (let i = 0; i < count; i++) {
      const time = firstTime + i * duration;
      const n = number + i;
      if (!Number.isSafeInteger(time) || !Number.isSafeInteger(n) || (end !== null && n > end)) {
        throw new Error('The DASH segment timeline is out of range.');
      }
      const ref = segment(expandTemplate(media, { ...values, Number:n, Time:time }), base);
      ref.time = (time - offset) / scale;
      totalLength += ref.url.length * (checkOnly && i === 0 ? Math.max(1,count-1) : 1);
      if (totalLength > MAX_SEGMENT_URL_CHARS) throw new Error('This DASH segment index exceeds the supported size.');
      if (!checkOnly) result.push(ref);
      // URL/number/time fields in the middle of this run have the same layout as its endpoints.
      if (checkOnly && i === 0 && count > 2) i = count - 2;
    }
    number += count;
  }
  const timeline = nearestChildren(nodes, 'SegmentTimeline')[0];
  if (timeline) {
    const entries = children(timeline, 'S');
    if (!entries.length) throw new Error('The DASH timeline is empty.');
    let time = 0;
    for (const [index, entry] of entries.entries()) {
      if (entry.hasAttribute('n') || entry.hasAttribute('k')) throw new Error('Unsupported DASH timeline numbering.');
      time = integer(attr([entry], 't', time), 'segment start');
      const duration = integer(entry.getAttribute('d'), 'segment duration', 1);
      const repeat = integer(attr([entry], 'r', 0), 'segment repeat', -1);
      let count = repeat + 1;
      if (repeat === -1) {
        const next = entries[index + 1];
        if (next) {
          count = Math.ceil((integer(next.getAttribute('t'), 'next segment start') - time) / duration);
        } else if (end !== null) {
          count = end - number + 1;
        } else if (periodDuration !== null) {
          count = Math.ceil((offset + periodDuration * scale - time) / duration);
        }
      }
      append(time, duration, count);
      time += duration * count;
    }
  } else {
    const duration = integer(attr(nodes, 'duration'), 'segment duration', 1);
    if (end === null && periodDuration === null) throw new Error('The DASH manifest has no segment count or duration.');
    const delta = Number(attr(nodes, 'eptDelta', 0));
    if (delta !== 0) throw new Error('DASH templates with eptDelta offsets are unsupported.');
    const count = end === null ? Math.ceil(periodDuration * scale / duration) : end - start + 1;
    append(offset, duration, count);
  }
  return result;
}

function plan(track, manifest, checkOnly = false) {
  let base = manifest.base;
  let representationBase;
  let hasBase = false;
  let levels = [];
  for (const node of track.nodes.slice().reverse()) {
    if (node === track.nodes[0]) representationBase = base;
    const url = children(node, 'BaseURL')[0]?.textContent.trim();
    if (url) {
      base = httpUrl(url, base);
      hasBase = true;
    }
    const address = Array.from(node.children).find(child => addressing.has(child.localName));
    if (!address) continue;
    if (levels[0]?.localName !== address.localName) levels = [];
    levels.unshift(address);
  }
  const scale = integer(attr(levels, 'timescale', 1), 'timescale', 1);
  const offset = integer(attr(levels, 'presentationTimeOffset', 0), 'presentation time offset');
  const mode = levels[0]?.localName;
  let segments, locations;
  if (mode === 'SegmentTemplate') {
    segments = templateSegments(levels, track.nodes[0], base, manifest.duration, scale, offset, checkOnly);
  } else if (mode === 'SegmentList') {
    const init = nearestChildren(levels, 'Initialization')[0];
    const urls = nearestChildren(levels, 'SegmentURL');
    if (!urls.length || urls.length > MAX_SEGMENTS) throw new Error('Unsupported DASH segment list length.');
    segments = init ? [segment(init.getAttribute('sourceURL') || base, base, init.getAttribute('range'))] : [];
    if (init) segments[0].initialization = true;
    let totalLength = 0;
    for (const node of urls) {
      const ref = segment(node.getAttribute('media') || base, base, node.getAttribute('mediaRange'));
      totalLength += ref.url.length;
      if (totalLength > MAX_SEGMENT_URL_CHARS) throw new Error('This DASH segment index exceeds the supported size.');
      if (!checkOnly) segments.push(ref);
    }
  } else {
    if (!hasBase) throw new Error('The DASH representation has no media URL.');
    const init = nearestChildren(levels, 'Initialization')[0]?.getAttribute('sourceURL');
    if (init && httpUrl(init, base) !== base) throw new Error('DASH SegmentBase with a separate initializer is unsupported.');
    segments = [segment(base, base)];
    const bases = children(track.nodes[0],'BaseURL');
    if (bases.length > 1 && bases[0].textContent.trim() && ['audio','video'].includes(track.kind)) {
      locations = [{url:base,node:bases[0]}];
      for (const node of bases.slice(1,MAX_FILE_LOCATIONS)) {
        const value = node.textContent.trim();
        if (!value) continue;
        try {
          const url = httpUrl(value,representationBase);
          if (locations.some(s => s.url === url) || init && httpUrl(init,url) !== url) continue;
          locations.push({url,node});
        } catch { /* A malformed optional mirror cannot invalidate the primary file. */ }
      }
      if (locations.length > 1) {
        segments[0].mirrors = locations.slice(1).map(s => s.url);
        segments[0].publicCdns = publicFileCdns(locations,manifest.base);
      }
    }
  }
  return { segments, locations, kind:track.kind, offset: offset / scale, file:mode === 'SegmentList' || mode === 'SegmentTemplate' ? undefined : base };
}

function publicFileCdns(locations, manifestUrl) {
  const origin = new URL(manifestUrl).origin;
  const urls = locations.map(location => new URL(location.url));
  return new Set(urls.map(url => url.origin)).size > 1 && urls.every(url => url.protocol === 'https:' && !url.port &&
    url.origin !== origin && /\.[a-z]{2,63}$/i.test(url.hostname) && !/\.(?:local|internal|localhost|onion|home\.arpa)$/i.test(url.hostname));
}

export { plan as planDashRepresentation };

async function stageInput(directory, name, trackPlan, {signal, pausePoint, onTransfer, fetchMedia}, onProgress) {
  const file = await directory.getFileHandle(name, { create: true });
  let writable = await file.createWritable();
  const total = trackPlan.fileSize;
  let etag;
  try {
    for (const [i, { url, range }] of trackPlan.segments.entries()) {
      signal?.throwIfAborted();
      if (pausePoint) await pausePoint();
      const headers = range ? { Range: 'bytes=' + range.start + '-' + range.end } : undefined;
      const response = await request(url, signal, fetchMedia, headers);
      const reader = response.body.getReader();
      try {
        const expectedRange = range && (range.start + '-' + range.end);
        const returnedRange = /^bytes (\d+-\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') || '');
        const whole = total && response.status === 200;
        if (range && !whole && (response.status !== 206 || returnedRange?.[1] !== expectedRange || total && Number(returnedRange[2]) !== total)) {
          throw new Error('The media server did not honor the DASH byte range.');
        }
        if (total) {
          const version = response.headers.get('etag');
          if (etag && version && version !== etag) throw new Error('The DASH media file changed between byte ranges.');
          etag ||= version;
        }
        if (whole && i) {
          // A server can stop serving ranges. Replace all earlier ranges with its entire response.
          await writable.abort();
          writable = await file.createWritable();
        }
        let length = whole ? total : range ? range.end - range.start + 1 : Number(response.headers.get('content-length'));
        if (!range && response.status === 206) {
          const complete = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') || '');
          if (!complete || Number(complete[1]) + 1 !== Number(complete[2])) throw new Error('The media server returned an incomplete DASH resource.');
          length = Number(complete[2]);
        }
        if (trackPlan.file && /text\/html|application\/(?:json|problem\+json)/i.test(response.headers.get('content-type') || '')) {
          throw new Error('The DASH media address returned a web page or error document.');
        }
        const encoding = response.headers.get('content-encoding');
        const exactLength = range || (length > 0 && (!encoding || encoding === 'identity'));
        let received = 0;
        for (;;) {
          if (pausePoint) await pausePoint();
          const { done, value } = await reader.read();
          if (done) break;
          // A pause may arrive while this read is in flight. Keep its bytes to resume the same response.
          if (pausePoint) await pausePoint();
          received += value.byteLength;
          onTransfer(value.byteLength, 0);
          if (exactLength && received > length) throw new Error('The server exceeded the declared DASH resource length.');
          await writable.write(value);
          if (length > 0) onProgress(whole ? received / total : (i + Math.min(received / length, 1)) / trackPlan.segments.length);
        }
        if (!received || (exactLength && received !== length)) throw new Error('A DASH media segment was incomplete.');
        onTransfer(0, 1);
        onProgress(whole ? 1 : (i + 1) / trackPlan.segments.length);
        if (whole) break;
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  return new Input({ formats: [MP4, WEBM], source: new BlobSource(await file.getFile()) });
}

async function stageTrack(directory, name, trackPlan, transfer, onProgress) {
  const segment = trackPlan.segments[0];
  if (!segment?.mirrors?.length) return stageInput(directory,name,trackPlan,transfer,onProgress);
  const attempts = {...transfer, onTransfer:bytes => transfer.onTransfer(bytes,0)};
  let urls = [segment.url,...segment.mirrors];
  let verified;
  if (segment.publicCdns) {
    if (transfer.pausePoint) await transfer.pausePoint();
    verified = await probeMediaSample(segment,transfer.signal,transfer.probeMedia);
    urls = [verified.url,...urls.filter(url => url !== verified.url)];
  }
  const input = await tryMediaMirrors(urls, transfer.signal, async url => {
    if (verified && verified.url !== url) {
      if (transfer.pausePoint) await transfer.pausePoint();
      verified = await probeMediaSample({url,wholeFile:true},transfer.signal,transfer.probeMedia);
    }
    const total = verified?.total;
    let segments = [{...segment,url}];
    if (total) {
      const count = Math.ceil(total / FILE_RANGE_BYTES);
      if (count > MAX_SEGMENTS) throw new Error('The DASH file exceeds the supported byte-range count.');
      segments = Array.from({length:count},(_,i) => ({
        url,range:{start:i*FILE_RANGE_BYTES,end:Math.min((i+1)*FILE_RANGE_BYTES,total)-1},
      }));
    }
    // Every attempt opens a fresh, empty writable. An interrupted mirror cannot contribute a prefix to the next file.
    const staged = await stageInput(directory,name,{...trackPlan,fileSize:total,segments},attempts,onProgress);
    try {
      const found = trackPlan.kind === 'video' ? await staged.getPrimaryVideoTrack() : await staged.getPrimaryAudioTrack();
      if (!found) throw new Error('The DASH mirror did not contain the selected ' + trackPlan.kind + ' track.');
      return staged;
    } catch (error) { staged.dispose(); throw error; }
  });
  transfer.onTransfer(0,1);
  return input;
}

async function outputTrack(output, track, offset, declaredLanguage) {
  const codec = await track.getCodec();
  const decoderConfig = await track.getDecoderConfig();
  if (!codec || !decoderConfig || !output.format.getSupportedCodecs().includes(codec)) {
    throw new Error('The selected DASH track uses an unsupported MP4 codec.');
  }
  const video = track.isVideoTrack();
  const source = video ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
  const metadata = { decoderConfig, languageCode: isoLanguage(declaredLanguage || await track.getLanguageCode()) };
  if (video) {
    metadata.transformationMatrix = await track.getTransformationMatrix();
    output.addVideoTrack(source, metadata);
  } else {
    output.addAudioTrack(source, metadata);
  }
  const packets = new EncodedPacketSink(track).packets();
  return { packets, source, offset, next: null, written: 0 };
}

async function mux(output, tracks, duration, signal, onProgress) {
  await output.start();
  for (const track of tracks) track.next = await track.packets.next();
  for (;;) {
    signal?.throwIfAborted();
    const remaining = tracks.filter(track => !track.next.done);
    if (!remaining.length) break;
    // Keep separate elementary streams interleaved while preserving each stream's decode order.
    const track = remaining.reduce((a, b) =>
      a.next.value.timestamp - a.offset <= b.next.value.timestamp - b.offset ? a : b);
    const packet = track.next.value;
    const time = packet.timestamp - track.offset;
    await track.source.add(track.offset ? packet.clone({ timestamp: time }) : packet);
    track.written++;
    if (duration > 0) onProgress(Math.min(0.99, Math.max(0, time / duration)));
    track.next = await track.packets.next();
    if (track.next.done) track.source.close();
  }
  if (tracks.some(track => !track.written)) throw new Error('A DASH track contained no media samples.');
  await output.finalize();
}

export async function saveDash(url, choiceId, writable, {
  signal, onProgress = () => {}, onActivity, qualityHeight = 0, audioLanguage = '', waitIfPaused, fetchMedia, checkpoint, onChoice,
} = {}) {
  const manifest = await readManifest(url, signal, fetchMedia);
  const preferences = languagePreferences(audioLanguage);
  const selected = choiceId && choiceId !== 'best' && choiceId !== 'auto'
    ? manifest.choices.find(track => track.id === choiceId) || manifest.audio.find(track => track.id === choiceId)
    : automaticChoice(manifest.choices, qualityHeight, preferences);
  if (!selected) throw new Error('That DASH quality is no longer available. Refresh the quality list.');
  onChoice?.(selected.id, selected);
  const selectedPlan = plan(selected, manifest);
  const root = await navigator.storage.getDirectory();
  const tempName = 'dash-input-' + crypto.randomUUID();
  const directory = await root.getDirectoryHandle(tempName, { create: true });
  const inputs = [];
  const tracks = [];
  let output;
  let reported = -1;
  // An MP4 representation can already include its soundtrack even when the manifest lists external audio.
  const activity = {
    phase: 'fetching',
    completed: 0,
    total: selected.kind === 'video' && manifest.hasAudio ? 0 : selectedPlan.segments.length,
    bytes: 0,
  };
  let nextActivity = 0;
  function publishActivity(force = false) {
    if (!onActivity) return;
    const now = performance.now();
    if (!force && now < nextActivity) return;
    nextActivity = now + 200;
    onActivity({ ...activity });
  }
  function recordTransfer(bytes, completed) {
    activity.bytes += bytes;
    activity.completed += completed;
    publishActivity();
  }
  const pausePoint = waitIfPaused && (async () => {
    signal?.throwIfAborted();
    await waitIfPaused();
    signal?.throwIfAborted();
  });
  const fetchParts = checkpoint ? await checkpoint.wrap(fetchMedia, JSON.stringify([manifest.base, manifest.revision, manifest.xml])) : fetchMedia;
  const transfer = {signal, pausePoint, fetchMedia:fetchParts, probeMedia:fetchMedia || anonymousMedia, onTransfer: recordTransfer};
  function progress(value) {
    if (value >= reported + 0.002 || value === 1) {
      reported = value;
      onProgress(value);
    }
  }
  try {
    publishActivity(true);
    const input = await stageTrack(directory, 'primary', selectedPlan, transfer, value => progress(value * 0.55));
    inputs.push(input);
    output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new StreamTarget(writable, { chunked: true }) });
    const video = await input.getPrimaryVideoTrack();
    let audio = await preferredAudioTrack(input, preferences);
    let declaredLanguage = selected.kind === 'audio' && selected.language !== 'und' ? selected.language : null;
    let audioOffset = selectedPlan.offset;
    if (selected.kind === 'video') {
      if (!video) throw new Error('The selected DASH video track is missing.');
      tracks.push(await outputTrack(output, video, selectedPlan.offset));
      const external = manifest.audio.length ? preferredRepresentation(manifest.audio, preferences) : null;
      const preferExternal = audio && external && preferences.length &&
        languageRank(external.language, preferences) < languageRank(await audio.getLanguageCode(), preferences);
      if ((!audio && manifest.hasAudio) || preferExternal) {
        if (!manifest.audio.length) throw new Error('The DASH soundtrack has no supported MP4 representation.');
        const audioPlan = plan(external, manifest);
        activity.total = selectedPlan.segments.length + audioPlan.segments.length;
        publishActivity(true);
        const audioInput = await stageTrack(directory, 'audio', audioPlan, transfer, value => progress(0.55 + value * 0.25));
        inputs.push(audioInput);
        audio = await preferredAudioTrack(audioInput, preferences);
        if (!audio) throw new Error('The DASH soundtrack is missing.');
        declaredLanguage = external.language !== 'und' ? external.language : null;
        audioOffset = audioPlan.offset;
      }
    } else if (!audio) {
      throw new Error('The selected DASH audio track is missing.');
    }
    if (audio) tracks.push(await outputTrack(output, audio, audioOffset, declaredLanguage));
    if (!activity.total) activity.total = selectedPlan.segments.length;
    publishActivity(true);
    if (pausePoint) await pausePoint();
    activity.phase = 'assembling';
    publishActivity(true);
    progress(0.8);
    await mux(output, tracks, manifest.duration, signal, value => progress(0.8 + value * 0.2));
    progress(1);
    return {video:selected.kind === 'video', audio:!!audio, width:selected.width, height:selected.height,
      duration:manifest.duration, language:declaredLanguage || (audio && await audio.getLanguageCode())};
  } finally {
    for (const track of tracks) await track.packets.return().catch(() => {});
    if (output && output.state !== 'finalized') await output.cancel().catch(() => {});
    for (const input of inputs) input.dispose();
    await root.removeEntry(tempName, { recursive: true }).catch(() => {});
  }
}
