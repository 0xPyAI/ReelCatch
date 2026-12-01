import {test} from "node:test";
import assert from "node:assert/strict";
import {runInNewContext} from "node:vm";
import {readFile} from "node:fs/promises";
import {DOMParser} from "@xmldom/xmldom";
import {publicMediaSite,publishedSiteData,siteMediaItems} from "../extension/site-media.js";
import {itemRequest} from "../extension/media-request.js";
import {inspectHls} from "../extension/hls.js";

function scan(page, {data=[],scripts=[],options=[],globals={},players=[],title="Clip",ogImage}={}) {
  const nodes=[...data.map(x=>({type:"application/json",textContent:JSON.stringify(x)})),...scripts.map(x=>({type:"",textContent:x}))];
  const document={title,querySelector:s=>s==='meta[property="og:image"]' && ogImage ? {content:ogImage} : null,querySelectorAll:s=>s==="script:not([src])"?nodes:s==="video, audio"?players:
    s==="[data-options]"?options.map(o=>({getAttribute:()=>JSON.stringify(o)})):[]};
  const provider=publicMediaSite(page), context={location:new URL(page),document,window:globals,URL,DOMParser,provider};
  const rows=runInNewContext("("+publishedSiteData.toString()+")(provider)",context);
  return siteMediaItems(JSON.parse(JSON.stringify(rows)),page);
}
const fb="https://www.facebook.com/watch/?v=101", threads="https://www.threads.com/@library/post/Lesson123";
function manifest(host="cdn.fbcdn.net") {
  return '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT12S"><Period>'+
    '<AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.4d401f"><Representation width="1280" height="720" bandwidth="400000">'+
    '<BaseURL>https://'+host+'/v.mp4?sig=A&amp;part=2</BaseURL><SegmentBase indexRange="20-50"><Initialization range="0-19"/></SegmentBase></Representation></AdaptationSet>'+
    '<AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2" lang="ja"><Representation bandwidth="88000">'+
    '<BaseURL>https://'+host+'/a.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>';
}

test("Meta media ownership is explicit across a feed, including embedded clear manifests, HD/SD and per-post slides",()=>{
  const rows=scan("https://www.facebook.com/",{data:[{feed:[
    {__typename:"Video",id:"101",title:"First",videoDeliveryLegacyFields:{dash_manifest_xml_string:manifest(),browser_native_hd_url:"https://cdn.fbcdn.net/full.mp4"}},
    {__typename:"Video",id:"102",title:"Second",browser_native_sd_url:"https://cdn.fbcdn.net/two.mp4"},
    {__typename:"Video",id:"103",is_drm_protected:true,video_url:"https://cdn.fbcdn.net/restricted.mp4"},
  ]}]});
  assert.deepEqual(new Set(rows.map(r=>r.siteMediaId)),new Set(["facebook/101","facebook/102"]));
  const first=rows.find(r=>r.siteMediaId==="facebook/101");
  assert.equal(first.kind,"dash");
  assert.equal(first.url,fb);
  assert.equal(first.title,"First");
  assert.equal(first.duration,12);
  assert.match(first.inlineDash,/lang="ja"/);
  assert.match(first.inlineDash,/width="1280" height="720"/);
  assert.deepEqual(new Set(first.sourceAliases),new Set(["https://cdn.fbcdn.net/v.mp4?sig=A&part=2","https://cdn.fbcdn.net/a.mp4"]));
  assert.ok(first.alternatives.some(r=>r.url==="https://cdn.fbcdn.net/full.mp4"));
  const carousel=scan(threads,{data:[{code:"Lesson123",user:{username:"library"},carousel_media:[
    {pk:"300",video_versions:[{url:"https://s.cdninstagram.com/one.mp4",width:640,height:360}]},
    {pk:"301",video_versions:[{url:"https://s.cdninstagram.com/two.mp4",width:1280,height:720}]},
  ]}]});
  assert.deepEqual(new Set(carousel.map(r=>r.siteMediaId)),new Set(["threads/300","threads/301"]));
  assert.ok(carousel.every(r=>r.sitePage===threads && r.alternatives.length===1));
  assert.deepEqual(scan(fb,{data:[{id:"101",video_dash_manifest:manifest().replace("<Period>","<Period><ContentProtection/>"),video_url:"https://cdn.fbcdn.net/clear.mp4"}]}),[]);
});

