import assert from "node:assert/strict";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {pornhubVideoKey, publishedPornhubPlayer, pornhubItem} from "../extension/pornhub.js";
import {availableQualities, downloadSource, mediaCatalog, previewSources} from "../extension/catalog.js";
import {renewedRecipe} from "../extension/renewal.js";

const key = "ph123abc", watch = "https://www.pornhub.org/view_video.php?viewkey=" + key;
const list = {format:"mp4", quality:[], remote:true, videoUrl:"/video/get_media?token=example"};
const hls = height => ({format:"hls", quality:String(height), videoUrl:"https://media.example/" + height + "/master.m3u8"});
const mp4 = (height, token = "old") => ({format:"mp4", quality:String(height), videoUrl:"https://media.example/" + token + "/" + height + ".mp4"});

function read(config, {url = watch, current = key, scripts = [], others = {}, locked, mediaKeys, request} = {}) {
  const context = {location:new URL(url), URL, AbortSignal, TextDecoder, window:{...others}, fetch:request || (() => {throw Error("unexpected request");}),
    document:{title:"Test video", querySelector:selector => selector === "#lockedPlayer" && locked,
      querySelectorAll:selector => selector === "video" ? [{mediaKeys}] : scripts.map(textContent => ({textContent})),
      getElementById:() => null}};
  if (config) context.window.flashvars_42 = config;
  return runInNewContext("(" + publishedPornhubPlayer + ")(" + JSON.stringify(current) + ")", context);
}
function catalogWith(item, raw = []) {
  const declaredSources = item.alternatives.map(({id, url, kind, ext, height, width}) => ({id, url, kind, ext, height, width}));
  return mediaCatalog([...raw, {...item, id:"player-card", frame:"document", declaredSources}], watch, "document");
}

test("watch and embed routes validate the current Pornhub video and host", () => {
  for (const url of [watch, "https://de.pornhub.com/video/show?viewkey="+key, "https://pornhub.net/embed/"+key+"/"]) assert.equal(pornhubVideoKey(url),key);
  for (const url of [watch.replace(".org", ".org.example"), watch.replace("www.","name@www."), watch.replace(".org", ".org:8443"),
    watch.replace("https:", "http:"), watch.replace(key, ""), "https://pornhub.org/search"]) assert.equal(pornhubVideoKey(url),"");
});

test("page-declared MP4 directory and single-quality HLS masters give one card with every selectable resolution", async () => {
  const heights = [1080,240,480,720], calls = [];
  const config = {link_url:watch, image_url:"https://media.example/cover.jpg", video_duration:"12", mediaDefinitions:[...heights.map(hls), list, list]};
  const data = await read(config, {request:async (url, options) => {
    calls.push(url); assert.equal(options.credentials,"same-origin"); assert.equal(options.redirect,"error");
    return Response.json(heights.map(h => mp4(h)));
  }});
  const item = pornhubItem(watch, data);
  assert.deepEqual(calls,[new URL(list.videoUrl,watch).href]);
  assert.equal(item.poster,config.image_url);
  assert.equal(item.duration,12);
  assert.equal(item.url,mp4(1080).videoUrl);
  assert.equal(item.hasMaster,false);
  const raw = item.alternatives.map((s,i) => ({...s, id:"network"+i, frame:"document"}));
  const {items:[card], items, byId} = catalogWith(item, raw);
  assert.equal(items.length,1);
  assert.equal(byId.get("network0"),card);
  const choices = availableQualities(card);
  assert.equal(choices.length,8);
  for (const h of heights) for (const source of [mp4(h),hls(h)]) {
    const choice = choices.find(q => q.height === h && q.label.endsWith(source.format.toUpperCase()));
    assert.ok(choice,source.format + " " + h);
    assert.equal(downloadSource(card,{choice:choice.id}).item.url,source.videoUrl);
  }
  assert.equal(downloadSource(card,{choice:"auto",qualityHeight:500}).item.height,480);
  assert.ok(previewSources(card).every(s => !s.url.includes("/get_media")));
});

