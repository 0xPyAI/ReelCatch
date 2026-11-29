import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {after, before, test} from 'node:test';
import {DOMParser} from '@xmldom/xmldom';
import {listCaptions, readCaption, toSrt} from '../extension/captions.js';

globalThis.DOMParser = DOMParser;
let server, origin;
const files = new Map();
before(async () => {
  server = createServer((req, res) => {
    const value = files.get(req.url);
    if (value === undefined) { res.writeHead(404); res.end(); return; }
    const bytes = Buffer.from(value);
    if (req.headers.range) {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range) || [];
      if (!end || Number(end) >= bytes.length) { res.writeHead(416); res.end(); return; }
      res.writeHead(206, {'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length});
      res.end(bytes.subarray(Number(start), Number(end) + 1));
    } else res.end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise(resolve => server.close(resolve)));

const vtt = (times, text) => 'WEBVTT\n\n' + times + '\n' + text + '\n';
const manifest = (kind, name) => ({kind, url: origin + name});

test('HTML tracks preserve languages, preference, settings, and numbered SRT output', async () => {
  const item = {...manifest('file', '/movie.mp4'), captions: [
    {url: '/cc/en.vtt', language: 'en-us', label: 'English CC', default: true},
    {url: '/cc/fr.srt', language: 'fr', label: 'Français'},
    {url: '/cc/en.vtt', language: 'en-US'},
    {url: 'file:///bad.vtt', language: 'en'}
  ]};
  files.set('/cc/en.vtt', vtt('00:00.150 --> 00:01.750 align:start', '<v Ann>Hello &amp; bye</v>'));
  files.set('/cc/fr.srt', '1\r\n00:00:00,150 --> 00:00:01,750\r\nSalut\r\n');
  const tracks = await listCaptions(item);
  assert.deepEqual(tracks.map(t => [t.language, t.default]), [['en-US', true], ['fr', false]]);
  assert.deepEqual(tracks.map(t => t.id), (await listCaptions(item)).map(t => t.id));
  const captions = await readCaption(tracks[0]);
  assert.equal(captions.label, 'English CC');
  assert.match(captions.vtt, /00:00:00\.150 --> 00:00:01\.750 align:start/);
  assert.equal(toSrt(captions.vtt), '1\n00:00:00,150 --> 00:00:01,750\nHello & bye\n');
  assert.match((await readCaption(tracks[1])).vtt, /00:00:01\.750\nSalut/);
});

test('HLS renditions align reset clocks across MPEGTS rollover and deduplicate overlapping cues', async () => {
  files.set('/subs/master', '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English, CC",LANGUAGE="en",DEFAULT=YES,URI="en.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Deutsch",LANGUAGE="de",URI="de.m3u8"\n');
  files.set('/subs/en.m3u8', '#EXTM3U\n#EXTINF:2,\n1.vtt\n#EXTINF:2,\n2.vtt\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\n3.vtt\n#EXT-X-ENDLIST');
  files.set('/subs/1.vtt', 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:8589844592\n\n00:01.500 --> 00:02.500\nCarry\n');
  files.set('/subs/2.vtt', 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:90000,LOCAL:00:00:02.000\n\n00:01.500 --> 00:02.500\nCarry\n\n00:02.700 --> 00:03.400\nSecond');
  files.set('/subs/3.vtt', 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:777\n\n00:00.250 --> 00:01.250\nThird');
  const tracks = await listCaptions(manifest('hls', '/subs/master'));
  assert.deepEqual(tracks.map(t => t.language), ['en', 'de']);
  const {vtt: text} = await readCaption(tracks[0]);
  assert.equal(text.split('Carry').length, 2);
  assert.match(text, /00:00:02\.700 --> 00:00:03\.400\nSecond/);
  assert.match(text, /00:00:04\.250 --> 00:00:05\.250\nThird/);
});

test('HLS WebVTT initialization headers and byte ranges can share one resource', async () => {
  const a = 'WEBVTT\n\n', b = '00:00.100 --> 00:00.900\nShared\n';
  files.set('/cc/ranges', a + b);
  files.set('/cc/list', '#EXTM3U\n#EXT-X-MAP:URI="ranges",BYTERANGE="' + a.length + '@0"\n#EXTINF:1,\n#EXT-X-BYTERANGE:' + b.length + '@' + a.length + '\nranges\n#EXT-X-ENDLIST');
  const result = await readCaption({source: 'hls', url: origin + '/cc/list', language: 'en', label: 'English'});
  assert.match(result.vtt, /00:00:00\.100 --> 00:00:00\.900\nShared/);
});

test('each manifest, segment and sidecar uses the fetch function of its own operation', async () => {
  const seen = [];
  files.set('/session/root', '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="English",LANGUAGE="en",URI="en.m3u8"');
  files.set('/session/en.m3u8', '#EXTM3U\n#EXTINF:1,\nen.vtt\n#EXT-X-ENDLIST');
  files.set('/session/en.vtt', vtt('00:00.100 --> 00:00.900', 'Yes'));
  const scoped = label => async (url, init) => {
    seen.push([label, new URL(url).pathname]);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.ok(init.signal instanceof AbortSignal);
    return fetch(url, init);
  };
  const [track] = await listCaptions(manifest('hls', '/session/root'), undefined, scoped('list'));
  await Promise.all([readCaption(track, undefined, scoped('stream')),
    readCaption({source: 'file', url: origin + '/session/en.vtt', format: 'vtt'}, undefined, scoped('sidecar'))]);
  assert.deepEqual(seen.filter(([key]) => key === 'list'), [['list','/session/root']]);
  assert.deepEqual(seen.filter(([key]) => key === 'stream'), [['stream','/session/en.m3u8'],['stream','/session/en.vtt']]);
  assert.deepEqual(seen.filter(([key]) => key === 'sidecar'), [['sidecar','/session/en.vtt']]);
});

const mpd = inner => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S"><Period>' + inner + '</Period></MPD>';
test('DASH discovers sidecars, resolves relative templates and reads nested TTML timing', async () => {
  files.set('/dash/text.mpd', mpd('<BaseURL>captions/</BaseURL>' +
    '<AdaptationSet lang="en" mimeType="text/vtt"><Role value="main"/><Representation id="wv"><SegmentTemplate timescale="1000" media="$RepresentationID$-$Time$.vtt"><SegmentTimeline><S t="0" d="2000" r="1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet>' +
    '<AdaptationSet lang="fr" mimeType="application/ttml+xml"><Label>French</Label><Representation id="fr"><BaseURL>fr.ttml</BaseURL></Representation></AdaptationSet>' +
    '<AdaptationSet lang="es" mimeType="text/vtt"><ContentProtection/><Representation id="locked"><BaseURL>x.vtt</BaseURL></Representation></AdaptationSet>'));
  files.set('/dash/captions/wv-0.vtt', vtt('00:00.100 --> 00:01.100', 'First'));
  files.set('/dash/captions/wv-2000.vtt', vtt('00:00.250 --> 00:01.100', 'Next'));
  files.set('/dash/captions/fr.ttml', '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25"><body><div begin="1s"><p begin="5f" dur="2s">Bon<span begin="1s">jour<br/>ici</span></p></div></body></tt>');
  const tracks = await listCaptions(manifest('dash', '/dash/text.mpd'));
  assert.deepEqual(tracks.map(t => [t.language, t.default]), [['en', true], ['fr', false]]);
  assert.match((await readCaption(tracks[0])).vtt, /00:00:02\.250 --> 00:00:03\.100\nNext/);
  assert.equal((await readCaption(tracks[1])).vtt, 'WEBVTT\n\n00:00:01.200 --> 00:00:02.200\nBon\n\n00:00:02.200 --> 00:00:03.200\nBonjour\nici\n');
});

const u32 = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes; };
const box = (type, ...parts) => { const body = Buffer.concat(parts.map(part => Buffer.from(part))); return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]); };
function initializer(codec) {
  const header = (...words) => Buffer.concat(words.map(u32));
  return box('moov', box('trak', box('tkhd', header(0,0,0,3)), box('mdia', box('mdhd', header(0,0,0,1000)),
    box('minf', box('stbl', box('stsd', header(0,1), box(codec, Buffer.alloc(8))))))),
    box('mvex', box('trex', header(0,3,1,0,0,0))));
}
function fragment(tick, samples) {
  const build = offset => box('moof', box('traf', box('tfhd', u32(0x020000), u32(3)), box('tfdt', u32(0), u32(tick)),
    box('trun', u32(0x301), u32(samples.length), u32(offset), ...samples.flatMap(([len, bytes]) => [u32(len), u32(bytes.length)]))));
  const moof = build(build(0).length + 8);
  return Buffer.concat([moof, box('mdat', ...samples.map(s => s[1]))]);
}

test('DASH demuxes fragmented wvtt and stpp at the subtitle track timescale', async () => {
  const set = (codec, lang) => '<AdaptationSet lang="' + lang + '" mimeType="application/mp4" codecs="' + codec + '"><Representation id="' + codec + '"><SegmentList timescale="1000" presentationTimeOffset="9000"><Initialization sourceURL="' + codec + '-init.mp4"/><SegmentURL media="' + codec + '.m4s"/></SegmentList></Representation></AdaptationSet>';
  files.set('/fmp4/cc.mpd', mpd(set('wvtt','en') + set('stpp','ja')));
  for (const c of ['wvtt','stpp']) files.set('/fmp4/' + c + '-init.mp4', initializer(c));
  const cue = box('vttc', box('iden', '1'), box('payl', 'Repeated'));
  files.set('/fmp4/wvtt.m4s', fragment(9000, [[1000,box('vtte')], [1000,cue], [500,cue]]));
  files.set('/fmp4/stpp.m4s', fragment(11000, [[1500, Buffer.from('<tt><body><p begin="0.2s" end="1s">Hello</p></body></tt>')]]));
  const tracks = await listCaptions(manifest('dash', '/fmp4/cc.mpd'));
  assert.match((await readCaption(tracks[0])).vtt, /00:00:01\.000 --> 00:00:02\.500\nRepeated/);
  assert.match((await readCaption(tracks[1])).vtt, /00:00:02\.200 --> 00:00:03\.000\nHello/);
});

test('a packaged fragmented MP4 subtitle track round-trips real overlapping WebVTT cues', async () => {
  const {BufferTarget, Mp4OutputFormat, Output, TextSubtitleSource} = await import('../extension/vendor/mediabunny.mjs');
  const target = new BufferTarget(), source = new TextSubtitleSource('webvtt');
  const output = new Output({target, format: new Mp4OutputFormat({fastStart: 'fragmented'})});
  output.addSubtitleTrack(source, {languageCode: 'eng'});
  await output.start();
  await source.add('WEBVTT\n\n00:00:01.000 --> 00:00:03.750\nLong\n\n00:00:02.000 --> 00:00:02.500\nOverlapping\n\n');
  source.close();
  await output.finalize();
  files.set('/muxed/cc.mp4', Buffer.from(target.buffer));
  files.set('/muxed/cc.mpd', mpd('<AdaptationSet lang="en" mimeType="application/mp4" codecs="wvtt"><Representation id="text"><BaseURL>cc.mp4</BaseURL></Representation></AdaptationSet>'));
  const [track] = await listCaptions(manifest('dash', '/muxed/cc.mpd'));
  const {vtt: text} = await readCaption(track);
  assert.match(text, /00:00:01\.000 --> 00:00:03\.750\nLong/);
  assert.match(text, /00:00:02\.000 --> 00:00:02\.500\nOverlapping/);
});

test('captions reject malformed maps, invalid times, oversized data, encrypted segments and aborted operations', async () => {
  const read = (path, source = 'file') => readCaption({source, format: 'vtt', url: origin + path, language: 'und', label: 'Test'});
  files.set('/invalid-map', 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000,MPEGTS:8589934592\n\n');
  await assert.rejects(read('/invalid-map'), /timestamp map/);
  files.set('/invalid-time', vtt('00:00.500 --> 00:00.400', 'Broken'));
  await assert.rejects(read('/invalid-time'), /before it starts/);
  files.set('/invalid-xml', '<!DOCTYPE tt><tt/>');
  await assert.rejects(read('/invalid-xml'), /document type/);
  files.set('/large-vtt', Buffer.alloc(4 * 1024 * 1024 + 1));
  await assert.rejects(read('/large-vtt'), /size limit/);
  files.set('/locked.m3u8', '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="locked.key"\n#EXTINF:3,\nsub.vtt\n#EXT-X-ENDLIST');
  await assert.rejects(read('/locked.m3u8', 'hls'), /Encrypted/);
  await assert.rejects(readCaption({url: origin + '/never'}, AbortSignal.abort()), {name: 'AbortError'});
});
