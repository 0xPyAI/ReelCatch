import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {DOMParser} from "@xmldom/xmldom";
import {instagramPostCode, publishedInstagramMedia} from "../extension/instagram.js";
import {availableQualities, downloadSource, mediaCatalog, previewSources} from "../extension/catalog.js";
import {classifyMedia} from "../extension/discovery.js";
import {inspectDash} from "../extension/dash.js";
import {itemRequest} from "../extension/media-request.js";
import {checkLink} from "../extension/link-check.js";

const code = "AbCde123", page = "https://www.instagram.com/p/" + code + "/";
const host = "https://scontent.cdninstagram.com/";
const full = host + "original.mp4?sig=original", picture = host + "photo.jpg";
const video = host + "video.mp4?sig=video", audio = host + "audio.mp4?sig=audio";
const mpd = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S"><Period>' +
  '<AdaptationSet contentType="video"><Representation id="high" width="1080" height="1920" mimeType="video/mp4" bandwidth="1200000"><BaseURL>' + video + '</BaseURL><SegmentBase/></Representation></AdaptationSet>' +
  '<AdaptationSet contentType="audio"><Representation id="sound" mimeType="audio/mp4" bandwidth="52000"><BaseURL>' + audio + '</BaseURL><SegmentBase/></Representation></AdaptationSet></Period></MPD>';
const clip = {media_type:2, video_versions:[{url:full,type:101},{url:full,type:102}], video_dash_manifest:mpd,
  image_versions2:{candidates:[{url:picture,width:640,height:1138}]}};

function postData(t, nodes) {
  globalThis.DOMParser = DOMParser;
  globalThis.document = {querySelectorAll:() => nodes.map(node => ({textContent:JSON.stringify(node)}))};
  t.after(() => { delete globalThis.document; delete globalThis.DOMParser; });
}

test("Instagram post, profile reel and embed routes resolve the same current post", () => {
  for (const url of [page+"?hl=en", "https://instagram.com/person/reel/"+code+"/", page+"embed/captioned/", "https://m.instagram.com/reels/"+code]) {
    assert.equal(instagramPostCode(url), code);
  }
  for (const url of ["https://instagram.com.example/p/"+code+"/", "https://instagram.com/reels/audio/123456/",
    "https://name@www.instagram.com/p/"+code+"/", "https://www.instagram.com/explore/"]) assert.equal(instagramPostCode(url), "");
});

test("an Instagram post's repeated progressive file and separate DASH tracks form one playable card", async t => {
  postData(t, [{data:[{...clip,code:"Other123"}, {...clip, code, caption:{text:"A public reel\nMore text"}}]}]);
  const [item] = await publishedInstagramMedia(code);
  assert.equal(item.url, page);
  assert.equal(item.poster, picture);
  assert.equal(item.title, "A public reel");
  assert.deepEqual(item.renditions.map(r => r.url), [full]);
  const card = {...item, id:item.instagramId, frame:"doc"};
  const catalog = mediaCatalog([card, ...[video,audio,full].map((url,i) => ({id:"file"+i,url,kind:"file",frame:"doc"}))],page,"doc");
  assert.equal(catalog.items.length, 1);
  assert.equal(catalog.byId.get("file0").id, card.id);
  assert.deepEqual(previewSources(card).map(i => i.url), [full,page]);
  const requested = [];
  const request = itemRequest(card, "", async (url, init) => {
    requested.push(url);
    assert.equal(init.credentials, "omit");
    return new Response(Uint8Array.of(1), {headers:{"Content-Type":"video/mp4"}});
  });
  const dash = await inspectDash(page, undefined, request);
  const choices = availableQualities(card, dash);
  assert.equal(choices.filter(q => q.height === 1920).length, 1);
  assert.equal(choices.filter(q => q.audio).length, 1);
  assert.deepEqual(requested, []);
  const selected = downloadSource(card, {choice:choices.find(q => q.id.startsWith("observed/")).id});
  assert.equal(selected.item.url, full);
  assert.equal(selected.item.kind, "file");
  assert.equal(selected.item.inlineDash, undefined);
  assert.equal((await checkLink(card, {choice:dash.find(q => !q.audio).id}, AbortSignal.timeout(1000), request)).ok, true);
  assert.deepEqual(requested, [video,audio]);
});

test("carousel videos keep their slide position, exclude recommendations, fragments and protected entries", async t => {
  const onlyFile = {video_url:full, is_video:true};
  const hostile = {video_versions:[{url:"https://fbcdn.net.bad.example/clip.mp4"},{url:full+"&bytestart=0&byteend=50"}]};
  postData(t, [{unrelated:{...clip,code:"OtherPost"}, match:{shortcode:code, edge_sidecar_to_children:{edges:[
    {node:{is_video:false,display_url:picture}}, {node:clip}, {node:onlyFile}, {node:hostile},
    {node:{...clip,video_dash_manifest:mpd.replace("<Period>", "<Period><ContentProtection/>")}}
  ]}}}]);
  const items = await publishedInstagramMedia(code);
  assert.deepEqual(items.map(i=>i.instagramId), ["instagram/"+code+"/2","instagram/"+code+"/3"]);
  assert.equal(items[0].url, page+"?img_index=2");
  assert.equal(items[1].kind, "file");
  assert.equal(items[1].url, full);
});

