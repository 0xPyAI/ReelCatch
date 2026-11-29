const MAX_DOCUMENT = 4 * 1024 * 1024;
const MAX_TRACK = 32 * 1024 * 1024;
const MAX_SEGMENTS = 5000;
const MAX_CUES = 60000;
const utf8 = new TextDecoder('utf-8', {fatal: true});

function http(value, base) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16384) throw new Error('Invalid subtitle URL.');
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 16384) {
    throw new Error('Subtitle resources must use HTTP or HTTPS.');
  }
  url.hash = '';
  return url.href;
}

async function resource(address, signal, budget, range = null) {
  const url = http(address);
  const timeout = AbortSignal.timeout(30000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  active.throwIfAborted();
  const fetchMedia = budget.fetchMedia || fetch;
  const response = await fetchMedia(url, {signal: active, credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: range ? {Range: 'bytes=' + range.start + '-' + range.end} : undefined});
  const expected = range && (range.end - range.start + 1);
  const limit = Math.min(MAX_DOCUMENT, MAX_TRACK - budget.bytes);
  try {
    if (!response.ok || !response.body) throw new Error('The subtitle server returned HTTP ' + response.status + '.');
    if (range) {
      const returned = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get('content-range') || '');
      if (response.status !== 206 || !returned || Number(returned[1]) !== range.start || Number(returned[2]) !== range.end) {
        throw new Error('The subtitle server did not honor the requested byte range.');
      }
    } else if (response.status === 206) throw new Error('The subtitle server returned an incomplete resource.');
    if (Number(response.headers.get('content-length')) > limit || (expected && expected > limit)) throw new Error('The subtitle resource exceeds the size limit.');
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('The subtitle resource exceeds the size limit.');
      chunks.push(value);
    }
    if (expected && size !== expected) throw new Error('The subtitle byte range was incomplete.');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  budget.bytes += size;
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  return {url: http(response.url || url), bytes};
}

function decode(bytes) {
  try { return utf8.decode(bytes).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'); }
  catch { throw new Error('The subtitle resource is not UTF-8 text.'); }
}

function xmlDocument(text, expected) {
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(text)) throw new Error('Subtitle XML containing a document type or entity declaration is unsupported.');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.documentElement?.localName !== expected || doc.getElementsByTagNameNS('*', 'parsererror').length) {
    throw new Error('Invalid ' + expected + ' subtitle document.');
  }
  return doc.documentElement;
}

function children(node, name) {
  return Array.from(node.childNodes).filter(child => child.nodeType === 1 && child.localName === name);
}

function language(value) {
  try { return Intl.getCanonicalLocales(String(value || 'und').replaceAll('_', '-'))[0] || 'und'; }
  catch { return 'und'; }
}

function attributes(line) {
  const values = new Map();
  const rest = line.slice(line.indexOf(':') + 1);
  let at = 0;
  for (const m of rest.matchAll(/(?:^|,)([A-Z0-9-]+)=("[^"]*"|[^,"]+)/g)) {
    if (m.index !== at || values.has(m[1])) throw new Error('Malformed HLS subtitle attributes.');
    values.set(m[1], m[2].replace(/^"|"$/g, ''));
    at += m[0].length;
  }
  if (at !== rest.length) throw new Error('Malformed HLS subtitle attributes.');
  return values;
}

function hlsManifest(text) {
  const lines = text.trim().split('\n').map(s => s.trim()).filter(Boolean);
  if (lines.shift() !== '#EXTM3U') throw new Error('Invalid HLS subtitle playlist.');
  return lines;
}

function hlsTracks(text, url) {
  const tracks = [];
  for (const line of hlsManifest(text)) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const fields = attributes(line);
    if (fields.get('TYPE') !== 'SUBTITLES' || !fields.get('URI')) continue;
    const key = fields.get('STABLE-RENDITION-ID') || (fields.has('NAME') ? JSON.stringify([fields.get('GROUP-ID'), fields.get('NAME')]) : fields.get('URI'));
    tracks.push({source: 'hls', key, url: http(fields.get('URI'), url), language: fields.get('LANGUAGE'),
      label: fields.get('NAME'), default: fields.get('DEFAULT') === 'YES', format: 'vtt'});
    if (tracks.length > 64) throw new Error('The HLS playlist contains too many subtitle renditions.');
  }
  return tracks;
}

