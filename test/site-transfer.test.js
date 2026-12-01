import assert from "node:assert/strict";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {publicMediaSite, publishedSiteData, siteMediaItems, tiktokMediaHost} from "../extension/site-media.js";
import {classifyMedia} from "../extension/discovery.js";
import {mediaCatalog} from "../extension/catalog.js";
import {inPlayerDocument} from "../extension/player-request.js";
import {itemRequest} from "../extension/media-request.js";
import {checkLink} from "../extension/link-check.js";
import {reconcileSiteItem} from "../extension/site-downloads.js";

const page = "https://www.tiktok.com/@scout2015/video/6718335390845095173";
const cdn = "https://v16-webapp-prime.us.tiktok.com/video/tos/useast5/";

function read(address, data) {
  const nodes = [{type:"application/json", textContent:JSON.stringify(data)}];
  const document = {title:"TikTok - Make Your Day", querySelector:() => null, querySelectorAll:s => s === "script:not([src])" ? nodes : []};
  const rows = runInNewContext("(" + publishedSiteData.toString() + ")(provider)",
    {location:new URL(address), document, window:{}, URL, provider:publicMediaSite(address)});
  return siteMediaItems(JSON.parse(JSON.stringify(rows)), address);
}

test("a TikTok video page lists its own clip with every published quality and joins the player's requests", () => {
  const item = {id:"6718335390845095173", desc:"Guess my name", isAd:true, author:{uniqueId:"scout2015"}, video:{duration:10, width:576, height:1024,
    cover:"https://p16-sign.tiktokcdn-us.com/cover.jpeg", playAddr:cdn + "play/?a=1", downloadAddr:cdn + "save/?a=1",
    bitrateInfo:[{GearName:"normal_540_0", CodecType:"h264", Bitrate:2240963, PlayAddr:{Width:576, Height:1024, UrlList:[cdn + "540/?a=1", cdn + "540b/?a=1"]}},
      {GearName:"adapt_lower_720_1", CodecType:"h265_hvc1", Bitrate:1175403, PlayAddr:{Width:720, Height:1280, UrlList:[cdn + "720/?a=1"]}}]}};
  const data = {__DEFAULT_SCOPE__:{"webapp.video-detail":{itemInfo:{itemStruct:item}}}};
  const cards = read(page, data);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card.siteMediaId, "tiktok/6718335390845095173");
  assert.equal(card.sitePage, page);
  assert.equal(card.title, "Guess my name");
  assert.equal(card.poster, "https://p16-sign.tiktokcdn-us.com/cover.jpeg");
  assert.equal(card.duration, 10);
  assert.deepEqual(card.alternatives.map(s => [s.height, s.url]), [[1280, cdn + "720/?a=1"], [1024, cdn + "540/?a=1"]]);
  assert.equal(card.url, cdn + "720/?a=1");
  for (const url of [cdn + "540b/?a=1", cdn + "play/?a=1", cdn + "save/?a=1"]) assert.ok(card.sourceAliases.includes(url), url);
  // The page that published the card stays attached when the card is stored again.
  const transfer = {key:"tiktok", tabId:5, frameId:0, documentId:"doc", origin:"https://www.tiktok.com"};
  const merged = reconcileSiteItem([{...card, id:"stored", frame:"doc"}], {...card, siteTransfer:transfer}, "doc", "doc");
  assert.deepEqual(merged.data.siteTransfer, transfer);
  // The player's own request for one of these addresses joins the card instead of making a second one.
  const observed = {id:"seen", url:cdn + "540b/?a=1", kind:"file", ext:"mp4", mediaType:"video", frame:"doc", bytes:2953029};
  // A preloaded other video does not get a card on this video page.
  const preloaded = {id:"next", url:cdn + "other/?a=1", kind:"file", ext:"mp4", mediaType:"video", frame:"doc", bytes:10797437};
  assert.deepEqual(mediaCatalog([{...card, id:"card", frame:"doc"}, observed, preloaded], page, "doc").items.map(c => c.siteMediaId), ["tiktok/6718335390845095173"]);
  assert.equal(mediaCatalog([observed, preloaded], page, "doc").items.length, 2);
  // After an in-app move to another video, the first video's page data is not offered for it.
  assert.deepEqual(read("https://www.tiktok.com/@other/video/7000000000000000001", data), []);
  // TikTok's interface clip is not a posted video, and only TikTok's own hosts count as its media servers.
  assert.equal(classifyMedia("https://lf16-tiktok-web.tiktokcdn-us.com/obj/tiktok-web-tx/tiktok/webapp/main/webapp-desktop/playback1.mp4", "video/mp4"), null);
  assert.equal(tiktokMediaHost(cdn + "720/?a=1"), true);
  assert.equal(tiktokMediaHost("https://tiktok.com.example/v.mp4"), false);
});

