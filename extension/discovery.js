import { xMediaSource } from './catalog.js';
import { youtubeMediaSource, youtubeInterfaceSound } from './youtube.js';

const audioExtensions = new Set(['aac', 'aif', 'aiff', 'flac', 'm4a', 'mka', 'mp3', 'oga', 'ogg', 'opus', 'wav', 'weba', 'wma']);
const videoExtensions = new Set(['3g2', '3gp', 'asf', 'avi', 'flv', 'm4v', 'mkv', 'mov', 'mp4', 'mpe', 'mpeg', 'mpg', 'ogv', 'vob', 'webm', 'wmv']);
const hlsMimes = new Set(['application/vnd.apple.mpegurl', 'application/mpegurl', 'application/x-mpegurl', 'application/m3u8', 'application/x-m3u8',
  'audio/mpegurl', 'audio/x-mpegurl', 'video/mpegurl', 'video/x-mpegurl']);
const genericMimes = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/x-octet-stream', 'application/binary', 'application/x-binary',
  'application/download', 'application/x-download', 'application/force-download']);
const placeholderExtensions = new Set(['bin', 'dat', 'tmp']);
const nonMediaRequests = new Set(['script', 'stylesheet', 'image', 'imageset', 'font', 'ping', 'beacon', 'csp_report', 'object_subrequest']);
const mediaMimes = new Map(Object.entries({
  'audio/aac': 'aac', 'audio/aacp': 'aac', 'audio/x-aac': 'aac',
  'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/mp4': 'm4a', 'audio/x-mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/mp3': 'mp3', 'audio/x-mp3': 'mp3', 'audio/mpeg': 'mp3', 'audio/x-mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/wav': 'wav', 'audio/wave': 'wav', 'audio/x-wav': 'wav', 'audio/vnd.wave': 'wav',
  'audio/webm': 'weba', 'audio/x-matroska': 'mka', 'audio/x-ms-wma': 'wma',
  'video/3gpp': '3gp', 'video/3gpp2': '3g2', 'video/avi': 'avi', 'video/x-msvideo': 'avi',
  'video/mp4': 'mp4', 'video/x-mp4': 'mp4', 'video/mpeg': 'mpeg', 'video/ogg': 'ogv', 'video/quicktime': 'mov',
  'video/webm': 'webm', 'video/x-flv': 'flv', 'video/x-m4v': 'm4v', 'video/m4v': 'm4v', 'video/x-matroska': 'mkv',
  'video/x-ms-asf': 'asf', 'video/x-ms-wmv': 'wmv',
}));

function parseUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 16384) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function decoded(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function extensionOf(name) {
  return name.match(/\.([a-z0-9]{2,5})$/i)?.[1].toLowerCase() || '';
}

function isFragmentName(url, name) {
  if (/\.(?:m4s|m4f|cmfa|cmfv|cmft|ts|m2ts|ism[av]|frag|key)$/i.test(name)) return true;
  if (name === 'segment.mp4' && /(?:^|\.)vimeocdn\.com$/i.test(url.hostname) && url.searchParams.has('sid')) return true;
  if (!/\.(?:mp4|webm|m4[av]|aac)$/i.test(name)) return false;
  const stem = name.slice(0, name.lastIndexOf('.'));
  return /^(?:init(?:ialization)?(?:[-_.].*)?|(?:chunk|seg(?:ment)?|frag(?:ment)?)[-_.]?(?:\d+|(?:stream|audio|video|v|a)\d*[-_]\d+)(?:[-_.].*)?)$/i.test(stem) ||
    /^(?:stream[-_]?\d+|(?:audio|video)(?:[-_.]\d+(?:p|x\d+)?)?)[-_.]init(?:ialization)?$/i.test(stem);
}

function byteOffset(value) {
  return /^\d{1,16}$/.test(value || '') && Number.isSafeInteger(Number(value));
}

function byteRangeUrl(url) {
  let start, end;
  for (const [key, value] of url.searchParams) {
    const field = key.toLowerCase().replace(/[-_]/g, '');
    // OK.ru and VK players ask for a part of a file with bytes=START-END in the address.
    if (field === 'range' || field === 'byterange' || field === 'bytes') {
      const m = /^(?:bytes=)?(\d{1,16})-(\d{0,16})$/i.exec(value);
      if (m && byteOffset(m[1]) && (!m[2] || (byteOffset(m[2]) && Number(m[2]) >= Number(m[1])))) return true;
    } else if (field === 'bytestart' || field === 'startbyte') start = value;
    else if (field === 'byteend' || field === 'endbyte') end = value;
  }
  return byteOffset(start) && byteOffset(end) && Number(start) <= Number(end);
}

function format(ext) {
  if (ext === 'm3u8') return { kind: 'hls', ext, mediaType: 'stream' };
  if (ext === 'mpd') return { kind: 'dash', ext, mediaType: 'stream' };
  if (videoExtensions.has(ext)) return { kind: 'file', ext, mediaType: 'video' };
  if (audioExtensions.has(ext)) return { kind: 'file', ext, mediaType: 'audio' };
  return null;
}

function mimeType(value) {
  return typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : '';
}

function mimeFormat(type, ext) {
  if (hlsMimes.has(type)) return format('m3u8');
  if (type === 'application/dash+xml') return format('mpd');
  if (type === 'application/mp4') return format(ext === 'm4a' || ext === 'm4v' ? ext : 'mp4');
  if (type === 'application/ogg' && ['ogg', 'oga', 'ogv', 'opus'].includes(ext)) return format(ext);
  return format(mediaMimes.get(type));
}

function queryHints(url, basename, allowOpaque) {
  const hints = {name: '', mime: ''};
  if (!url.search) return hints;
  const handler = /^(?:download|file|media|stream|attachment|get)(?:\.[\w-]+)?$/i.test(basename);
  const page = /^(?:watch|view|player|embed|share|search|index)(?:\.|$)/i.test(basename);
  const ext = extensionOf(basename);
  if (!handler && (!allowOpaque || page || (ext && !placeholderExtensions.has(ext)))) return hints;
  for (const [key, value] of url.searchParams) {
    const field = key.toLowerCase();
    if (field === 'filename' || (handler && (field === 'file' || field === 'download'))) {
      const name = value.trim();
      // Query values can be links to another page. Accept only a leaf filename.
      if (!name || name.length > 255 || /[:/\\?#\u0000-\u001f]/.test(decoded(name))) continue;
      if (format(extensionOf(name)) || isFragmentName(url, name)) {
        if (field === 'filename' || !hints.name) hints.name = name;
      }
    } else if (['mime', 'mimetype', 'type', 'content-type', 'response-content-type'].includes(field) && value.length <= 160) {
      const type = mimeType(value);
      if (!hints.mime && mimeFormat(type)) hints.mime = type;
    }
  }
  return hints;
}

function identify(url, type, filename, basename, hints) {
  if (xMediaSource(url)?.fragment || youtubeMediaSource(url)?.fragment || youtubeInterfaceSound(url)) return null;
  // TikTok's web app plays short interface clips from its static folder. They are not posted videos.
  if (/(?:^|\.)tiktokcdn(?:-us)?\.com$/i.test(url.hostname) && /^\/obj\/tiktok-web/i.test(url.pathname)) return null;
  if (byteRangeUrl(url) || [basename, filename, hints.name].some(name => isFragmentName(url, name))) return null;
  const suppliedExt = extensionOf(filename), pathExt = extensionOf(basename), queryExt = extensionOf(hints.name);
  const named = format(suppliedExt) || format(pathExt);
  const header = mimeFormat(type, named?.ext || queryExt);
  if (header) return header;
  // An explicit non-media download name outweighs a suggestion in the URL.
  if (suppliedExt && !format(suppliedExt) && !placeholderExtensions.has(suppliedExt)) return null;
  const candidate = named || mimeFormat(hints.mime, queryExt) || format(queryExt);
  if (genericMimes.has(type)) return candidate;
  if (type === 'text/plain' && ['hls', 'dash'].includes(candidate?.kind)) return candidate;
  if (candidate?.kind === 'dash' && ['text/xml', 'application/xml'].includes(type)) return candidate;
  return null;
}

export function classifyMedia(value, mime = '') {
  const url = parseUrl(value);
  if (!url) return null;
  const name = decoded(url.pathname.split('/').pop());
  return identify(url, mimeType(mime), '', name, queryHints(url, name, false));
}

export function isMediaFragment(value, mime = "") {
  const type = mimeType(mime);
  if (!genericMimes.has(type) && !/^(?:audio|video)\//.test(type) && !mimeFormat(type)) return false;
  const url = parseUrl(value);
  if (!url) return false;
  const name = decoded(url.pathname.split('/').pop());
  const query = queryHints(url, name, !!type).name;
  const mediaRange = (mimeFormat(type) || format(extensionOf(name)) || format(extensionOf(query))) && byteRangeUrl(url);
  return !/\.key$/i.test(name) && !/\.key$/i.test(query) &&
    !!(isFragmentName(url, name) || isFragmentName(url, query) || mediaRange || xMediaSource(url)?.fragment || youtubeMediaSource(url)?.fragment);
}

// Stream pieces often carry an ordinary media extension and differ only by a counter, such as
// video_12.m4v or 7.mp4. The family names every sibling of one such counter. Query strings are ignored.
export function segmentFamily(value) {
  const url = parseUrl(value);
  if (!url) return '';
  const name = decoded(url.pathname.split('/').pop());
  const numbered = /^(.*?)\d+(\D*\.(?:mp4|m4v|m4a|webm|aac|mp3))$/i.exec(name);
  return numbered ? url.origin + url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1) + numbered[1] + '#' + numbered[2].toLowerCase() : '';
}

export function safeFilename(title, ext) {
  const requested = typeof ext === 'string' ? ext.toLowerCase() : '';
  const suffix = format(requested) || ['vtt', 'srt'].includes(requested) ? requested : 'mp4';
  let stem = String(title || '').normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ');
  stem = stem.trim().replace(/[. ]+$/g, '');
  if (stem.toLowerCase().endsWith('.' + suffix) || format(extensionOf(stem))) stem = stem.slice(0, stem.lastIndexOf('.'));
  stem = stem.replace(/^[.\s]+/, '').replace(/\s+/g, ' ').trim();
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(stem)) stem = '_' + stem;
  // A filename component is limited to 255 bytes on several download filesystems.
  const buffer = new Uint8Array(235 - suffix.length);
  const { read } = new TextEncoder().encodeInto(stem, buffer);
  const short = stem.slice(0, read);
  return (short.replace(/[. ]+$/g, '') || 'Media') + '.' + suffix;
}

function dispositionFilename(header) {
  if (!header) return '';
  const extended = /(?:^|;)\s*filename\*\s*=\s*"?UTF-8'[^']*'([^";]*)/i.exec(header);
  if (extended) {
    try { return decodeURIComponent(extended[1].trim()).split(/[/\\]/).pop(); } catch { /* Try filename instead. */ }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/i.exec(header);
  return (plain?.[1]?.replace(/\\(["\\])/g, '$1') ?? plain?.[2]?.trim() ?? '').split(/[/\\]/).pop();
}

export function byteCount(headers, status) {
  // Downloads are decoded by the browser. A compressed transfer's length and
  // range describe the encoded representation, so neither predicts the saved size.
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return undefined;
  const range = headers.get('content-range');
  if (range) {
    const parts = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(range.trim());
    if (!parts) return undefined;
    const [start, end, total] = parts.slice(1).map(Number);
    return Number.isSafeInteger(total) && start <= end && end < total ? total : undefined;
  }
  if (status === 206) return undefined;
  const length = headers.get('content-length') || '';
  const bytes = /^\d+$/.test(length) ? Number(length) : 0;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function fromResponse(details) {
  const { statusCode, method } = details;
  if (!(statusCode >= 200 && statusCode < 300) || statusCode === 204 || statusCode === 205) return null;
  if (method && method !== 'GET' && method !== 'HEAD') return null;
  const url = parseUrl(details.url);
  if (!url) return null;
  const headers = new Map();
  for (const { name, value } of details.responseHeaders || []) {
    if (typeof value === 'string' && /^content-(?:type|disposition|range|length|encoding)$/i.test(name)) headers.set(name.toLowerCase(), value);
  }
  const suppliedName = dispositionFilename(headers.get('content-disposition'));
  const type = mimeType(headers.get('content-type'));
  if (nonMediaRequests.has(details.type) && genericMimes.has(type)) return null;
  const basename = decoded(url.pathname.split('/').pop());
  const observed = genericMimes.has(type) ? !!type || details.type === 'media' || !!suppliedName : ['text/plain', 'text/xml', 'application/xml'].includes(type);
  const hints = queryHints(url, basename, observed && !nonMediaRequests.has(details.type));
  const media = identify(url, type, suppliedName, basename, hints);
  if (!media) return null;
  const nameFromUrl = (format(extensionOf(basename)) && basename) || hints.name;
  const placeholder = placeholderExtensions.has(extensionOf(suppliedName));
  const name = placeholder ? (nameFromUrl || suppliedName.slice(0, suppliedName.lastIndexOf('.'))) : (suppliedName || nameFromUrl);
  const bytes = media.kind === 'file' ? byteCount(headers, statusCode) : undefined;
  const result = { url: url.href, ...media };
  if (name) result.filename = safeFilename(name, media.ext);
  if (bytes !== undefined) result.bytes = bytes;
  return result;
}