function suffixFormat(url) {
  const path = new URL(url).pathname;
  if (/\.(ttml|dfxp|xml)$/i.test(path)) return 'ttml';
  return /\.srt$/i.test(path) ? 'srt' : 'vtt';
}

function dashDuration(value) {
  if (!value) return null;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!m || !m.slice(1).some(Boolean)) throw new Error('Invalid DASH subtitle duration.');
  return Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
}

function dashTracks(text, url) {
  const mpd = xmlDocument(text, 'MPD');
  if (mpd.getAttribute('type') === 'dynamic') throw new Error('Live DASH subtitles require a finished recording.');
  const periods = children(mpd, 'Period');
  if (periods.length !== 1) throw new Error('Only single-period DASH subtitle tracks are supported.');
  const period = periods[0], total = dashDuration(mpd.getAttribute('mediaPresentationDuration'));
  const duration = dashDuration(period.getAttribute('duration')) ?? (total === null ? null : total - (dashDuration(period.getAttribute('start')) || 0));
  const tracks = [];
  for (const [si, set] of children(period, 'AdaptationSet').entries()) {
    for (const [ri, rep] of children(set, 'Representation').entries()) {
      const nodes = [rep, set, period, mpd];
      const attr = name => nodes.map(n => n.getAttribute(name)).find(Boolean) || '';
      const codec = attr('codecs').toLowerCase(), mime = attr('mimeType').toLowerCase();
      const basename = children(rep, 'BaseURL')[0]?.textContent || children(set, 'BaseURL')[0]?.textContent || '';
      let format;
      if (/^wvtt\b/.test(codec)) format = 'wvtt';
      else if (/^stpp\b/.test(codec)) format = 'stpp';
      else if (mime === 'text/vtt' || /\.vtt(?:[?#]|$)/i.test(basename)) format = 'vtt';
      else if (/ttml|dfxp/.test(mime) || /\.(?:ttml|dfxp)(?:[?#]|$)/i.test(basename)) format = 'ttml';
      else continue;
      if (nodes.some(node => children(node, 'ContentProtection').length)) continue;
      const key = JSON.stringify([set.getAttribute('id') ?? si, rep.getAttribute('id') ?? ri]);
      const label = children(rep, 'Label')[0]?.textContent || children(set, 'Label')[0]?.textContent;
      const roles = [...children(set, 'Role'), ...children(rep, 'Role')].map(n => n.getAttribute('value'));
      const track = {source: 'dash', url, key, format, language: attr('lang'), label, default: roles.includes('main')};
      tracks.push({track, nodes, duration});
      if (tracks.length > 64) throw new Error('The DASH manifest contains too many subtitle tracks.');
    }
  }
  return tracks;
}

export async function listCaptions(item, signal, fetchMedia) {
  signal?.throwIfAborted();
  const base = http(item.url), tracks = [];
  for (const row of (Array.isArray(item.captions) ? item.captions : []).slice(0, 32)) {
    try {
      const url = http(row.url, base);
      tracks.push({source: 'file', url, language: row.language, label: row.label,
        default: row.default === true, format: suffixFormat(url)});
    } catch { /* Ignore a detached or malformed HTML track. */ }
  }
  if (item.kind === 'hls' || item.kind === 'dash') {
    try {
      const file = await resource(base, signal, {bytes: 0, fetchMedia});
      const text = decode(file.bytes);
      tracks.push(...(item.kind === 'hls' ? hlsTracks(text, file.url) : dashTracks(text, file.url).map(t => ({...t.track, url: base}))));
    } catch (error) {
      if (signal?.aborted || !tracks.length) throw error;
    }
  }
  const found = new Set(), results = [];
  for (const track of tracks) {
    track.language = language(track.language);
    track.label = String(track.label || (track.language === 'und' ? 'Subtitles' : track.language)).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
    const identity = JSON.stringify([track.source, track.source === 'hls' ? base : track.url, track.key, track.language]);
    if (found.has(identity)) continue;
    found.add(identity);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
    track.id = 'sub-' + Array.from(new Uint8Array(hash).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
    results.push(track);
  }
  return results;
}

function vttTime(value) {
  const m = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)[.,](\d{3})$/.exec(value);
  if (!m) throw new Error('Invalid subtitle timestamp.');
  const ms = ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
  if (!Number.isSafeInteger(ms)) throw new Error('Subtitle timestamp exceeds the supported range.');
  return ms;
}

function stamp(ms, separator = '.') {
  const hours = Math.floor(ms / 3600000), minutes = Math.floor(ms / 60000) % 60, secs = Math.floor(ms / 1000) % 60;
  return [hours, minutes, secs].map(x => String(x).padStart(2, '0')).join(':') + separator + String(ms % 1000).padStart(3, '0');
}

function textCues(input, srt = false) {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const blocks = text.split(/\n[ \t]*\n+/);
  let map = null;
  if (!srt) {
    const [head, ...meta] = blocks.shift().split('\n');
    if (!/^WEBVTT(?:[ \t].*)?$/.test(head)) throw new Error('The subtitle file is missing its WebVTT header.');
    for (const line of meta) {
      if (!line.startsWith('X-TIMESTAMP-MAP=')) continue;
      const data = line.slice('X-TIMESTAMP-MAP='.length).split(',');
      const local = data.find(x => x.startsWith('LOCAL:')), pts = data.find(x => x.startsWith('MPEGTS:'));
      if (map || data.length !== 2 || !local || !pts || !/^\d{1,10}$/.test(pts.slice(7)) || Number(pts.slice(7)) >= 2**33) {
        throw new Error('Invalid WebVTT timestamp map.');
      }
      map = {local: vttTime(local.slice(6)), pts: Number(pts.slice(7))};
    }
  }
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    if (!block || (!srt && /^(?:NOTE(?:[ \t]|$)|STYLE$|REGION$)/.test(lines[0]))) continue;
    if (!lines[0].includes('-->')) lines.shift();
    const timing = /^(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(lines.shift() || '');
    if (!timing) throw new Error('Invalid subtitle cue timing.');
    const start = vttTime(timing[1]), end = vttTime(timing[2]);
    if (end <= start) throw new Error('A subtitle cue ends before it starts.');
    const payload = lines.join('\n').trim();
    if (payload) cues.push({start, end, text: payload, settings: srt ? '' : (timing[3] || '')});
    if (cues.length > MAX_CUES) throw new Error('The subtitle track contains too many cues.');
  }
  return {cues, map};
}

function escapeText(s) { return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }

function ttmlCues(text, defaultEnd = Infinity) {
  const tt = xmlDocument(text, 'tt');
  const param = name => Array.from(tt.attributes).find(a => a.localName === name)?.value;
  const base = param('timeBase') || 'media';
  if (base !== 'media' && base !== 'smpte') throw new Error('Wall-clock TTML timing is unsupported.');
  if (param('dropMode') && param('dropMode') !== 'nonDrop') throw new Error('Drop-frame TTML timecodes are unsupported.');
  const mult = (param('frameRateMultiplier') || '1 1').trim().split(/\s+/).map(Number);
  if (mult.length !== 2 || mult.some(n => !Number.isFinite(n) || n <= 0)) throw new Error('Invalid TTML frame rate multiplier.');
  const fps = Number(param('frameRate') || 30) * mult[0] / mult[1];
  const sub = Number(param('subFrameRate') || 1), tick = Number(param('tickRate') || (param('frameRate') ? fps * sub : 1));
  if (![fps, sub, tick].every(n => Number.isFinite(n) && n > 0)) throw new Error('Invalid TTML frame or tick rate.');
  function time(value) {
    let m = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d+)|:(\d+)(?:\.(\d+))?)?$/.exec(value);
    if (m) return 1000 * (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) +
      (m[5] ? (Number(m[5]) + Number(m[6] || 0) / sub) / fps : Number('0.' + (m[4] || 0))));
    if (value === '0') return 0;
    m = /^(\d+(?:\.\d+)?|\.\d+)(ms|h|m|s|f|t)$/.exec(value);
    if (!m) throw new Error('Invalid TTML time expression.');
    return Number(m[1]) * ({ms: 1, s: 1000, m: 60000, h: 3600000, f: 1000 / fps, t: 1000 / tick})[m[2]];
  }
  const cues = [];
  function visit(el, parentStart, parentEnd, words, depth) {
    if (depth > 64 || words?.length > 1000) throw new Error('The TTML subtitle is too deeply structured.');
    if (el.getAttribute('timeContainer') === 'seq') throw new Error('Sequential TTML timing is unsupported.');
    const start = parentStart + (el.hasAttribute('begin') ? time(el.getAttribute('begin')) : 0);
    const end = Math.min(parentEnd, el.hasAttribute('end') ? parentStart + time(el.getAttribute('end')) : Infinity,
      el.hasAttribute('dur') ? start + time(el.getAttribute('dur')) : Infinity);
    if (end <= start) return;
    const paragraph = el.localName === 'p';
    if (paragraph) words = [];
    for (const child of el.childNodes) {
      if (words && (child.nodeType === 3 || child.nodeType === 4)) words.push({start, end, text: child.nodeValue.replace(/\s+/g, ' ')});
      else if (words && child.localName === 'br') words.push({start, end, text: '\n'});
      else if (child.nodeType === 1 && ['body', 'div', 'p', 'span'].includes(child.localName)) visit(child, start, end, words, depth + 1);
    }
    if (!paragraph) return;
    const moments = [...new Set(words.flatMap(w => [w.start, w.end]))].sort((a, b) => a - b);
    for (let i = 0; i + 1 < moments.length; i++) {
      const a = moments[i], b = moments[i + 1];
      const text = words.filter(w => w.start <= a && w.end > a).map(w => w.text).join('').replace(/ *\n */g, '\n').trim();
      if (!text) continue;
      if (!Number.isFinite(b)) throw new Error('A TTML subtitle has no end time.');
      cues.push({start: a, end: b, text: escapeText(text), settings: ''});
      if (cues.length > MAX_CUES) throw new Error('The TTML track contains too many cues.');
    }
  }
  visit(tt, 0, defaultEnd, null, 0);
  return cues;
}

function append(target, cues, offset = 0) {
  if (target.length + cues.length > MAX_CUES) throw new Error('The subtitle track contains too many cues.');
  for (const cue of cues) target.push({...cue, start: cue.start + offset, end: cue.end + offset});
}

function byteRange(spec, url, previous) {
  const m = /^(\d+)(?:@(\d+))?$/.exec(spec);
  if (!m) throw new Error('Invalid HLS subtitle byte range.');
  const start = m[2] ? Number(m[2]) : previous?.url === url && previous.range ? previous.range.end + 1 : null;
  const end = start + Number(m[1]) - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Error('Invalid HLS subtitle byte range.');
  return {start, end};
}

function subtitleSegments(text, base) {
  const lines = hlsManifest(text);
  if (!lines.includes('#EXT-X-ENDLIST')) throw new Error('The HLS subtitle playlist is still live.');
  const segments = [];
  let header = null, duration = null, range = null, start = 0, discontinuity = true;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      if (attributes(line).get('METHOD') !== 'NONE') throw new Error('Encrypted subtitle playlists are unsupported.');
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = attributes(line), url = http(a.get('URI'), base);
      header = {url, range: a.has('BYTERANGE') ? byteRange(a.get('BYTERANGE'), url, header) : null};
    } else if (line.startsWith('#EXTINF:')) {
      duration = Number(line.slice(8).split(',')[0]);
      if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid HLS subtitle segment duration.');
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) range = line.slice('#EXT-X-BYTERANGE:'.length);
    else if (line === '#EXT-X-DISCONTINUITY') discontinuity = true;
    else if (line === '#EXT-X-GAP') throw new Error('The HLS subtitle playlist contains a missing segment.');
    else if (!line.startsWith('#')) {
      if (duration === null || segments.length >= MAX_SEGMENTS) throw new Error('Invalid or excessive HLS subtitle segments.');
      const url = http(line, base);
      segments.push({url, range: range ? byteRange(range, url, segments.at(-1)) : null, start, header, discontinuity});
      start += duration * 1000;
      duration = range = null;
      discontinuity = false;
    }
  }
  if (!segments.length) throw new Error('The HLS subtitle playlist is empty.');
  return segments;
}

async function readHlsTrack(file, budget, signal) {
  const text = decode(file.bytes);
  if (/^WEBVTT\b/.test(text)) return textCues(text).cues;
  const cues = [];
  let lastHeader, prefix, clock;
  for (const segment of subtitleSegments(text, file.url)) {
    if (segment.header && segment.header !== lastHeader) {
      const init = await resource(segment.header.url, signal, budget, segment.header.range);
      prefix = decode(init.bytes).trimEnd();
      if (!/^WEBVTT\b/.test(prefix)) throw new Error('This HLS subtitle initializer is not WebVTT.');
      lastHeader = segment.header;
    }
    const data = await resource(segment.url, signal, budget, segment.range);
    let body = decode(data.bytes);
    if (!/^WEBVTT\b/.test(body) && prefix) body = prefix + '\n\n' + body;
    const {cues: part, map} = textCues(body);
    if (segment.discontinuity) clock = null;
    let shift = 0;
    if (map) {
      // Anchor each discontinuity to the media playlist's presentation timeline.
      // Choose the 33-bit clock epoch nearest this segment's expected start.
      clock ??= {start: segment.start, pts: map.pts};
      const expected = clock.pts + (segment.start - clock.start) * 90;
      const unwrapped = map.pts + Math.round((expected - map.pts) / 2**33) * 2**33;
      shift = clock.start + (unwrapped - clock.pts) / 90 - map.local;
    }
    append(cues, part, shift);
  }
  return cues;
}

function readText(bytes, format, defaultEnd) {
  const text = decode(bytes);
  if (/^WEBVTT\b/.test(text)) return textCues(text).cues;
  if (/^\s*</.test(text) || format === 'ttml' || format === 'stpp') return ttmlCues(text, defaultEnd);
  return textCues(text, format === 'srt' || /^\s*(?:\d+\s*\n)?\d{1,}:\d{2}:\d{2},\d{3}/.test(text)).cues;
}

// Most timed-text documents use presentation times. Some encoders restart the
// cue clock for each segment. Only apply a local offset when the cues fit
// entirely in that segment's duration and would otherwise precede it.
function documentShift(cues, start, duration, mediaOffset = 0) {
  if (!cues.length) return 0;
  let first = Infinity, last = 0;
  for (const cue of cues) { first = Math.min(first, cue.start); last = Math.max(last, cue.end); }
  if (mediaOffset && first >= mediaOffset + start - 100 && last > mediaOffset + start) return -mediaOffset;
  return start > 0 && last <= duration + 100 && last <= start ? start : 0;
}

function childrenBoxes(data, start, end) {
  const boxes = [], view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let pos = start; pos < end;) {
    if (pos + 8 > end) throw new Error('Truncated MP4 subtitle box.');
    let size = view.getUint32(pos), head = 8;
    const type = String.fromCharCode(...data.subarray(pos + 4, pos + 8));
    if (size === 1) {
      if (pos + 16 > end) throw new Error('Truncated MP4 subtitle box header.');
      size = Number(view.getBigUint64(pos + 8));
      head += 8;
    } else if (!size) size = end - pos;
    if (!Number.isSafeInteger(size) || size < head || pos + size > end || boxes.length >= MAX_CUES) throw new Error('Invalid MP4 subtitle box size.');
    boxes.push({type, start: pos, body: pos + head, end: pos + size});
    pos += size;
  }
  return boxes;
}

