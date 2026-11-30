import assert from "node:assert/strict";
import {test} from "node:test";
import {mediaCatalog, signedResource} from "../extension/catalog.js";
import {createQualityPicker} from "../extension/quality.js";
import {inspectHls} from "../extension/hls.js";
import {checkLink} from "../extension/link-check.js";
import {parsePlaylist, playerResponse, playlistItem} from "../extension/playlist.js";
import {normalizeOptions} from "../extension/preferences.js";
import {audioMetadata} from "../extension/audio-tags.js";

const base = "https://media.example/";
function response(text, url, init) {
  const res = new Response(text, init);
  Object.defineProperty(res, "url", {value:url});
  return res;
}

test("declared media group with their master across discovery orders and keep unrelated sources separate", () => {
  const master = {id:"master",kind:"hls",url:base+"main.m3u8",frame:"document",manifestChildren:[base+"720.m3u8",base+"en.m3u8"]};
  const child = {id:"child",kind:"hls",url:base+"720.m3u8",frame:"frame-0",poster:base+"still.jpg"};
  const another = {...child,id:"other",url:base+"other/720.m3u8"};
  const embedded = {...child,id:"iframe",frame:"another-document"};
  for (const cards of [[master,child,another,embedded],[embedded,another,child,master]]) {
    const {items,byId} = mediaCatalog(cards, base, "document");
    assert.equal(items.length,3);
    assert.equal(byId.get("child"),byId.get("master"));
    assert.equal(byId.get("child").url,master.url);
    assert.equal(byId.get("master").poster,child.poster);
    assert.notEqual(byId.get("child"),byId.get("iframe"));
  }
  const otherMaster = {...master,id:"different",url:base+"other.m3u8"};
  assert.equal(mediaCatalog([child,master,otherMaster],base,"document").items.length,3);
  assert.equal(signedResource(base+"movie?id=2&X-Amz-Signature=a"),signedResource(base+"movie?X-Amz-Signature=b&id=2"));
  assert.notEqual(signedResource(base+"movie?id=1&Signature=a"),signedResource(base+"movie?id=2&Signature=b"));
  assert.equal(signedResource(base+"movie?Expires=1"),null);
});

test("quality labels distinguish exact bytes and estimated outputs and carry the chosen MP3 rate", () => {
  let state;
  const picker = createQualityPicker(value => {state = value;});
  picker.update({url:base+"clip.mp4",kind:"file",height:720,duration:100,bytes:15000000},{format:"source",qualityHeight:0});
  assert.equal(state.entries[0].label,"720p · Original · 15 MB");
  picker.choose("export/mp3/320");
  assert.equal(state.label,"320 kbps");
  assert.equal(state.entries.find(e => e.id === state.value).label,"Audio only · MP3 · 320 kbps · ~4 MB");
  assert.equal(normalizeOptions(picker.downloadOptions()).mp3Kbps,320);
  assert.equal(normalizeOptions({format:"mp3",mp3Kbps:999}).mp3Kbps,192);
  assert.equal(normalizeOptions({format:"mp4",audioTags:true}).audioTags,false);
});

test("HLS link check requests the selected variant, its soundtrack and the first byte in each declared range", async () => {
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="en",NAME="English",URI="en.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,AUDIO="en"\nbig.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360,AUDIO="en"\nsmall.m3u8';
  const media = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4",BYTERANGE="5@2"\n#EXTINF:6,\n#EXT-X-BYTERANGE:20@10\npart.mp4\n#EXT-X-ENDLIST';
  const audio = '#EXTM3U\n#EXTINF:6,\nsound.aac\n#EXT-X-ENDLIST';
  const seen = [], files = {"master.m3u8":master,"small.m3u8":media,"en.m3u8":audio};
  const fetchMedia = async (url,init) => {
    const name = url.slice(base.length);
    seen.push([name,new Headers(init.headers).get("range")]);
    return response(files[name] || "x",url);
  };
  const result = await checkLink({url:base+"master.m3u8",kind:"hls"},{choice:"auto",qualityHeight:360},AbortSignal.timeout(2000),fetchMedia);
  assert.equal(result.ok,true);
  assert.deepEqual(seen,[["master.m3u8",null],["small.m3u8",null],["en.m3u8",null],["init.mp4","bytes=2-2"],["part.mp4","bytes=10-10"],["sound.aac","bytes=0-0"]]);
  for (const code of [403,410]) {
    const res = await checkLink({url:base+"v.mp4",kind:"file"},{},AbortSignal.timeout(1000),async url=>response("",url,{status:code}));
    assert.equal(res.ok,false); assert.match(res.message,code === 403 ? /declined/ : /gone/);
  }
});

