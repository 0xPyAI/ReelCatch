import assert from "node:assert/strict";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {DOMParser} from "@xmldom/xmldom";
import {mediaCatalog, availableQualities, downloadSource} from "../extension/catalog.js";
import {inspectDash, inspectDashTracks} from "../extension/dash.js";
import {itemRequest} from "../extension/media-request.js";
import {playlistItem} from "../extension/playlist.js";
import {publishedYoutubeDashItem, resolvedYoutubeItem, youtubeDownloadResolver} from "../extension/youtube-downloads.js";
import {publishedYoutubeMedia} from "../extension/youtube.js";

const id = "8peJK-8BSQA", url = "https://www.youtube.com/watch?v=" + id;
const master = "https://manifest.googlevideo.com/api/manifest/hls_variant/id/" + id + "/source/youtube/file/index.m3u8";
const low = {id:"low", youtubeId:id, url:"https://r1.googlevideo.com/videoplayback?id=" + id + "&itag=18&mime=video%2Fmp4",
  kind:"file", ext:"mp4", width:640, height:360};

const chunk = 8 * 1024 * 1024;
const address = (itag, mime) => "https://rr2.googlevideo.com/videoplayback?id=o-current&itag=" + itag +
  "&mime=" + encodeURIComponent(mime) + "&n=published%2Bvalue&sig=already%2Fsigned";
const large = {itag:313, mimeType:'video/webm; codecs="vp9"', width:3840, height:2160, fps:60, bitrate:18_000_000,
  contentLength:String(chunk + 17), url:address(313, "video/webm") + "&clen=" + (chunk + 17)};
const hd = {itag:137, mimeType:'video/mp4; codecs="avc1.640028"', width:1920, height:1080, fps:30, averageBitrate:3_000_000,
  approxDurationMs:"12000", url:address(137, "video/mp4")};
const english = {itag:140, mimeType:'audio/mp4; codecs="mp4a.40.2"', audioTrack:{id:"en-US.4", displayName:"English & original", audioIsDefault:true},
  contentLength:"100", url:address(140, "audio/mp4") + "&lang=en-US"};
const spanish = {...english, audioTrack:{id:"es.3",displayName:"Español"}, url:address(140, "audio/mp4") + "&lang=es"};

function adaptiveResponse(adaptiveFormats = [large,hd,english,spanish]) {
  return {videoDetails:{videoId:id,title:"Published clip",lengthSeconds:"12",thumbnail:{thumbnails:[{url:"https://i.ytimg.com/example.jpg"}]}},
    playabilityStatus:{status:"OK"}, streamingData:{formats:[{itag:18,url:low.url,mimeType:'video/mp4; codecs="avc1.42001E, mp4a.40.2"'}],adaptiveFormats}};
}

test("a playlist entry pairs its published video and audio even when the resolver is unavailable", async t => {
  const response = adaptiveResponse();
  response.streamingData.formats = [];
  const watchHtml = "var ytInitialPlayerResponse = " + JSON.stringify(response) + ";";
  const card = await playlistItem({url}, async value => {
    assert.equal(value, url);
    return new Response(watchHtml);
  }, undefined, async () => { throw new Error("Resolver unavailable"); });
  assert.equal(card.kind, "dash");
  assert.equal(card.youtubeId, id);
  const old = globalThis.DOMParser;
  globalThis.DOMParser = DOMParser;
  t.after(() => { if (old) globalThis.DOMParser = old; else delete globalThis.DOMParser; });
  const choices = await inspectDash(card.url, undefined, itemRequest(card));
  assert.deepEqual(choices.filter(q => !q.audio).map(q => q.height), [2160,1080]);
  assert.deepEqual(choices.filter(q => q.audio).map(q => q.language).sort(), ["en-US","es"]);
});

test("the current player's complete adaptive resources feed the browser quality and language selectors", async t => {
  const response = adaptiveResponse();
  const legacy = publishedYoutubeMedia(id,response);
  const current = publishedYoutubeMedia(id,response,true);
  assert.deepEqual(current.items, legacy);
  assert.deepEqual(legacy.map(item => item.url), [low.url,english.url,spanish.url]);
  const item = publishedYoutubeDashItem(current,id);
  assert.equal(item.youtubeId,id);
  assert.equal(item.youtubePageTracks,true);
  assert.equal(item.youtubeResolved,true);
  assert.equal(item.url,url);
  assert.equal(item.title,"Published clip");
  assert.equal(item.originalLanguage,"en-US");
  assert.equal(item.duration,12);
  const doc = new DOMParser().parseFromString(item.inlineDash,"application/xml");
  const reps = [...doc.getElementsByTagName("Representation")];
  assert.equal(reps.length,4);
  assert.equal(new Set(reps.map(rep => rep.getAttribute("id"))).size,4);
  const top = reps.find(rep => rep.getAttribute("id") === "313");
  assert.equal(top.getAttribute("codecs"),"vp9");
  assert.equal(top.getAttribute("frameRate"),"60");
  assert.equal(top.getElementsByTagName("BaseURL")[0].textContent,large.url);
  assert.deepEqual([...top.getElementsByTagName("SegmentURL")].map(el => el.getAttribute("mediaRange")),["0-"+(chunk-1),chunk+"-"+(chunk+16)]);
  assert.equal(reps.find(rep => rep.getAttribute("id") === "137").getElementsByTagName("SegmentList").length,0);
  assert.equal(doc.getElementsByTagName("Label")[0].textContent,"English & original");

  t.mock.method(globalThis,"fetch",async () => {throw Error("Discovery made a network request");});
  const oldParser = globalThis.DOMParser;
  globalThis.DOMParser = DOMParser;
  t.after(() => { if (oldParser) globalThis.DOMParser = oldParser; else delete globalThis.DOMParser; });
  const request = itemRequest(item);
  const choices = await inspectDash(url,undefined,request);
  assert.deepEqual(choices.filter(q => !q.audio).map(q => [q.width,q.height]),[[3840,2160],[1920,1080]]);
  assert.equal(choices.find(q => q.audio && q.default).language,"en-US");
  assert.deepEqual(await inspectDashTracks(url,undefined,request),[{language:"en-US",label:"English & original"},{language:"es",label:"Español"}]);
  const [card] = mediaCatalog([low,{id:"page-dash",...item}],url).items;
  assert.deepEqual(availableQualities(card,choices).filter(q => !q.audio).map(q => q.height),[2160,1080,360]);
  const selection = downloadSource(card,{choice:choices[0].id});
  assert.equal(selection.item.inlineDash,item.inlineDash);
  assert.equal(selection.options.choice,choices[0].id);
});