function boxesIn(data, parent, type, skip = 0) {
  return parent ? childrenBoxes(data, parent.body + skip, parent.end).filter(b => b.type === type) : [];
}

function fieldsOf(bytes, box) {
  if (!box) throw new Error('The MP4 subtitle track is missing required metadata.');
  const view = new DataView(bytes.buffer, bytes.byteOffset + box.body, box.end - box.body);
  return {u8: at => view.getUint8(at), u32: at => view.getUint32(at), i32: at => view.getInt32(at),
    u64: at => { const n = Number(view.getBigUint64(at)); if (!Number.isSafeInteger(n)) throw new Error('MP4 subtitle timestamp or offset is too large.'); return n; }};
}

function parseInit(data, moov, format) {
  const first = (parent, type) => boxesIn(data, parent, type)[0];
  for (const trak of boxesIn(data, moov, 'trak')) {
    const mdia = first(trak, 'mdia'), stbl = first(first(mdia, 'minf'), 'stbl');
    if (!boxesIn(data, first(stbl, 'stsd'), format, 8).length) continue;
    const tkhd = fieldsOf(data, first(trak, 'tkhd')), mdhd = fieldsOf(data, first(mdia, 'mdhd'));
    const id = tkhd.u32(tkhd.u8(0) === 1 ? 20 : 12), scale = mdhd.u32(mdhd.u8(0) === 1 ? 20 : 12);
    if (!scale) throw new Error('The MP4 subtitle track has an invalid timescale.');
    const trex = boxesIn(data, first(moov, 'mvex'), 'trex').map(box => fieldsOf(data, box)).find(box => box.u32(4) === id);
    return {id, scale, duration: trex?.u32(12) || 0, size: trex?.u32(16) || 0};
  }
  throw new Error('The MP4 subtitle initializer does not declare its expected text track.');
}

