import assert from "node:assert/strict";
import test from "node:test";
import {DOMParser,XMLSerializer} from "@xmldom/xmldom";
import {availableQualities,downloadSource,groupedAutoChoice,mediaCatalog} from "../extension/catalog.js";
import {dashPreviewManifest,dashSamples,inspectDash,resolveDashQuality,saveDash} from "../extension/dash.js";
import {hlsPreviewSource,hlsSamples,inspectHls,saveHls} from "../extension/hls.js";
import {checkLink} from "../extension/link-check.js";
import {itemRequest} from "../extension/media-request.js";
import {normalizeOptions} from "../extension/preferences.js";
import {createQualityPicker} from "../extension/quality.js";
import {renewedRecipe} from "../extension/renewal.js";

const base = "https://fixture.example/", page = base+"watch";
const doc = (...sets) => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT5S"><Period>'+sets.join("")+'</Period></MPD>';
const set = (mime,reps,language="") => '<AdaptationSet mimeType="'+mime+'"'+(language?' lang="'+language+'"':"")+'>'+reps+'</AdaptationSet>';
const rep = (id,height,path,extra="") => '<Representation id="'+id+'" bandwidth="'+(height?2000000:96000)+'"'+
  (height?' height="'+height+'" width="'+Math.round(height*16/9)+'" codecs="avc1.640028"':' codecs="mp4a.40.2"')+'>'+
  '<BaseURL>'+path+'</BaseURL>'+extra+'</Representation>';
const dash = doc(set("video/mp4",rep("4K",2160,"4k.mp4")+rep("sd",180,"sd.mp4")),set("audio/mp4",rep("en",0,"en.m4a"),"en"),set("audio/mp4",rep("es",0,"es.m4a"),"es"));
const vod = path => "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n"+path+"\n#EXT-X-ENDLIST";
const variant = (fields,path) => "#EXT-X-STREAM-INF:"+fields+"\n"+path;
const master = (...lines) => "#EXTM3U\n" + lines.join("\n");
function installDom(t) {
  for (const [key,value] of Object.entries({DOMParser,XMLSerializer})) {
    const old = globalThis[key]; globalThis[key] = value;
    t.after(() => { if (old) globalThis[key] = old; else delete globalThis[key]; });
  }
}
function server(files, requests=[]) {
  return async (u,init={}) => {
    requests.push({url:u,credentials:init.credentials,range:new Headers(init.headers).get("range")});
    const source = files.get(u), res = new Response(source??"missing",{status:source==null?404:200});
    Object.defineProperty(res,"url",{value:u});
    return res;
  };
}

