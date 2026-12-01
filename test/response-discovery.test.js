import assert from 'node:assert/strict';
import {test} from 'node:test';
import {classifyMedia, fromResponse, isMediaFragment} from '../extension/discovery.js';

const origin = 'https://cdn.example';
function response(path, mime = 'application/octet-stream', extra = {}, request = {}) {
  return fromResponse({url: origin + path, statusCode: 200, method: 'GET', type: 'xmlhttprequest', ...request,
    responseHeaders: Object.entries({'Content-Type': mime, ...extra}).map(([name, value]) => ({name, value}))});
}

test('opaque media responses accept leaf filenames and explicit MIME hints without rewriting their URL', () => {
  const path = '/objects/45?FileName=Evening%20show.webm&id=3';
  const item = response(path);
  assert.deepEqual(item, {url: origin + path, kind: 'file', ext: 'webm', mediaType: 'video', filename: 'Evening show.webm'});
  assert.equal(response('/blob/82?type=video%2Fwebm', '', {}, {type: 'media'}).ext, 'webm');
  assert.equal(response('/123?mime=application%2Fvnd.apple.mpegurl').kind, 'hls');
  assert.equal(response('/abc?Content-Type=application%2Fdash%2Bxml', 'application/xml').kind, 'dash');
  assert.equal(response('/abc?filename=captures.m3u8', 'text/plain').kind, 'hls');
  assert.equal(response('/opaque?file=movie.mp4'), null);
  assert.equal(classifyMedia(origin + '/opaque?filename=movie.mp4'), null);
  assert.equal(classifyMedia(origin + '/download.php?file=movie.mp4').ext, 'mp4');
});

test('actual response MIME, disposition and recognizable media paths outrank opaque query hints', () => {
  assert.equal(response('/opaque?filename=x.mp4&mime=application%2Fdash%2Bxml', 'video/webm').ext, 'webm');
  const named = response('/thing.mp4', 'application/octet-stream', {'Content-Disposition': "attachment; filename*=UTF-8''Clip%20one.webm"});
  assert.equal(named.ext, 'webm');
  assert.equal(named.filename, 'Clip one.webm');
  const genericName = response('/real-video.mp4', 'application/octet-stream', {'Content-Disposition': 'attachment; filename="download.bin"'});
  assert.equal(genericName.filename, 'real-video.mp4');
  assert.equal(genericName.ext, 'mp4');
  assert.equal(response('/obj?filename=feature.webm', 'application/octet-stream', {'Content-Disposition': 'attachment; filename="data.tmp"'}).filename, 'feature.webm');
  assert.equal(response('/track?mime=video%2Fmp4', 'application/octet-stream', {'Content-Disposition': 'attachment; filename="report.pdf"'}), null);
  assert.equal(response('/opaque', 'video/x-mp4').ext, 'mp4');
  assert.equal(response('/opaque', 'audio/x-mpeg').ext, 'mp3');
  assert.equal(response('/opaque', 'video/x-mpegurl').kind, 'hls');
});

test('query suggestions cannot turn a viewer, unrelated request or non-media document into a video', () => {
  for (const type of ['text/html', 'application/json', 'application/problem+json', 'image/png', 'text/css']) {
    assert.equal(response('/obj?filename=clip.mp4&mime=video%2Fmp4', type), null);
  }
  for (const path of ['/watch?filename=clip.mp4', '/view.html?mime=video%2Fmp4', '/object?file=https%3A%2F%2Fexample.test%2Fclip.mp4',
    '/object?filename=https%253A%252F%252Felsewhere.test%252Fclip.mp4', '/object?filename=..%2Fclip.mp4',
    '/object?format=mp4', '/object?type=video', '/object?mime=text%2Fhtml']) assert.equal(response(path), null);
  assert.equal(response('/obj?filename=clip.mp4', 'text/plain'), null);
  assert.equal(response('/obj?filename=clip.mp4', '', {}, {type: 'xmlhttprequest'}), null);
  assert.equal(response('/obj?filename=clip.mp4', 'application/octet-stream', {}, {type: 'image'}), null);
  assert.equal(response('/obj?mime=video%2Fmp4', 'application/octet-stream', {}, {statusCode: 404}), null);
});

test('explicit segment names and URL byte slices stay out of downloads; ordinary full files and HTTP ranges remain', () => {
  for (const path of ['/seg-00001.mp4', '/seg_023.webm', '/stream0-init.mp4', '/video_720p_init.mp4', '/clip.mp4?startByte=3000&endByte=4000',
    '/content?Byte_Range=bytes%3D0-1499', '/clip.mp4?byte_start=0&byte_end=8']) {
    assert.equal(response(path, 'video/mp4'), null, path);
    assert.equal(isMediaFragment(origin + path, 'video/mp4'), true, path);
  }
  assert.equal(response('/opaque?filename=seg-12.mp4'), null);
  assert.equal(isMediaFragment(origin + '/opaque?filename=seg-12.mp4', 'application/octet-stream'), true);
  for (const type of ['application/json', 'application/problem+json', 'text/html', 'image/png', 'application/octet-stream', '']) {
    assert.equal(isMediaFragment(origin + '/api/items?range=0-49', type), false);
  }
  for (const path of ['/clip.mp4', '/segment.mp4', '/opening-segment.mp4', '/segway23.mp4', '/stream0-interview.mp4',
    '/film.mp4?start=0&end=2', '/film.mp4?byteStart=opening&byteEnd=credits', '/film.mp4?byteStart=8&byteEnd=0']) {
    assert.equal(response(path, 'video/mp4').ext, 'mp4', path);
    assert.equal(isMediaFragment(origin + path, 'video/mp4'), false, path);
  }
  assert.equal(response('/play?mime=video%2Fwebm', 'application/octet-stream', {'Content-Range': 'bytes 100-199/900', 'Content-Length': '100'}, {statusCode: 206}).bytes, 900);
  assert.equal(response('/clip.webm', 'video/webm', {'Content-Length': '100'}, {statusCode: 206}).bytes, undefined);
});

test('saved-file size excludes content-encoded transfer lengths and range totals', () => {
  const partial = {'Content-Range': 'bytes 100-199/900', 'Content-Length': '100'};
  assert.equal(response('/clip.webm','video/webm', {'Content-Length':'500','Content-Encoding':'gzip'}).bytes, undefined);
  assert.equal(response('/clip.webm','video/webm', {...partial,'Content-Encoding':'br'}, {statusCode:206}).bytes, undefined);
  assert.equal(response('/clip.webm','video/webm', {...partial,'Content-Encoding':'identity'}, {statusCode:206}).bytes, 900);
  assert.equal(response('/clip.webm','video/webm', partial, {statusCode:206}).bytes, 900);
});
