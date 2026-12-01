import assert from "node:assert/strict";
import {test} from "node:test";
import {publicResolverPage, knownVideoPage, samePublishedPage, resolvedSiteItem, reconcileSiteItem} from "../extension/site-downloads.js";
import {itemRequest} from "../extension/media-request.js";

const page = "https://ok.ru/video/123456";
const file = "https://cdn.okcdn.ru/clip/720.mp4";
const native = resolvedSiteItem({pageUrl:page, id:"123456", extractor:"Odnoklassniki", title:"Film",
  alternatives:[{id:"mux", url:file, width:1280, height:720, mime:"video/mp4"}]}, page);
const browser = {siteMediaId:"ok/123456", sitePage:page, url:page, kind:"dash", ext:"mpd", mediaType:"stream",
  inlineDash:"<MPD />", sourceAliases:["https://cdn.okcdn.ru/clip/video.m4s"],
  alternatives:[{id:"paired",url:page,mime:"application/dash+xml"},{id:"720",url:file,mime:"video/mp4",height:720}]};

test("ordinary scanning uses individual public watch links and a resolver reply must belong to the requested page", () => {
  assert.equal(native.siteMediaId,"ok/123456");
  assert.equal(native.kind,"file");
  assert.equal(native.height,720);
  for (const url of ["https://localhost/movie","https://[::1]/clip","https://127.0.0.1/movie",
    "https://name:pass@ok.ru/video/123", "file:///clip"]) assert.equal(publicResolverPage(url),"");
  assert.equal(publicResolverPage(page+"#poster"),page);
  assert.equal(knownVideoPage(page),true);
  assert.equal(knownVideoPage("https://www.facebook.com/"),false);
  assert.equal(knownVideoPage("https://www.facebook.com/watch/?v=45"),true);
  assert.throws(() => resolvedSiteItem({pageUrl:page+"/other",id:"1",extractor:"Test"},page), /different video/);
  assert.throws(() => resolvedSiteItem({error:"Invalid YouTube video ID."},page), /update your media resolver/);
});

test("browser and desktop formats converge independently of arrival order and a refresh removes retired alternatives", () => {
  const dash = "https://cdn.okcdn.ru/clip/film.mpd";
  const extra = {...native, alternatives:[...native.alternatives,{id:"dash",url:dash,mime:"application/dash+xml"}]};
  for (const [first,last] of [[browser,extra],[extra,browser]]) {
    const initial = {...reconcileSiteItem([],first,"doc","doc").data, frame:"doc",id:"stable"};
    const {data,current} = reconcileSiteItem([initial],last,"doc","doc");
    assert.equal(current.id,"stable");
    assert.equal(data.siteMediaId,"ok/123456");
    assert.equal(data.inlineDash,"<MPD />");
    assert.deepEqual(new Set(data.alternatives.map(s=>s.url)),new Set([page,file,dash]));
    assert.equal(data.alternatives.find(s=>s.url===file).width,1280);
    const stored = {...data,id:"stable",frame:"doc"};
    const refreshed = reconcileSiteItem([stored],native,"doc","doc").data;
    assert.equal(refreshed.inlineDash,"<MPD />");
    assert.deepEqual(new Set(refreshed.alternatives.map(s=>s.url)),new Set([page,file]));
  }
});

test("separate clips in one feed can share a permalink and equal URLs in other frames stay independent", () => {
  const first = {...browser, frame:"doc", id:"first"};
  const next = {...browser, siteMediaId:"ok/654321", sourceAliases:["https://cdn.okcdn.ru/clip/b.mp4"]};
  assert.equal(reconcileSiteItem([first],next,"doc","doc").current,undefined);
  assert.equal(reconcileSiteItem([first],native,"subframe","doc").current,undefined);
});

test("a gallery permalink still identifies the current gallery with tracking, and a different clip or part stays separate", () => {
  const watch = "https://www.facebook.com/watch/?v=123";
  assert.equal(samePublishedPage(watch,watch + "&utm_source=feed"),true);
  assert.equal(samePublishedPage(watch,"https://www.facebook.com/watch?v=456"),false);
  assert.equal(samePublishedPage(page,page + "/?utm_campaign=test"),true);
  assert.equal(samePublishedPage(page,page + "?p=2"),false);
  assert.equal(samePublishedPage(page,page.replace("ok.ru","other.example")),false);
});

test("independently published inline manifests on the same permalink remain selectable and read locally", async () => {
  const lookup = resolvedSiteItem({pageUrl:page,id:"123456",extractor:"OK",dash:"<MPD id=\"desktop\"/>",
    trackUrls:[file],alternatives:[]},page);
  const first = {...reconcileSiteItem([],browser,"doc","doc").data, id:"first",frame:"doc"};
  const merged = reconcileSiteItem([first],lookup,"doc","doc").data;
  const peer = merged.alternatives.find(s => s.inlineDash?.includes("desktop"));
  assert.ok(peer);
  assert.notEqual(peer.url,merged.url);
  const noRequest = () => { throw Error("An inline manifest attempted a network request"); };
  assert.equal(await (await itemRequest(merged,"",noRequest)(merged.url)).text(),browser.inlineDash);
  assert.equal(await (await itemRequest({...merged,...peer},"",noRequest)(peer.url)).text(),lookup.inlineDash);
});

test("native Brightcove metadata reconciles with the same browser player after its CDN token changes", () => {
  const target = "https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001";
  const path = "https://manifest.prod.boltdns.net/manifest/v1/hls/v4/clear/1507807800001/cf33db0f-b51e-4918-b998-83c6fe7fa607/6s/master.m3u8";
  const old = path + "?fastly_token=player", fresh = path + "?fastly_token=resolver";
  const current = {id:"browser", frame:"doc",url:old, kind:"hls", title:"Film", declaredSources:[{id:"root",url:old,kind:"hls"}]};
  const desktop = resolvedSiteItem({pageUrl:target,id:"6071787405001",extractor:"BrightcoveNew",
    alternatives:[{id:"m",url:fresh,mime:"application/vnd.apple.mpegurl"}]},target);
  const merged = reconcileSiteItem([current],desktop,"frame-0","doc");
  assert.equal(merged.current.id,"browser");
  assert.equal(merged.data.alternatives.length,1);
  assert.equal(merged.data.url,fresh);
  assert.ok(merged.data.sourceAliases.includes(old));
  const other = {...current, url:old+"&edition=two", declaredSources:[]};
  assert.equal(reconcileSiteItem([other],desktop,"doc","doc").current, undefined);
});

test("embedded HLS playlists use their own source URL as the base and never fetch local child anchors", async () => {
  const root = "https://www.iq.com/play/film?id=a%20b";
  const local = new URL(root); local.searchParams.set("reelcatch_hls_variant","0-iqiyi/7");
  const hits = [];
  const get = itemRequest({kind:"hls",url:root,inlineHls:"#EXTM3U",inlineHlsChildren:[{url:local.href,body:"#EXTM3U\n#EXT-X-ENDLIST"}]},
    "", async (url, init) => { hits.push([url, init.credentials]); return new Response("media"); });
  assert.equal((await get(root)).url,root);
  const child = await get(local.href);
  assert.equal(child.url,local.href);
  assert.match(await child.text(), /ENDLIST/);
  await assert.rejects(async()=>get(local.href.replace("0-iqiyi","4-iqiyi")), /no longer available/);
  await get(file);
  assert.deepEqual(hits, [[file,"omit"]]);
});