function sampleCues(bytes, format, time, duration, cues, mediaOffset) {
  if (format === 'stpp') {
    const part = readText(bytes, format, duration);
    append(cues, part, documentShift(part, time, duration, mediaOffset));
    return;
  }
  for (const box of childrenBoxes(bytes, 0, bytes.length)) {
    if (box.type !== 'vttc') continue;
    const fields = childrenBoxes(bytes, box.body, box.end);
    const content = name => { const b = fields.find(field => field.type === name); return b ? decode(bytes.subarray(b.body, b.end)).trim() : ''; };
    const text = content('payl'), settings = content('sttg').replace(/[\r\n]/g, ' ');
    const sourceId = fields.find(field => field.type === 'vsid');
    const key = sourceId ? 'source-' + fieldsOf(bytes, sourceId).u32(0) : content('iden');
    if (text) append(cues, [{start: time, end: time + duration, text, settings, key}]);
  }
}

function mediaBoxes(bytes, boxes, meta, format, ref, mediaOffset, cues, nextTick, sampleStarts) {
  const mdats = boxes.filter(b => b.type === 'mdat');
  for (const moof of boxes.filter(b => b.type === 'moof')) {
    for (const traf of boxesIn(bytes, moof, 'traf')) {
      const header = fieldsOf(bytes, boxesIn(bytes, traf, 'tfhd')[0]), flags = header.u32(0) & 0xffffff;
      if (header.u32(4) !== meta.id) continue;
      let at = 8, base = moof.start, defaultDur = meta.duration, defaultSize = meta.size;
      if (flags & 1) { base = header.u64(at) - (ref.range?.start || 0); at += 8; }
      if (flags & 2) at += 4;
      if (flags & 8) { defaultDur = header.u32(at); at += 4; }
      if (flags & 16) defaultSize = header.u32(at);
      const tfdt = boxesIn(bytes, traf, 'tfdt')[0];
      let tick = nextTick ?? Math.round(((ref.time || 0) + mediaOffset / 1000) * meta.scale);
      if (tfdt) { const t = fieldsOf(bytes, tfdt); tick = t.u8(0) === 1 ? t.u64(4) : t.u32(4); }
      let position = mdats.find(b => b.start >= moof.end)?.body;
      for (const trun of boxesIn(bytes, traf, 'trun')) {
        const tr = fieldsOf(bytes, trun), f = tr.u32(0) & 0xffffff, count = tr.u32(4);
        if (count > MAX_CUES) throw new Error('An MP4 subtitle fragment contains too many samples.');
        let index = 8;
        if (f & 1) { position = base + tr.i32(index); index += 4; }
        if (f & 4) index += 4;
        for (let i = 0; i < count; i++) {
          const dur = f & 0x100 ? tr.u32(index) : defaultDur;
          if (f & 0x100) index += 4;
          const size = f & 0x200 ? tr.u32(index) : defaultSize;
          if (f & 0x200) index += 4;
          if (f & 0x400) index += 4;
          const cts = f & 0x800 ? (tr.u8(0) === 1 ? tr.i32(index) : tr.u32(index)) : 0;
          if (f & 0x800) index += 4;
          if (!dur || !mdats.some(box => position >= box.body && position + size <= box.end)) throw new Error('Invalid MP4 subtitle sample location or duration.');
          const start = (tick + cts) * 1000 / meta.scale - mediaOffset;
          if (format === 'wvtt') {
            sampleStarts.add(start);
            if (sampleStarts.size > MAX_CUES) throw new Error('The subtitle track contains too many samples.');
          }
          if (size) sampleCues(bytes.subarray(position, position + size), format, start, dur * 1000 / meta.scale, cues, mediaOffset);
          tick += dur;
          position += size;
        }
      }
      nextTick = tick;
    }
  }
  return nextTick;
}