test("separate records for one slide retain its complete MP4, adaptive qualities and thumbnail in either order", async t => {
  const records = [
    {code, video_versions:[{url:full}], caption:{text:"One clip"}, image_versions2:clip.image_versions2},
    {code, video_dash_manifest:mpd}
  ];
  postData(t, records);
  for (let order = 0; order < 2; order++) {
    const items = await publishedInstagramMedia(code);
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item.title, "One clip");
    assert.equal(item.poster, picture);
    assert.equal(item.inlineDash, mpd);
    assert.deepEqual(item.renditions.map(r => r.url), [full]);
    assert.deepEqual(new Set(item.manifestChildren), new Set([full,video,audio]));
    records.reverse();
  }
  records.push({code, has_drm:true, video_url:video});
  assert.deepEqual(await publishedInstagramMedia(code), []);
});

test("a rescan of a post opened in-app shares one anonymous public permalink request", async t => {
  postData(t, []);
  const data = JSON.stringify({data:{code, ...clip}}), html = '<script type="application/json">' + data + '</script>';
  globalThis.location = new URL(page);
  document.createElement = tag => {
    assert.equal(tag, "template");
    return {set innerHTML(value) {assert.equal(value,html);}, content:{querySelectorAll:()=>[{textContent:data}]}};
  };
  t.after(() => { delete globalThis.location; delete globalThis[Symbol.for("reelcatch.instagramPermalink")]; });
  const send = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, page);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    return new Response(html, {headers:{"content-type":"text/html; charset=utf-8"}});
  });
  assert.deepEqual(await publishedInstagramMedia(code), []);
  assert.equal(send.mock.callCount(), 0);
  const [first, second] = await Promise.all([publishedInstagramMedia(code,true), publishedInstagramMedia(code,true)]);
  assert.equal(first[0].instagramId, "instagram/"+code+"/1");
  assert.deepEqual(first,second);
  assert.equal(send.mock.callCount(), 1);
});

test("a feed returns every linked post and its video slides without probing recommendations or photos", async t => {
  const second = "MoreClip9", photo = "PhotoOnly1";
  postData(t, [{feed:[{code, ...clip}, {code:second,carousel_media:[{media_type:1}, clip, clip]},
    {code:photo,media_type:1}, {code:"Unlinked1",...clip}]}]);
  const send = t.mock.method(globalThis, "fetch", () => {throw new Error("Unexpected network request");});
  const items = await publishedInstagramMedia([code,second,photo],[code,second,photo]);
  assert.deepEqual(items.map(i => i.instagramId).sort(), ["instagram/"+code+"/1","instagram/"+second+"/2","instagram/"+second+"/3"].sort());
  assert.equal(send.mock.callCount(), 0);
});

test("rescan recovers media from buffered resource entries and ignores failed, partial and previous-route requests", async () => {
  const source = await readFile(new URL("../extension/scan.js",import.meta.url),"utf8");
  const base = "https://player.example", callbacks = {}, messages = [];
  let entries = [
    {name:base+"/early.m3u8",responseStatus:200}, {name:base+"/opaque",contentType:"video/mp4"},
    {name:base+"/bad.mp4",responseStatus:404}, {name:base+"/empty.mp4",responseStatus:204}, {name:base+"/error.mp4",contentType:"text/html"},
    {name:base+"/legacy.m3u8",contentType:"text/plain"}, {name:base+"/embedded.mpd",contentType:"application/xml",initiatorType:"iframe"},
    {name:base+"/part.mp4?bytestart=0&byteend=15"}, {name:base+"/chunk-1.mp4"}
  ].map(x=>({initiatorType:"fetch",startTime:10,...x}));
  const context = {
    URL, Symbol, Node:{ELEMENT_NODE:1}, location:new URL(base+"/one"),
    document:{isConnected:true,querySelectorAll:()=>[],addEventListener() {},baseURI:base+"/one"},
    performance:{now:()=>50, getEntriesByType:()=>entries}, setTimeout:()=>1, clearTimeout() {},
    MutationObserver:class { observe() {} }, window:{addEventListener(name, fn){callbacks[name]=fn;}},
    chrome:{runtime:{sendMessage:async m=>messages.push(m),onMessage:{addListener(fn) {callbacks.message=fn;}}}}
  };
  runInNewContext(source, context);
  const scan = () => new Promise(resolve=>callbacks.message({type:"RESCAN"}, {}, resolve));
  const urls = () => messages.flatMap(m=>m.items || []).filter(i=>classifyMedia(i.url,i.mime)).map(i=>i.url);
  await scan();
  assert.deepEqual(urls(), [base+"/early.m3u8",base+"/opaque",base+"/legacy.m3u8",base+"/embedded.mpd"]);
  context.location.href = base+"/two"; callbacks.popstate();
  entries = [...entries, {name:base+"/new.webm",startTime:55,initiatorType:"video"}];
  messages.length=0; await scan();
  assert.deepEqual(urls(), [base+"/new.webm"]);
});