test("Bilibili builds paired DASH from the declared complete video/audio resources and preserves their actual addresses",()=>{
  const page="https://www.bilibili.com/video/BV1GJ411x7h7/?p=2";
  const track=(mime,path,extra={})=>({baseUrl:"https://v.bilivideo.com/"+path+"?signed=exact",mimeType:mime,
    codecs:mime.startsWith("audio")?"mp4a.40.2":"avc1.4d401f",bandwidth:500000,SegmentBase:{Initialization:"0-10",indexRange:"11-50"},...extra});
  const payload={dash:{duration:180,video:[track("video/mp4","720.m4s",{width:1280,height:720}),track("video/mp4","1080.m4s",{width:1920,height:1080})],
    audio:[track("audio/mp4","audio.m4s")]}};
  const get=data=>scan(page,{globals:{__INITIAL_STATE__:{videoData:{bvid:"BV1GJ411x7h7",title:"Music"}},__playinfo__:{data}}});
  const [r]=get(payload);
  assert.equal(r.siteMediaId,"bilibili/BV1GJ411x7h7.p2"); assert.equal(r.url,page);
  assert.equal(r.sourceAliases.length,3); assert.match(r.inlineDash,/1080\.m4s\?signed=exact/);
  assert.match(r.inlineDash,/contentType="audio"/);
  assert.deepEqual(get({dash:{video:payload.dash.video,audio:[{...payload.dash.audio[0],SegmentBase:null}]}}),[]);
  assert.deepEqual(get({dash:{...payload.dash,drm:true}}),[]);
  assert.deepEqual(get({bvid:"OTHER",dash:payload.dash}),[]);
});

test("Bilibili uses the published HTTPS Open Graph image when its player picture is HTTP",()=>{
  const bvid="BV13x41117TL", page="https://www.bilibili.com/video/"+bvid+"/";
  const ogImage="https://i2.hdslb.com/bfs/archive/public.jpg", playerImage="https://i2.hdslb.com/bfs/archive/player.jpg";
  const base={bandwidth:64000,SegmentBase:{Initialization:"0-10",indexRange:"11-40"}};
  const videoUrl="https://v.bilivideo.com/video.m4s",audioUrl="https://v.bilivideo.com/audio.m4s";
  const videoBackup="https://media.akamaized.net/video.m4s?edition=1&sig=v",audioBackup="https://media.akamaized.net/audio.m4s?edition=1&sig=a";
  const dash={duration:20,video:[{...base,mimeType:"video/mp4",codecs:"avc1.4d401f",width:854,height:480,baseUrl:videoUrl,
    backupUrl:[videoBackup,videoBackup,"https://elsewhere.example/video.m4s",videoUrl+"?range=2-15"]}],
    audio:[{...base,mimeType:"audio/mp4",codecs:"mp4a.40.2",baseUrl:audioUrl,backup_url:[audioBackup]}]};
  function artwork(pic,entries=[]) {
    return scan(page,{ogImage,globals:{performance:{getEntriesByType:()=>entries},__INITIAL_STATE__:{videoData:{bvid,pic}},__playinfo__:{data:{dash}}}})[0];
  }
  const item=artwork(playerImage.replace("https:","http:"));
  assert.equal(item.poster,ogImage);
  assert.equal(artwork(playerImage).poster,playerImage);
  function choices(item) {
    const doc=new DOMParser().parseFromString(item.inlineDash,"text/xml");
    return [...doc.getElementsByTagName("Representation")].map(r=>[...r.getElementsByTagName("BaseURL")].map(n=>n.textContent));
  }
  const published=[[videoUrl,videoBackup],[audioUrl,audioBackup]];
  assert.deepEqual(choices(item),published);
  assert.deepEqual(new Set(item.sourceAliases),new Set([videoUrl,videoBackup,audioUrl,audioBackup]));
  const resource=(name,responseStatus)=>({name,responseStatus});
  assert.deepEqual(choices(artwork(ogImage,[resource(videoBackup,206),resource(audioUrl,403)])),[[videoBackup,videoUrl],[audioBackup,audioUrl]]);
  assert.deepEqual(choices(artwork(ogImage,[resource(videoBackup,206),resource(audioUrl,200)])),[[videoBackup,videoUrl],[audioUrl,audioBackup]]);
  assert.deepEqual(choices(artwork(ogImage,[resource(videoBackup,403),resource(audioBackup,0),resource("https://media.akamaized.net/other.m4s",206)])),published);
});