test("TikTok files download through the TikTok tab, which reads only TikTok media hosts", async t => {
  const calls = [];
  const sandbox = {URL, AbortController, location:{href:page}, document:{querySelectorAll:() => []}, addEventListener() {},
    fetch:async (url, init) => { calls.push([url, init.credentials]); return {status:206, headers:new Map([["content-type", "video/mp4"]]), url}; }};
  const open = (key, url) => runInNewContext("(" + inPlayerDocument.toString() + ")(key, 'one', 'open', request)",
    Object.assign(sandbox, {key, request:{url, method:"GET", headers:[["range", "bytes=0-9"]], cache:"default"}}));
  const opened = await open("tiktok", cdn + "720/?a=1");
  assert.equal(opened.status, 206);
  assert.deepEqual(calls, [[cdn + "720/?a=1", "include"]]);
  assert.match((await open("tiktok", "https://example.com/private")).error, /Reopen the TikTok page/);
  sandbox.location.href = "https://www.example.com/watch";
  assert.match((await open("tiktok", cdn + "720/?a=1")).error, /Reopen the TikTok page/);
  assert.equal(calls.length, 1);

  const routed = [];
  globalThis.chrome = {scripting:{executeScript:async ({target, args}) => {
    routed.push([target, args[0], args[2], args[3]?.url]);
    return [{result:{status:206, headers:[["content-type", "video/mp4"]], url:args[3]?.url, hasBody:false}}];
  }}};
  t.after(() => { delete globalThis.chrome; });
  const item = {url:cdn + "720/?a=1", kind:"file", siteTransfer:{key:"tiktok", tabId:5, frameId:0, documentId:"doc", origin:"https://www.tiktok.com"}};
  const ordinary = [];
  const request = itemRequest(item, "", async url => { ordinary.push(url); return new Response("x"); });
  assert.equal((await request(item.url, {headers:{Range:"bytes=0-9"}})).status, 206);
  assert.equal((await request(cdn + "540/?a=1")).status, 206);
  assert.deepEqual(routed.map(r => [r[0], r[1], r[2], r[3]]), [
    [{tabId:5, documentIds:["doc"]}, "tiktok", "open", item.url], [{tabId:5, documentIds:["doc"]}, "tiktok", "open", cdn + "540/?a=1"]]);
  await request("https://captions.example/clip.vtt");
  assert.deepEqual(ordinary, ["https://captions.example/clip.vtt"]);
});

test("a part of a file asked for with bytes=START-END in its address is a stream piece, not a video", async () => {
  const {fromResponse, isMediaFragment} = await import("../extension/discovery.js");
  const piece = "https://vd351.okcdn.ru/?expires=1&type=4&sig=abc&ct=21&id=530771872416&bytes=1078147-2147527";
  const headers = [{name:"Content-Type", value:"video/webm"}, {name:"Content-Range", value:"bytes 1078147-2147527/20487710"}];
  assert.equal(fromResponse({statusCode:206, method:"GET", url:piece, type:"xmlhttprequest", responseHeaders:headers}), null);
  assert.equal(isMediaFragment(piece, "video/webm"), true);
  // A size or a page number in the address is not a byte range.
  const whole = "https://cdn.example/clip.mp4?bytes=20487710";
  assert.equal(fromResponse({statusCode:200, method:"GET", url:whole, type:"media",
    responseHeaders:[{name:"Content-Type", value:"video/mp4"}, {name:"Content-Length", value:"20487710"}]}).url, whole);
});

test("the link check samples a signed playlist's segment with the playlist's query", async () => {
  const signature = "?Policy=p&Signature=s&Key-Pair-Id=k", asked = [];
  const server = async url => {
    asked.push(url);
    const {pathname, search} = new URL(url);
    if (pathname.endsWith(".m3u8")) {
      return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\nclip-0.ts\n#EXT-X-ENDLIST\n",
        {headers:{"Content-Type":"application/vnd.apple.mpegurl"}});
    }
    return search === signature ? new Response(new Uint8Array(188).fill(0x47), {status:206, headers:{"Content-Range":"bytes 0-187/9400", "Content-Type":"video/mp2t"}})
      : new Response(null, {status:403});
  };
  const result = await checkLink({kind:"hls", url:"https://cdn.example/raw/clip.m3u8" + signature}, {choice:"auto"}, AbortSignal.timeout(5000), server);
  assert.equal(result.ok, true, result.message);
  assert.ok(asked.includes("https://cdn.example/raw/clip-0.ts" + signature));
});