function listClock(nodes) {
  const list = nodes.map(node => children(node, 'SegmentList')[0]).filter(Boolean);
  const attr = (name, fallback) => list.map(n => n.getAttribute(name)).find(Boolean) || fallback;
  const duration = Number(attr('duration', 0)) / Number(attr('timescale', 1));
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

async function readDashTrack(track, manifest, budget, signal) {
  const record = dashTracks(decode(manifest.bytes), manifest.url).find(r => r.track.key === track.key && r.track.format === track.format);
  if (!record) throw new Error('This DASH subtitle track is no longer available.');
  const {planDashRepresentation} = await import('./dash.js');
  const {segments, offset} = planDashRepresentation({nodes: record.nodes}, {base: manifest.url, duration: record.duration});
  if (segments.length > MAX_SEGMENTS) throw new Error('The DASH subtitle track has too many segments.');
  const embedded = ['wvtt', 'stpp'].includes(track.format);
  const cues = [], sampleStarts = new Set(), step = listClock(record.nodes);
  let meta, nextTick, index = 0, media = false;
  for (const [i, ref] of segments.entries()) {
    const file = await resource(ref.url, signal, budget, ref.range);
    if (embedded) {
      const boxes = childrenBoxes(file.bytes, 0, file.bytes.length);
      const moov = boxes.find(b => b.type === 'moov');
      if (moov) meta = parseInit(file.bytes, moov, track.format);
      if (boxes.some(b => b.type === 'moof')) {
        if (!meta) throw new Error('The fragmented MP4 subtitle initializer is missing.');
        nextTick = mediaBoxes(file.bytes, boxes, meta, track.format, ref, offset * 1000, cues, nextTick, sampleStarts);
        media = nextTick != null;
      }
    } else if (!ref.initialization) {
      const start = (ref.time ?? (step ? index * step : 0)) * 1000;
      const end = ((segments[i + 1]?.time ?? (step ? (index + 1) * step : record.duration)) ?? Infinity) * 1000;
      const part = readText(file.bytes, track.format, end);
      append(cues, part, documentShift(part, start, end - start, offset * 1000));
      index++;
    }
  }
  if (embedded && !media) throw new Error('This MP4 subtitle representation has no supported movie fragments.');
  // A wvtt sample describes the complete set of visible cues. Its decode
  // duration can extend past the following sample's presentation timestamp.
  if (sampleStarts.size) {
    const starts = [...sampleStarts].sort((a, b) => a - b);
    const next = new Map(starts.map((t, i) => [t, starts[i + 1] ?? Infinity]));
    for (const cue of cues) cue.end = Math.min(cue.end, next.get(cue.start));
  }
  return cues;
}

function normalized(cues, joinSamples) {
  const unique = new Set(), out = [], lastByText = new Map();
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  for (const cue of cues) {
    const start = Math.max(0, Math.round(cue.start)), end = Math.round(cue.end);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new Error('Invalid subtitle timeline.');
    if (end <= start) continue;
    const signature = JSON.stringify([start, end, cue.text, cue.settings]);
    if (unique.has(signature)) continue;
    unique.add(signature);
    const key = joinSamples && JSON.stringify([cue.text, cue.settings, cue.key]);
    const previous = key && lastByText.get(key);
    if (previous && previous.end === start) previous.end = end;
    else {
      const item = {...cue, start, end};
      out.push(item);
      if (key) lastByText.set(key, item);
    }
  }
  return out;
}

export async function readCaption(track, signal, fetchMedia) {
  signal?.throwIfAborted();
  const budget = {bytes: 0, fetchMedia};
  const file = await resource(track.url, signal, budget);
  let cues;
  if (track.source === 'hls') cues = await readHlsTrack(file, budget, signal);
  else if (track.source === 'dash') cues = await readDashTrack(track, file, budget, signal);
  else if (track.source === 'file') cues = readText(file.bytes, track.format);
  else throw new Error('Unknown subtitle source.');
  const rows = normalized(cues, track.format === 'wvtt').map(cue => stamp(cue.start) + ' --> ' + stamp(cue.end) +
    (cue.settings ? ' ' + cue.settings : '') + '\n' + cue.text);
  return {vtt: 'WEBVTT\n\n' + rows.join('\n\n') + (rows.length ? '\n' : ''), language: track.language, label: track.label};
}

export function toSrt(vtt) {
  const cues = textCues(vtt).cues;
  return cues.map((cue, i) => (i + 1) + '\n' + stamp(cue.start, ',') + ' --> ' + stamp(cue.end, ',') + '\n' +
    cue.text.replace(/<\/?(?:c(?:\.[^\s>]*)?|v|lang|ruby|rt)(?:\s+[^>]*)?>|<[\d:.]+>/gi, '')
      .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&')).join('\n\n') + (cues.length ? '\n' : '');
}