const cccPage="https://media.ccc.de/v/sps26-110881-closing-day-2";
const cccCdn="https://cdn.media.ccc.de", cccMirror="https://us.mirror.ionos.com/projects/media.ccc.de/";
const cccFiles=["/events/sps26/h264-hd/import-110881-eng-Closing_-_Day_2_hd.mp4","/events/sps26/h264-sd/import-110881-eng-Closing_-_Day_2_sd.mp4",
  "/events/sps26/webm-sd/talk.webm","/events/sps26/mp3/talk.mp3","/events/sps26/opus/talk.opus"];
function cccDocument({links=cccFiles.map(path=>cccCdn+path),sources=cccFiles.slice(0,3).map(path=>cccMirror+path),playerCount=1,recording="18165"}={}) {
  const labels=["Download 1080p","Download 576p","Download 576p","Download mp3","Download opus"];
  const anchors=links.map((href,index)=>({href,querySelector:selector=>({textContent:selector===".language"?"eng":labels[index]})}));
  const main={querySelector:()=>({textContent:"Closing - Day 2"}),querySelectorAll:s=>s===".downloads"?[{}]:s===".downloads a.download[href]"?anchors:[]};
  const player={poster:"https://static.media.ccc.de/poster.jpg",currentSrc:sources[0],videoWidth:1920,videoHeight:1080,duration:125,
    getAttribute:k=>k==="data-id"?recording:null,closest:s=>s==="main"?main:null,querySelectorAll:()=>sources.map(src=>({src}))};
  const players=Array.from({length:playerCount},()=>player);
  return {title:"Talk",querySelector:()=>null,querySelectorAll:s=>s===".player video"||s==="video, audio"?players:[]};
}

test("CCC watch pages select each canonical download and claim only full-path mirrors used by the one identified player",()=>{
  const aliases=cccFiles.slice(0,3).map(path=>cccMirror+path);
  const differentPath=cccFiles[0].replace("/sps26/","/other/");
  const sources=[...aliases,"https://mirror.selfnet.de/CCC"+cccFiles[0],cccMirror+differentPath,cccMirror+cccFiles[0]+"?edition=other",
    cccMirror+cccFiles[0].replace("/sps26/","%2Fsps26/"),"https://other.example/projects/media.ccc.de/"+cccFiles[0],
    "https://us.mirror.ionos.com/other/"+cccFiles[0]];
  const document=cccDocument({sources});
  function read(page,doc=document) {
    const ctx={location:new URL(page),document:doc,window:{},URL};
    const raw=runInNewContext("("+publishedSiteData.toString()+")('ccc')",ctx);
    return siteMediaItems(JSON.parse(JSON.stringify(raw)),page);
  }
  const [item]=read(cccPage);
  assert.equal(item.siteMediaId,"ccc/18165");assert.equal(item.sitePage,cccPage);
  assert.equal(item.url,cccCdn+cccFiles[0]);assert.equal(item.title,"Closing - Day 2");assert.equal(item.poster,"https://static.media.ccc.de/poster.jpg");
  assert.equal(item.width,1920);assert.equal(item.height,1080);assert.equal(item.duration,125);
  assert.deepEqual(item.alternatives.map(x=>x.url),cccFiles.map(path=>cccCdn+path));
  assert.deepEqual(item.alternatives.map(x=>x.audio),[false,false,false,true,true]);
  assert.ok(item.alternatives.every(x=>x.language==="eng"));
  assert.deepEqual(item.sourceAliases,[...aliases,"https://mirror.selfnet.de/CCC"+cccFiles[0]]);
  for (const page of ["https://media.ccc.de/oembed?url="+cccPage,"https://elsewhere.example/v/recording",cccPage.replace("https:","http:")]) assert.deepEqual(read(page),[]);
  for (const opts of [{playerCount:2},{recording:""},{links:["https://other.example/clip.mp4"]}]) assert.deepEqual(read(cccPage,cccDocument(opts)),[]);
  assert.deepEqual(siteMediaItems([{id:"18165",page:"https://media.ccc.de/v/other",downloads:[{url:cccCdn+cccFiles[0]}]}],cccPage),[]);
});