test("an eligible first-party master takes precedence and page tracks cannot cross watch videos", () => {
  for (const key of ["hlsManifestUrl","dashManifestUrl"]) {
    const response = adaptiveResponse();
    response.streamingData[key] = key === "hlsManifestUrl" ? master : "https://manifest.googlevideo.com/api/manifest/dash/id/"+id;
    assert.equal(publishedYoutubeDashItem(publishedYoutubeMedia(id,response,true),id),null);
  }
  for (const unusable of ["https://foreign.example/master.m3u8",master.replace(id,"abcdefghijk"),master.replace("hls_variant","hls_playlist")]) {
    const response = adaptiveResponse();
    response.streamingData.hlsManifestUrl = unusable;
    assert.ok(publishedYoutubeDashItem(publishedYoutubeMedia(id,response,true),id));
  }
  const supplied = adaptiveResponse();
  for (const response of [
    {...supplied,playabilityStatus:{status:"LOGIN_REQUIRED"}},
    {...supplied,videoDetails:{...supplied.videoDetails,videoId:"abcdefghijk"}},
    {...supplied,videoDetails:{...supplied.videoDetails,isLiveContent:true}},
    {...supplied,microformat:{playerMicroformatRenderer:{liveBroadcastDetails:{isLiveNow:true}}}},
    {...supplied,streamingData:{...supplied.streamingData,licenseInfos:[{}]}},
  ]) assert.equal(publishedYoutubeDashItem(publishedYoutubeMedia(id,response,true),id),null);
  const page = publishedYoutubeMedia(id,supplied,true);
  assert.equal(publishedYoutubeDashItem(page,"abcdefghijk"),null);
});

test("the injected reader uses the current player's response, excludes ads and protected playback, and bounds format lists", () => {
  const response = adaptiveResponse();
  const flags = new Set(), element = {mediaKeys:null};
  const player = {getPlayerResponse:() => response, classList:{contains:flag => flags.has(flag)}, querySelector:() => element};
  const read = runInNewContext("(" + publishedYoutubeMedia.toString() + ")",{
    document:{querySelector:() => player}, window:{ytInitialPlayerResponse:adaptiveResponse([])},
  });
  assert.ok(publishedYoutubeDashItem(read(id,null,true),id));
  flags.add("ad-showing");
  assert.equal(read(id,null,true).items.length,0);
  flags.clear();
  element.mediaKeys = {};
  assert.equal(read(id,null,true).items.length,0);
  element.mediaKeys = null;
  response.streamingData.adaptiveFormats = [...Array(192).fill(hd),english];
  assert.equal(publishedYoutubeDashItem(read(id,null,true),id),null);
  assert.ok(read(id).some(item => item.url === english.url));
});

test("partial, ciphered, protected, mismatched and foreign resources never become full watch tracks", () => {
  const invalid = [
    {cipher:"hidden"},{signatureCipher:"hidden"},{drmFamilies:["Widevine"]},{licenseInfos:[{}]},{contentProtection:{}},
    {url:large.url.replace("https://","http://")},{url:large.url.replace("googlevideo.com","googlevideo.com.example")},
    {url:large.url.replace("rr2.","user:password@rr2.")},{url:large.url.replace("videoplayback","api/manifest/dash")},
    {url:large.url.replace("o-current","abcdefghijk")},{itag:123},{width:0},{height:NaN},
    {contentLength:"22"},{mimeType:'video/mp4; codecs="avc1.4d001e"'},{mimeType:'video/webm; codecs="vp9, opus"'},
    ...["&range=0-1","&sq=2","&bytestart=0&byteend=100","&source=yt_live_broadcast","&ump=1","&sabr=yes",
      "&s=unresolved","#fragment"].map(s => ({url:large.url + s})),
  ];
  for (const change of invalid) {
    const response = adaptiveResponse([{...large,...change},english]);
    assert.equal(publishedYoutubeDashItem(publishedYoutubeMedia(id,response,true),id),null,JSON.stringify(change));
  }
  for (const tracks of [[large],[spanish],[]]) {
    assert.equal(publishedYoutubeDashItem(publishedYoutubeMedia(id,adaptiveResponse(tracks),true),id),null);
  }
  const response = adaptiveResponse([hd,hd,english]);
  response.videoDetails.lengthSeconds = "";
  const item = publishedYoutubeDashItem(publishedYoutubeMedia(id,response,true),id);
  assert.equal(item.duration,12);
  assert.equal((item.inlineDash.match(/<Representation /g) || []).length,2);
});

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