test("a card combines both manifests' explicit video and audio, survives an unavailable mirror, and routes the chosen alternate", async t => {
  installDom(t);
  const main = {id:"primary",url:base+"main.m3u8",kind:"hls",frame:"doc",duration:5};
  const mirror = {id:"dash-publisher",url:base+"archive.mpd?Signature=yesterday",kind:"dash",frame:"doc"};
  const broken = {id:"broken",url:base+"absent.m3u8",kind:"hls",frame:"doc"};
  const structure = (a,b) => mediaCatalog([{...main,declaredSources:[main,a,b]},a,b],page,"doc");
  const catalog = structure(mirror,broken), [card] = catalog.items;
  assert.equal(catalog.items.length,1);
  const requests = [], files = new Map([
    [main.url,master(variant('BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',"720.m3u8"))],
    [mirror.url,dash],[base+"720.m3u8",vod("720.ts")],[base+"4k.mp4","v"],[base+"es.m4a","a"],
  ]);
  const send = server(files,requests);
  t.mock.method(globalThis,"fetch",send);
  const membership = [];
  let state;
  const picker = createQualityPicker(s => {state=s;},(owner,urls) => membership.push([owner.id,urls]));
  const prefs = {format:"source",qualityHeight:0,audioLanguage:"es,en",sessionMedia:true};
  picker.update(card,prefs,page); picker.setVisible(true); await picker.reinspect();
  assert.equal(membership.length,1);
  assert.equal(membership[0][0],main.id);
  assert.ok([base+"720.m3u8",base+"4k.mp4",base+"en.m4a",base+"es.m4a"].every(url => membership[0][1].includes(url)));
  assert.equal(state.entries.find(q => q.routeId===broken.id).disabled,true);
  assert.deepEqual(state.entries.filter(q => q.height && !q.disabled).map(q=>q.height),[2160,720,180]);
  const high = state.entries.find(q=>q.height===2160), audio = state.entries.find(q=>q.routeId===mirror.id && q.language==="es");
  assert.match(high.label,/2160p.*DASH/);
  assert.equal(picker.downloadOptions().choice,high.id);
  picker.choose(high.id);
  const options = normalizeOptions({...picker.downloadOptions(),audioLanguage:"es,en"}), route = downloadSource(card,options);
  assert.equal(route.item.url,mirror.url); assert.equal(route.routeId,mirror.id); assert.equal(route.options.choice,high.innerChoice);
  assert.equal(picker.previewSelection().previewChoice,high.innerChoice);
  const preview = await dashPreviewManifest(route.item.url,route.options.choice,"es,en",undefined,itemRequest(route.item,base.slice(0,-1),send));
  assert.match(preview,/4k\.mp4/); assert.match(preview,/es\.m4a/); assert.doesNotMatch(preview,/sd\.mp4|en\.m4a/);
  const checked = await checkLink(route.item,route.options,AbortSignal.timeout(1000),itemRequest(route.item,base.slice(0,-1),send));
  assert.equal(checked.ok,true);
  assert.deepEqual(requests.filter(r=>r.range).map(r=>r.url),[base+"4k.mp4",base+"es.m4a"]);
  picker.choose(audio.id);
  const audioRoute = downloadSource(card,normalizeOptions(picker.downloadOptions()));
  assert.equal(audioRoute.options.format,"m4a"); assert.equal(audioRoute.options.choice,audio.innerChoice);

  const fresh = {...mirror,url:base+"archive.mpd?Signature=today"};
  files.set(fresh.url,dash);
  const updated = structure(fresh,broken);
  picker.update(updated.items[0],prefs,page); await picker.reinspect();
  assert.equal(picker.previewSelection().url,fresh.url);
  const recipe = {cardId:card.id,routeId:route.routeId,item:route.item,options:route.options};
  const retry = renewedRecipe(recipe,updated,{id:high.innerChoice,width:3840,height:2160});
  assert.equal(retry.item.url,fresh.url); assert.equal(retry.options.choice,high.innerChoice); assert.equal(retry.routeId,mirror.id);
});

test("HLS automatic prefers a declared video without dimensions and explicit codecs survive playlist reorder", async () => {
  const url=base+"multi.m3u8", files=new Map(), read=server(files);
  for (const name of ["vid","aud","av1","avc","es"]) files.set(base+name+".m3u8",vod(name+".ts"));
  const a = variant('BANDWIDTH=512000,CODECS="ec-3"',"aud.m3u8");
  const v = variant('BANDWIDTH=300000,CODECS="avc1.4d401e,mp4a.40.2"',"vid.m3u8");
  files.set(url,master(a,v));
  assert.equal((await inspectHls(url,undefined,read))[0].url,base+"vid.m3u8");
  assert.equal((await hlsSamples(url,{choice:"auto"},undefined,read))[0].url,base+"vid.ts");
  const lock = new Error("choice verified");
  await assert.rejects(saveHls(url,"auto",new WritableStream(),{fetchMedia:read,onChoice(_id,chosen){assert.equal(chosen.url,base+"vid.m3u8");throw lock;}}),lock);
  const sub = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="lang",NAME="Spanish",LANGUAGE="es",URI="es.m3u8"';
  const av1 = variant('BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="av01.0.05M.08,mp4a.40.2",AUDIO="lang"',"av1.m3u8");
  const avc = variant('BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',"avc.m3u8");
  files.set(url,master(sub,av1,avc));
  const chosen = (await inspectHls(url,undefined,read)).find(q=>q.url===base+"av1.m3u8");
  files.set(url,master(sub,avc,av1));
  assert.deepEqual((await hlsSamples(url,{choice:chosen.id,audioLanguage:"es"},undefined,read)).map(r=>r.url),[base+"av1.ts",base+"es.ts"]);
  const {manifest} = await hlsPreviewSource(url,chosen.id,"es",undefined,read);
  assert.match(manifest,/av1\.m3u8/); assert.match(manifest,/es\.m3u8/); assert.doesNotMatch(manifest,/avc\.m3u8/);
  await assert.rejects(hlsSamples(url,{choice:"v-0-720-1000000"},undefined,read),/no longer listed/);
  files.set(url,master(sub,av1));
  assert.equal((await hlsSamples(url,{choice:"v-1-720-1000000"},undefined,read))[0].url,base+"av1.ts");
});