test("CCC's bare Schema.org filename uses its unique published CDN file while unrelated relative content URLs retain ordinary resolution",async()=>{
  const source=await readFile(new URL("../extension/scan.js",import.meta.url),"utf8");
  const filename=cccFiles[1].split("/").at(-1);
  async function discover(page,value,opts={}) {
    const script={localName:"script",type:"application/ld+json",textContent:JSON.stringify({"@type":"VideoObject",contentUrl:value}),
      getAttribute:()=>null,matches:()=>false};
    const ccc=cccDocument(opts), messages=[];
    const document={baseURI:page,isConnected:true,readyState:"complete",title:"Closing",addEventListener(){},querySelector:()=>null,
      querySelectorAll:s=>s==="*" || s.includes('script[type="application/json"')?[script]:s===".player video"?ccc.querySelectorAll(s):[]};
    const context={document,location:new URL(page),URL,Node:{ELEMENT_NODE:1},customElements:null,window:{addEventListener(){}},
      MutationObserver:class{observe(){}},performance:{getEntriesByType:()=>[]},setTimeout:()=>1,clearTimeout(){},
      chrome:{runtime:{sendMessage:async m=>{messages.push(m);return {data:[]};},onMessage:{addListener(){}}}}};
    runInNewContext(source,context);
    await runInNewContext('globalThis[Symbol.for("reelcatch.mediaScanner")]()',context);
    return messages.flatMap(m=>m.items||[]).map(item=>item.url);
  }
  assert.deepEqual(await discover(cccPage,filename),[cccCdn+cccFiles[1]]);
  assert.deepEqual(await discover(cccPage,filename,{links:[cccCdn+cccFiles[1],cccCdn+"/other/"+filename]}),[]);
  assert.deepEqual(await discover(cccPage,"unrelated.mp4"),["https://media.ccc.de/v/unrelated.mp4"]);
  assert.deepEqual(await discover(cccPage,"../clips/"+filename),["https://media.ccc.de/clips/"+filename]);
  assert.deepEqual(await discover(cccPage,filename,{playerCount:2}),["https://media.ccc.de/v/"+filename]);
  assert.deepEqual(await discover("https://media.example/v/recording",filename),["https://media.example/v/"+filename]);
});

test("OK.ru reads nested player metadata and keeps captions, progressive sizes and canonical video identity",()=>{
  const page="https://ok.ru/videoembed/8540390816";
  const movie={movie:{id:"8540390816",title:"Big Buck Bunny",duration:"634",poster:"https://img.okcdn.ru/p.jpg",
    subtitleTracks:[{url:"//stream.okcdn.ru/en.vtt",language:"en",name:"English"}]},hlsManifestUrl:"https://stream.okcdn.ru/live/manifest",
    videos:[{name:"low",url:"https://stream.okcdn.ru/a/file.mp4?q=one"},{name:"full",url:"https://stream.okcdn.ru/b/file.mp4?q=two"}]};
  const [r]=scan(page,{options:[{flashvars:{metadata:JSON.stringify(movie)}}]});
  assert.equal(r.sitePage,"https://ok.ru/video/8540390816"); assert.equal(r.duration,634); assert.equal(r.kind,"hls");
  assert.equal(r.alternatives.length,3);
  assert.deepEqual(r.alternatives.filter(x=>x.kind==="file").map(s=>s.height),[360,1080]);
  assert.equal(r.captions[0].url,"https://stream.okcdn.ru/en.vtt");
  assert.equal(r.title,"Big Buck Bunny");
});

