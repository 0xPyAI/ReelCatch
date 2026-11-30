import assert from "node:assert/strict";
import {test} from "node:test";
import {mediaCatalog, availableQualities, downloadSource} from "../extension/catalog.js";
import {resolvedYoutubeItem, youtubeDownloadResolver} from "../extension/youtube-downloads.js";

const id = "8peJK-8BSQA", url = "https://www.youtube.com/watch?v=" + id;
const master = "https://manifest.googlevideo.com/api/manifest/hls_variant/id/" + id + "/source/youtube/file/index.m3u8";
const low = {id:"low", youtubeId:id, url:"https://r1.googlevideo.com/videoplayback?id=" + id + "&itag=18&mime=video%2Fmp4",
  kind:"file", ext:"mp4", width:640, height:360};

test("a resolved master and the 360p file share one YouTube card regardless of detection order", () => {
  const item = {...resolvedYoutubeItem({id,master,language:"en-US"},id), id:"master"};
  for (const input of [[low,item],[item,low]]) {
    const catalog = mediaCatalog(input,url);
    assert.equal(catalog.items.length,1);
    const card = catalog.byId.get("youtube/" + id);
    assert.equal(card.url,master);
    const qualities = availableQualities(card,[{id:"4k",width:3840,height:2160,label:"3840 × 2160"}]);
    assert.match(qualities[0].label,/2160p \(4K\)/);
    const selected = downloadSource(card,{choice:"4k"});
    assert.equal(selected.item.kind,"hls");
    assert.equal(selected.options.choice,"4k");
    assert.equal(selected.item.originalLanguage,"en-US");
    assert.equal(qualities.some(q=>q.height===360),true);
    assert.equal(availableQualities(card,[{id:"360",width:640,height:360,label:"360p · 640 × 360"}]).length,1);
  }
});

test("the direct-track fallback keeps 4K DASH and removes its manifest when choosing the observed 360p file", () => {
  const item = {...resolvedYoutubeItem({id,dash:'<MPD type="static"></MPD>'},id),id:"resolved"};
  const [card] = mediaCatalog([low,item],url).items;
  assert.equal(card.kind,"dash");
  assert.equal(card.hasMaster,true);
  assert.equal(card.url,url);
  const pick = downloadSource(card,{choice:"observed/file/18"});
  assert.equal(pick.item.url,low.url);
  assert.equal(pick.item.inlineDash,undefined);
  assert.equal(pick.item.kind,"file");
});

test("simultaneous native lookups share a request, and stale responses cannot switch videos", async () => {
  let calls = 0;
  const resolve = youtubeDownloadResolver({runtime:{async sendNativeMessage(host,request){
    calls++;
    assert.equal(host,"org.reelcatch.youtube");
    assert.deepEqual(request,{videoId:id});
    return {id,master};
  }}});
  const a = resolve(id);
  assert.equal(a,resolve(id));
  assert.equal((await a).url,master);
  await resolve(id);
  assert.equal(calls,2);
  assert.throws(()=>resolvedYoutubeItem({id:"abcdefghijk",master},id),/different/);
  assert.throws(()=>resolvedYoutubeItem({id,master:"https://example.com/wrong.m3u8"},id),/no downloadable/);
  await assert.rejects(resolve("invalid"),/Invalid/);
});

test("an HLS-only quality can supplement direct files and Automatic respects the quality ceiling", () => {
  const raw = resolvedYoutubeItem({id,dash:'<MPD type="static"></MPD>',primaryHeights:[360,1080],
    extra:[{url:master,width:3840,height:2160}]},id);
  const [card] = mediaCatalog([{...raw,id:"resolved"}],url).items;
  assert.equal(availableQualities(card)[0].id,"youtube-hls/2160");
  for (const choice of ["youtube-hls/2160","auto"]) {
    const picked = downloadSource(card,{choice});
    assert.equal(picked.item.url,master);
    assert.equal(picked.item.inlineDash,undefined);
    assert.deepEqual(picked.item.youtubeExact,{width:3840,height:2160});
  }
  assert.equal(downloadSource(card,{choice:"auto",qualityHeight:1080}).item.kind,"dash");
  assert.throws(()=>downloadSource(card,{choice:"youtube-hls/720"}),/unavailable/);
});