test("fixed VOD estimates use listed byte ranges or one bounded size probe; live streams skip size sampling", async () => {
  const ranged = "#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:4000@0\ns.ts\n#EXTINF:6,\n#EXT-X-BYTERANGE:6000\ns.ts\n#EXT-X-ENDLIST";
  const media = "#EXTM3U\n#EXTINF:2,\ns.ts\n#EXT-X-ENDLIST";
  const seen = [];
  async function inspect(doc) {
    return (await inspectHls(base+"one.m3u8",new AbortController().signal,async (url,init) => {
      if (url.endsWith(".m3u8")) return response(doc,url);
      seen.push(init.headers.Range);
      return response("x",url,{status:206,headers:{"Content-Range":"bytes 0-0/2000"}});
    },true))[0];
  }
  assert.equal((await inspect(ranged)).outputBitrate,8000); assert.deepEqual(seen,[]);
  assert.equal((await inspect(media)).outputBitrate,8000); assert.deepEqual(seen,["bytes=0-0"]);
  assert.equal((await inspect(media.replace("#EXT-X-ENDLIST",""))).live,true);
  assert.equal(seen.length,1);
});

test("M3U and PLS preserve episode names and order; HLS stays one video", () => {
  const url = base+"list/all.m3u";
  const expected = [{url:base+"list/b.mp4",kind:"file",title:"First"},{url:base+"list/a.m3u8",kind:"hls",title:"Second"}];
  assert.deepEqual(parsePlaylist("#EXTM3U\n#EXTINF:-1,First\nb.mp4\n#EXTINF:-1,Second\na.m3u8\nb.mp4",url),expected);
  assert.deepEqual(parsePlaylist("[playlist]\nTitle2=Second\nFile2=a.m3u8\nFile1=b.mp4\nTitle1=First",url),expected);
  const hls = "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\na.ts\n#EXT-X-ENDLIST";
  assert.equal(parsePlaylist(hls,base+"one.m3u8")[0].url,base+"one.m3u8");
  assert.throws(()=>parsePlaylist(hls),/playlist URL/);
  assert.throws(()=>parsePlaylist("file:///private.mp4\njavascript:alert(1)"),/No playable/);
});

test("playlist watch entries use only the matching video's published playable URLs", async () => {
  const id = "ox9A-v_QAbA", url = "https://www.youtube.com/watch?v="+id;
  const published = {playabilityStatus:{status:"OK"},videoDetails:{videoId:id,title:'A "quote" with } braces',lengthSeconds:"10"},
    streamingData:{hlsManifestUrl:"https://manifest.googlevideo.com/api/manifest/hls_variant/id/"+id+"/file/index.m3u8"}};
  const html = "<script>var ytInitialPlayerResponse = "+JSON.stringify(published)+"; window.unrelated = true;</script>";
  assert.deepEqual(playerResponse(html),published);
  const fetchMedia = async () => response(html,url);
  const item = await playlistItem({url},fetchMedia);
  assert.equal(item.id,"youtube/"+id); assert.equal(item.title,published.videoDetails.title);
  await assert.rejects(playlistItem({url:url.replace(id,"12345678901")},fetchMedia),/did not publish/);
});

test("audio metadata embeds supported art and keeps the title when a poster cannot be loaded", async () => {
  const signal = new AbortController().signal;
  const item = {url:base+"video.mp4",title:"Title",poster:base+"poster.jpg"};
  const image = await audioMetadata(item,"My clip",async () => new Response(new Uint8Array([255,216,255,1,2])),signal);
  assert.equal(image.tags.title,"My clip"); assert.equal(image.tags.images[0].kind,"coverFront");
  const unavailable = await audioMetadata(item,"",async () => new Response(null,{status:404}),signal);
  assert.deepEqual(unavailable.tags,{title:"Title"}); assert.match(unavailable.warning,/cover image/);
});