test("unsupported DASH addressing is rejected before offering it or automatically choosing it", async t => {
  installDom(t);
  const url=base+"separate.mpd", high=rep("hi",2160,"hi.mp4",'<SegmentBase indexRange="800-999"><Initialization sourceURL="separate.init"/></SegmentBase>'),
    low=rep("lo",720,"lo.mp4"), files=new Map([[url,doc(set("video/mp4",high+low))]]),read=server(files);
  const choices=await inspectDash(url,undefined,read);
  assert.deepEqual(choices.map(q=>q.height),[720]);
  assert.equal(await resolveDashQuality(url,{},undefined,read),choices[0].id);
  assert.equal((await dashSamples(url,{choice:"auto"},undefined,read))[0].url,base+"lo.mp4");
  const lock=new Error("choice verified");
  await assert.rejects(saveDash(url,"auto",null,{fetchMedia:read,onChoice(id){assert.equal(id,choices[0].id);throw lock;}}),lock);
  files.set(url,doc(set("video/mp4",high)));
  await assert.rejects(inspectDash(url,undefined,read),/separate initializer/);
});

test("a fixed primary HLS quality remains selectable alongside a secondary adaptive master", () => {
  const primary={id:"fixed",kind:"hls",url:base+"primary.m3u8",height:1080};
  const alternate={id:"second",kind:"dash",url:base+"second.mpd"};
  const [card]=mediaCatalog([{...primary,declaredSources:[primary,alternate]}],page).items;
  const rows=[{id:"source",label:"Source quality"},{routeId:"second",id:'manifest/["second","sd"]',height:480,label:"480p · DASH"}];
  const options=availableQualities(card,rows);
  assert.deepEqual(options.map(q=>q.height),[1080,480]);
  assert.equal(groupedAutoChoice(card,rows,{format:"source"}),options[0].id);
  assert.equal(downloadSource(card,{choice:options[0].id}).options.choice,"source");
});

test("independent publishers can share a permalink and selected inline manifests keep only their own children", () => {
  const root={id:"first",siteMediaId:"provider/1",frame:"doc",kind:"hls",url:page,inlineHls:master("primary"),inlineHlsChildren:[{url:page+"?v=1",body:"first"}]};
  const alt={id:"other-body",kind:"hls",url:page,inlineHls:master("alternate"),inlineHlsChildren:[{url:page+"?v=2",body:"second"}]};
  const mpd={id:"native",kind:"dash",url:page,inlineDash:dash};
  const cdn={id:"public",kind:"hls",url:base+"direct.m3u8"};
  const other={...root,id:"second",siteMediaId:"provider/2",kind:"dash",inlineDash:dash};
  const catalog=mediaCatalog([{...root,declaredSources:[root,alt,mpd,cdn]},other],page,"doc"), card=catalog.byId.get("first");
  assert.equal(catalog.items.length,2); assert.equal(catalog.byId.get("second").siteMediaId,"provider/2");
  const alternate=downloadSource(card,{choice:"observed/other-body"}).item;
  assert.equal(alternate.inlineHls,alt.inlineHls); assert.deepEqual(alternate.inlineHlsChildren,alt.inlineHlsChildren);
  const native=downloadSource(card,{choice:"observed/native"}).item;
  assert.equal(native.inlineDash,dash); assert.equal(native.inlineHlsChildren,undefined); assert.equal(native.inlineHls,undefined);
  assert.equal(downloadSource(card,{choice:"observed/public"}).item.inlineHls,undefined);
  const retry=renewedRecipe({item:native,options:{choice:"dash-track"},routeId:"native",cardId:"absent"},catalog);
  assert.equal(retry.item.kind,"dash"); assert.equal(retry.item.siteMediaId,"provider/1"); assert.equal(retry.options.choice,"dash-track");
  const replacement={id:"new-vimeo",vimeoId:"vimeo/123",kind:"hls",url:base+"fresh-stream"};
  assert.equal(renewedRecipe({item:{...replacement,id:"old-vimeo",url:base+"old-stream"},cardId:"old-vimeo",options:{choice:"auto"}},
    {items:[replacement],byId:new Map()}).item.url,replacement.url);
  let state; const picker=createQualityPicker(s=>{state=s;});
  picker.update({kind:"file",url:base+"silent.mp4",height:720,hasAudio:false},{format:"mp3"},page);
  assert.equal(state.entries.some(q=>q.format==="mp3"||q.format==="m4a"),false);
  assert.equal(picker.downloadOptions().format,"source");
  assert.throws(()=>picker.downloadOptions("mp3"),/no audio/);
});