test("separate fixed HLS manifests and an adaptive master keep their proper quality semantics", async () => {
  const single = pornhubItem(watch, await read({mediaDefinitions:[hls(720),hls(1080)]}));
  const card = catalogWith(single).items[0];
  assert.equal(card.hasMaster,false);
  assert.equal(downloadSource(card,{choice:"observed/m3u8-1080"}).item.url,hls(1080).videoUrl);
  assert.equal(downloadSource(card,{choice:"auto",qualityHeight:720}).item.url,hls(720).videoUrl);
  const master = {...hls(0), videoUrl:"https://media.example/auto.m3u8",quality:[720,1080]};
  const adaptive = pornhubItem(watch, await read({mediaDefinitions:[hls(720),master]}));
  assert.equal(adaptive.url,master.videoUrl);
  assert.equal(catalogWith(adaptive).items[0].hasMaster,true);
  assert.equal(availableQualities(catalogWith(adaptive).items[0]).length,1);
});

test("a confirmed watch player excludes ad frames and embed links while a player embedded on another site leaves its neighbors visible", async () => {
  const src = pornhubItem(watch, await read({mediaDefinitions:[mp4(720)]}));
  const player = {...src,id:"player",frame:"main",declaredSources:src.alternatives};
  const ad = {id:"ad",url:"https://ads.example/spot.mp4",frame:"commercial",kind:"file",ext:"mp4"};
  const embed = {id:"embed-link",url:"https://www.pornhub.com/embed/" + key,frame:"main",kind:"file",ext:"mp4"};
  for (const raw of [[ad,embed,player],[player,ad,embed]]) {
    const catalog = mediaCatalog(raw,watch,"main");
    assert.deepEqual(catalog.items.map(i=>i.id),["player"]);
    assert.equal(catalog.byId.has(ad.id),false);
  }
  const fallback = mediaCatalog([ad,embed],watch,"main");
  assert.equal(fallback.items.length,2);
  const embedded = mediaCatalog([ad,{...player,frame:"embedded-video"}],"https://example.test/post","main");
  assert.equal(embedded.items.length,2);
});

test("a lexical player literal is parsed without running page JavaScript and only the current video contributes", async () => {
  const current = {viewkey:key, video_title:'Literal } " title', mediaDefinitions:[mp4(720)]};
  const other = {viewkey:"another", mediaDefinitions:[mp4(240)]};
  const scripts = ["untrusted(); let flashvars_8="+JSON.stringify(other)+"; const flashvars_1 = "+JSON.stringify(current)+"; after();"];
  const data = await read(null,{others:{flashvars_0:other},scripts});
  assert.equal(data.rows.length,1);
  assert.equal(data.rows[0].url,mp4(720).videoUrl);
  assert.equal(data.title,current.video_title);
  assert.equal(await read(other),null);
  assert.equal(await read(current,{current:"different"}),null);
  assert.equal(await read({mediaDefinitions:[mp4(720)]},{others:{flashvars_7:{mediaDefinitions:[mp4(240)]}}}),null);
});

test("protected players make no lookup and a failed source directory preserves playable direct variants", async () => {
  const requests = [];
  const config = {mediaDefinitions:[list,{...list,videoUrl:"https://outside.example/video/get_media"}, {...list, videoUrl:"/unrelated/api"},
    {...mp4(1080),drm:true},mp4(480)]};
  const request = async url => {requests.push(url);return new Response("unavailable",{status:503});};
  for (const extra of [{locked:true},{mediaKeys:{}},{}]) {
    const data = await read(extra.locked || extra.mediaKeys ? config : {...config,keySystems:{}},{...extra,request});
    assert.equal(data,null);
  }
  assert.equal(requests.length,0);
  const data = await read(config,{request});
  assert.deepEqual(requests,[new URL(list.videoUrl,watch).href]);
  assert.deepEqual(Array.from(data.rows,r=>r.url),[mp4(480).videoUrl]);
});

test("refreshing a player's signed MP4 URL preserves the originally selected quality", async () => {
  const get = async token => catalogWith(pornhubItem(watch,await read({mediaDefinitions:[mp4(720,token),mp4(480,token)]})));
  const old = (await get("one")).items[0], current = await get("two");
  const options = {choice:"observed/mp4-480"}, selected = downloadSource(old,options).item;
  const result = renewedRecipe({item:selected,options,cardId:"card-before-reload",routeId:"mp4-480"},current);
  assert.equal(result.item.url,mp4(480,"two").videoUrl);
});