test("Canva watch markup supplies its declared HLS only on the design watch page",()=>{
  const script='window.bootstrap={"hlsManifestUrl":"https:\\/\\/media-public.canva.com\\/clip\\/master.m3u8"};';
  const [r]=scan("https://www.canva.com/design/D123/shared/watch",{scripts:[script]});
  assert.equal(r.siteMediaId,"canva/D123");assert.equal(r.url,"https://media-public.canva.com/clip/master.m3u8");
  assert.deepEqual(scan("https://www.canva.com/design/D123/shared/edit",{scripts:[script]}),[]);
  assert.deepEqual(scan("https://www.canva.com/design/D123/shared/watch",{scripts:[script.replace("media-public.canva.com","elsewhere.test")]}),[]);
});

test("VK, Kick and TwitCasting bind declared video or live metadata to separate published records",()=>{
  const [vk]=scan("https://vkvideo.ru/video-12_80",{globals:{playerParams:{params:[{oid:-12,vid:80,md_title:"Talk",
    hls:"https://m.vkuser.net/manifest.m3u8",url720:"https://m.vkuser.net/talk.mp4"}]}}});
  assert.equal(vk.siteMediaId,"vk/-12_80");assert.equal(vk.alternatives[1].height,720);
  const page="https://kick.com/library/videos/abcdef";
  const [vod]=scan(page,{data:[{uuid:"abcdef",channel:{slug:"library"},source:"https://stream.kick.com/m/master.m3u8",title:"Archive"}]});
  assert.equal(vod.siteMediaId,"kick/abcdef");assert.equal(vod.sitePage,page);
  const [live]=scan("https://twitcasting.tv/library",{data:[{"tc-hls":{streams:{high:"https://h.twitcasting.tv/live/high.m3u8",
    low:"https://h.twitcasting.tv/live/low.m3u8"}},movie_id:500,title:"Talk"}]});
  assert.equal(live.sitePage,"https://twitcasting.tv/library/movie/500");assert.equal(live.alternatives.length,2);
});

test("iQIYI clear inline VODs retain qualities and captions; local or protected segments never enter an inline playlist",async()=>{
  const page="https://www.iq.com/play/episode-abc";
  const body=(host,name)=>"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nhttps://"+host+"/"+name+".ts\n#EXT-X-ENDLIST";
  const root={program:{tvid:"123",stl:[{lid:3,webvtt:"vtt/en.vtt"}],video:[
    {width:640,height:360,bandwidth:350000,m3u8:body("video.iqiyi.com","lo")},
    {width:1280,height:720,bandwidth:990000,m3u8:body("video.iqiyi.com","hi")}]},dstl:"https://sub.iqiyi.com/base/"};
  function get(r){return scan(page,{globals:{__playerdata__:{__dash:{data:r}}}});}
  const [r]=get(root);
  assert.equal(r.url,page);assert.equal(r.siteMediaId,"iqiyi/123");
  assert.match(r.inlineHls,/RESOLUTION=1280x720/);assert.equal(r.inlineHlsChildren.length,2);
  assert.deepEqual(r.inlineHlsChildren.map(s=>new URL(s.url).searchParams.get("reelcatch_hls_variant")),["0-iqiyi/123","1-iqiyi/123"]);
  const local=itemRequest(r,"",()=>{ throw new Error("The local manifest must not require a network request."); });
  assert.deepEqual((await inspectHls(r.url,AbortSignal.timeout(1500),local)).map(q=>q.height),[720,360]);
  assert.match(await (await local(r.inlineHlsChildren[1].url)).text(),/video\.iqiyi\.com\/hi\.ts/);
  assert.equal(r.captions[0].url,"https://sub.iqiyi.com/base/vtt/en.vtt");assert.equal(r.captions[0].language,"en");
  for(const hls of [body("elsewhere.test","lo"),body("video.iqiyi.com","lo").replace("#EXTINF",'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXTINF'),
    body("video.iqiyi.com","lo").replace("#EXT-X-ENDLIST",""),body("video.iqiyi.com","lo").replace("https://video.iqiyi.com/lo.ts","file:///private")]) {
    assert.deepEqual(get({program:{tvid:"123",video:[{m3u8:hls}]}}),[]);
  }
});

