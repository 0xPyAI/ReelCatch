import { xMediaSource } from './catalog.js';
import { youtubeMediaSource, youtubeInterfaceSound } from './youtube.js';

const audioExtensions = new Set(['aac', 'aif', 'aiff', 'flac', 'm4a', 'mka', 'mp3', 'oga', 'ogg', 'opus', 'wav', 'weba', 'wma']);
const videoExtensions = new Set(['3g2', '3gp', 'asf', 'avi', 'flv', 'm4v', 'mkv', 'mov', 'mp4', 'mpe', 'mpeg', 'mpg', 'ogv', 'vob', 'webm', 'wmv']);
const hlsMimes = new Set(['application/vnd.apple.mpegurl', 'application/mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']);
const genericMimes = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/download', 'application/x-download', 'application/force-download']);
const mediaMimes = new Map(Object.entries({
  'audio/aac': 'aac', 'audio/aacp': 'aac', 'audio/x-aac': 'aac',
  'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/mp3': 'mp3', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/wav': 'wav', 'audio/wave': 'wav', 'audio/x-wav': 'wav', 'audio/vnd.wave': 'wav',
  'audio/webm': 'weba', 'audio/x-matroska': 'mka', 'audio/x-ms-wma': 'wma',
  'video/3gpp': '3gp', 'video/3gpp2': '3g2', 'video/avi': 'avi', 'video/x-msvideo': 'avi',
  'video/mp4': 'mp4', 'video/mpeg': 'mpeg', 'video/ogg': 'ogv', 'video/quicktime': 'mov',
  'video/webm': 'webm', 'video/x-flv': 'flv', 'video/x-m4v': 'm4v', 'video/x-matroska': 'mkv',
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

function isFragment(url, name) {
  if (/\.(?:m4s|m4f|cmfa|cmfv|cmft|ts|m2ts|ism[av]|frag|key)$/i.test(name)) return true;
  if (name === 'segment.mp4' && /(?:^|\.)vimeocdn\.com$/i.test(url.hostname) && url.searchParams.has('sid')) return true;
  if (/^(?:init(?:ialization)?(?:[-_.].*)?|(?:chunk|segment|frag(?:ment)?)[-_]?(?:\d+|(?:stream|audio|video|v|a)\d*[-_]\d+)(?:[-_.].*)?)\.(?:mp4|webm|m4[av]|aac)$/i.test(name)) return true;
  return /^(?:bytes=)?\d+-\d*$/i.test(url.searchParams.get('range') || '') ||
    (url.searchParams.has('bytestart') && url.searchParams.has('byteend'));
}

function format(ext) {
  if (ext === 'm3u8') return { kind: 'hls', ext, mediaType: 'stream' };
  if (ext === 'mpd') return { kind: 'dash', ext, mediaType: 'stream' };
  if (videoExtensions.has(ext)) return { kind: 'file', ext, mediaType: 'video' };
  if (audioExtensions.has(ext)) return { kind: 'file', ext, mediaType: 'audio' };
  return null;
}

function downloadQueryName(url, basename) {
  if (!url.search || !/^(?:download|file|media|stream|attachment|get)(?:\.[\w-]+)?$/i.test(basename)) return '';
  return ['filename', 'file', 'download'].map(key => url.searchParams.get(key))
    .find(n => n && !/[:/\\]/.test(n) && format(extensionOf(n))) || '';
}

function identify(url, mime, filename = '') {
  if (xMediaSource(url)?.fragment || youtubeMediaSource(url)?.fragment || youtubeInterfaceSound(url)) return null;
  const basename = decoded(url.pathname.split('/').pop());
  if (isFragment(url, basename) || (filename && isFragment(url, filename))) return null;
  const type = typeof mime === 'string' ? mime.split(';', 1)[0].trim().toLowerCase() : '';
  // Download handlers often put the actual filename in a query parameter.
  const queryName = downloadQueryName(url, basename);
  if (queryName && isFragment(url, queryName)) return null;
  const ext = extensionOf(filename) || (queryName && extensionOf(queryName)) || extensionOf(basename);
  if (hlsMimes.has(type)) return format('m3u8');
  if (type === 'application/dash+xml') return format('mpd');
  const fromType = mediaMimes.get(type);
  if (fromType) return format(fromType);
  if (genericMimes.has(type)) return format(ext);
  if (type === 'application/mp4') return format(ext === 'm4a' || ext === 'm4v' ? ext : 'mp4');
  if (type === 'application/ogg' && ['ogg', 'oga', 'ogv', 'opus'].includes(ext)) return format(ext);
  if (type === 'text/plain' && ['mpd', 'm3u8'].includes(ext)) return format(ext);
  if (ext === 'mpd' && ['text/xml', 'application/xml'].includes(type)) return format(ext);
  return null;
}

export function classifyMedia(value, mime = '') {
  const url = parseUrl(value);
  return url ? identify(url, mime) : null;
}

export function isMediaFragment(value, mime = "") {
  if (/^(?:image\/|text\/(?:html|css|javascript)|application\/(?:javascript|ecmascript))/i.test(mime)) return false;
  const url = parseUrl(value);
  if (!url) return false;
  const name = decoded(url.pathname.split('/').pop());
  return !/\.key$/i.test(name) && !!(isFragment(url, name) || xMediaSource(url)?.fragment || youtubeMediaSource(url)?.fragment);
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
    if (typeof value === 'string' && /^(?:content-(?:type|disposition|range|length))$/i.test(name)) headers.set(name.toLowerCase(), value);
  }
  const suppliedName = dispositionFilename(headers.get('content-disposition'));
  const media = identify(url, headers.get('content-type'), suppliedName);
  if (!media) return null;
  const basename = decoded(url.pathname.split('/').pop());
  const name = suppliedName || (format(extensionOf(basename)) ? basename : downloadQueryName(url, basename));
  const bytes = media.kind === 'file' ? byteCount(headers, statusCode) : undefined;
  const result = { url: url.href, ...media };
  if (name) result.filename = safeFilename(name, media.ext);
  if (bytes !== undefined) result.bytes = bytes;
  return result;
}
