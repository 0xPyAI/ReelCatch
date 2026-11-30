import assert from "node:assert/strict";
import {test} from "node:test";
import {epornerWatchId,epornerPlaceholderId,epornerRoute,epornerResolver,failedEpornerOriginal,recoverEporner} from "../extension/eporner.js";
import {availableQualities,downloadSource,mediaCatalog} from "../extension/catalog.js";
import {itemRequest} from "../extension/media-request.js";

const id="TestVid0001", base="https://www.eporner.com", page=base+"/video-"+id+"/sample/";
const broken="https://gvideo.eporner.com/"+id+"/"+id+".mp4";
const route=(h,variant=false)=>base+"/dload/"+id+"/"+h+"/111-"+h+"p"+(variant?"-av1":"")+".mp4";
function reply(url,body,type,status=200) {
  const response=new Response(body,{status,headers:{"Content-Type":type}});
  Object.defineProperty(response,"url",{value:url});
  return response;
}
const header=Uint8Array.from([0,0,0,32,102,116,121,112,105,115,111,109]);
test("Eporner identifies the exact video across watch routes, download variants and its legacy placeholder",()=>{
  for (const url of [page,base+"/hd-porn/"+id+"/title/",base+"/embed/"+id+"/"]) assert.equal(epornerWatchId(url),id);
  assert.equal(epornerPlaceholderId(broken),id);
  for (const url of [broken.replace("/"+id+".mp4","/other.mp4"),broken.replace(".com/",".com.example/"),broken.replace("https:","http:")]) assert.equal(epornerPlaceholderId(url),"");
  assert.equal(epornerWatchId(page.replace(".com/",".com:8443/")),"");
  assert.equal(epornerRoute(route(720,true),id).id,"mp4-720-av1");
  assert.equal(epornerRoute(route(720),id.toLowerCase()),undefined);
  assert.equal(epornerRoute(route(720).replace("www.","name@www."),id),undefined);
});
test("only verified files reach the dropdown and a login redirect never becomes a video",async()=>{
  const links=[route(1080),route(720,true),route(720),route(480),route(360),route(240),route(720)];
  const calls=[];
  const resolve=epornerResolver(async (url,options)=>{
    assert.equal(options.credentials,"omit");assert.equal(options.headers.Range,"bytes=0-15");calls.push(url);
    if (url===route(1080)) return reply(base+"/login/","Login","text/html");
    if (url===route(480)) return reply(url,"This is not a video","video/mp4");
    if (url===route(360)) return reply(url,"blocked","text/plain",403);
    return reply("https://cdn.eporner.com/token/video.mp4",header,"video/mp4, application/octet-stream",206);
  });
  const [source,second]=await Promise.all([resolve(id,links),resolve(id,links)]);
  assert.equal(source,second);
  assert.deepEqual(source.epornerLoginHeights,[1080]);
  assert.equal(source.url,route(720));
  assert.equal(calls.length,6);
  const raw=links.map((url,n)=>({url,id:"raw-"+n,kind:"file",frame:"main"}));
  const old={url:broken,id:"old",kind:"file",frame:"main"};
  assert.equal(mediaCatalog([...raw,old],page,"main").items.length,0);
  const catalog=mediaCatalog([...raw,old,{...source,id:"verified",frame:"main",declaredSources:source.alternatives}],page,"main");
  assert.equal(catalog.items.length,1);
  const [card]=catalog.items;
  assert.deepEqual(availableQualities(card).map(q=>q.id),["observed/mp4-720","observed/mp4-720-av1","observed/mp4-240"]);
  assert.match(availableQualities(card)[1].label,/AV1/);
  assert.equal(downloadSource(card,{choice:"observed/mp4-240"}).item.url,route(240));
});
test("retry recovers a placeholder from the official watch page with no source tab and honors the preferred maximum",async()=>{
  const get=epornerResolver(async (url,options)=>{
    if (!options.headers) return reply(page,'<a href="'+route(720)+'">file</a><a href="'+route(240)+'">file</a><a href="https://outside.example/dload/'+id+'/720/other.mp4">ignore</a>',"text/html");
    return reply("https://cdn.eporner.com/short-lived.mp4",header,"application/octet-stream",206);
  });
  const source=await get(id);
  const recipe={item:{url:broken,kind:"file",bytes:42},options:{choice:"auto",qualityHeight:360},filename:"My video.mp4",sourceKey:"queued"};
  const next=recoverEporner(recipe,source);
  assert.equal(next.item.url,route(240));assert.equal(next.item.bytes,undefined);assert.equal(next.filename,recipe.filename);
  assert.equal(next.sourceKey,"queued");assert.equal(next.routeId,"mp4-240");
  assert.equal(recoverEporner(next,source).item.url,route(240));
  assert.throws(()=>recoverEporner(next,{...source,alternatives:source.alternatives.slice(0,1)}),/no longer available/);
  assert.throws(()=>recoverEporner(recipe,{...source,epornerId:"another"}),/different Eporner/);
  const calls=[];
  await itemRequest(next.item,base,async(u,options)=>{calls.push(options);return new Response(null)})(next.item.url);
  assert.equal(calls[0].credentials,"omit");assert.equal(calls[0].redirect,undefined);
});
test("a failed original MP4 can be recovered from an unambiguous historical error after extension reload",()=>{
  const job={status:"failed",intent:"download",kind:"file",filename:"Saved clip.mp4",error:"Error fetching "+broken+": 403 The page hasn’t supplied a new file link yet."};
  assert.equal(failedEpornerOriginal(job),broken);
  for (const fields of [{kind:"hls"},{intent:"subtitle"},{status:"complete"},{filename:"audio.mp3"},{error:"HTTP 403"},
    {error:broken+" "+broken.replaceAll(id,"otherid")}]) assert.equal(failedEpornerOriginal({...job,...fields}),undefined);
});
test("an all-sign-in page explains the site requirement",async()=>{
  const resolve=epornerResolver(async()=>reply(base+"/login/","login","text/html"));
  await assert.rejects(resolve(id,[route(1080)]),/requires sign-in/);
});

test("accepted routes are cached across rescans and Retry-After stops further checks",async()=>{
  let time=1000000, limited=false;
  const remembered=[], calls=[];
  const resolve=epornerResolver(async url=>{
    calls.push(url);
    if (limited) return new Response(null,{status:429,headers:{"Retry-After":"120"}});
    return reply(url,header,"video/mp4",206);
  },()=>time,until=>remembered.push(until));
  const links=[route(1080),route(720),route(480),route(360)];
  const first=await resolve(id,links);
  assert.equal(await resolve(id,links.toReversed()),first);
  assert.equal(await resolve(id),first);
  assert.equal(calls.length,4);
  limited=true;
  await assert.rejects(resolve(id,links,true),/HTTP 429/);
  assert.equal(calls.length,6);
  assert.equal(remembered.at(-1),time+120000);
  await assert.rejects(resolve(id,links),/HTTP 429/);
  assert.equal(calls.length,6);
  time+=121000;limited=false;
  assert.equal((await resolve(id,links,true)).url,route(1080));
  assert.equal(calls.length,10);
});