test("a normal media request cannot be synthesized from a lookalike site, an unrelated clip page or an encrypted player",()=>{
  const page="https://ok.ru/video/8", data=[{movie:{id:8,title:"Talk"},hlsManifestUrl:"https://ok.ru/video/900"}];
  assert.equal(publicMediaSite("https://ok.ru.unrelated.example/video/8"),"");
  assert.deepEqual(scan(page,{data}),[]);
  assert.deepEqual(scan(page,{data:[{movie:{id:8},hlsManifestUrl:"https://v.okcdn.ru/m.m3u8"}],players:[{mediaKeys:{}}]}),[]);
  assert.deepEqual(scan("https://chaturbate.example/stream",{data}),[]);
});

test("Kick accepts public server-rendered records and other publishers require ordinary media URLs",()=>{
  const record='2:'+JSON.stringify({uuid:"unique-vod",channel:{slug:"library"},source:"https://stream.kick.com/v/master.m3u8"})+'\n';
  const [kick]=scan("https://kick.com/library/videos/unique-vod",{scripts:['self.__next_f.push('+JSON.stringify([1,record])+');']});
  assert.equal(kick.siteMediaId,"kick/unique-vod");
  const examples=[
    ["https://www.osmosis.org/learn/Cells","osmosis",{id:"cells",hls:"https://www.osmosis.org/media/video.m3u8"}],
    ["https://sociofyme.com/video/33","sociofyme",{id:"33",hls_url:"https://sociofyme.com/media/stream.m3u8"}],
    ["https://chaturbate.com/publisher/","chaturbate",{hls_source:"https://video.mmcdn.com/live.m3u8"}],
  ];
  for(const [page,site,data] of examples){
    const [item]=scan(page,{data:[data]});
    assert.ok(item.siteMediaId.startsWith(site+"/"));
    assert.equal(item.kind,"hls");
  }
  assert.deepEqual(scan(examples[0][0],{data:[{id:"cells",hls:"opaque-publisher-hash"}]}),[]);
  assert.deepEqual(scan(fb,{data:[{id:"101",video_url:"https://cdn.fbcdn.net/clip.mp4"},{id:"101",is_drm_protected:true}]}),[]);
});

test("TaiAV's single-player thumbnail can supply artwork without inserting any page elements",async()=>{
  const source="https://taiav.com/media/full.mp4", base="https://taiav.com/video/42";
  const video={currentSrc:source,children:[],getAttribute:()=>null,querySelectorAll:()=>[],readyState:0};
  const script={textContent:'window.page={"thumbnail_url":"https://images.taiav.com/cover.jpg"};'};
  const document={baseURI:base,isConnected:true,readyState:"complete",addEventListener(){},querySelector:()=>null,
    querySelectorAll:s=>s==="video" || s==="video, audio"?[video]:s==="script:not([src])"?[script]:[]};
  let handle;
  const context={document,location:new URL(base),URL,Node:{ELEMENT_NODE:1},window:{addEventListener(){}},
    MutationObserver:class{observe(){}},performance:{getEntriesByType:()=>[]},setTimeout:()=>1,clearTimeout(){},
    chrome:{runtime:{sendMessage:async()=>{},onMessage:{addListener(f){handle=f;}}}}};
  const js=await readFile(new URL("../extension/scan.js",import.meta.url),"utf8");
  runInNewContext(js,context);
  let response;
  handle({type:"PREVIEW_ART",url:source,soleStream:true},null,r=>{response=r;});
  assert.deepEqual(Array.from(response.pictures),["https://images.taiav.com/cover.jpg"]);
});
