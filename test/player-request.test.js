import assert from "node:assert/strict";
import {test} from "node:test";
import {createContext, runInContext} from "node:vm";
import {playerMediaRequest} from "../extension/player-request.js";

const url = "https://media.example/file.mp4";
const page = {key:"ph123",tabId:5,frameId:0,documentId:"watch-document"};
function watch(t, fetch) {
  let active = true;
  const context = createContext({location:new URL("https://www.pornhub.org/view_video.php?viewkey="+page.key),
    document:{querySelector:()=>null,querySelectorAll:()=>[]},addEventListener(){},URL,AbortController,Headers,btoa,fetch});
  globalThis.chrome = {scripting:{async executeScript({target,world,func,args}) {
    assert.deepEqual(target,{tabId:5, documentIds:["watch-document"]});
    assert.equal(world,"MAIN");
    if (!active) throw Error("Document has changed");
    context.args = args;
    return [{result:await runInContext("("+func+")(...args)",context)}];
  }}};
  t.after(() => { delete globalThis.chrome; });
  return {leave() {active = false;},changeVideo() {context.location.search="?viewkey=another";}};
}
function make(item = {}, fallback = () => {throw Error("unexpected fallback");}) {
  return playerMediaRequest({url,kind:"file",pornhubPage:page,...item},fallback);
}
test("the watch document streams a multi-block file with backpressure, the original byte ranges and no account credentials", async t => {
  const data = Uint8Array.from({length:900123},(_,i)=>i%251);
  let fetchSignal;
  watch(t, async (address,init) => {
    assert.equal(address,url);
    assert.equal(init.credentials,"omit");
    assert.equal(init.referrerPolicy,undefined);
    assert.deepEqual([...new Headers(init.headers)], [["range","bytes=10-900132"]]);
    fetchSignal=init.signal;
    const response=new Response(data,{status:206,headers:{"Content-Range":"bytes 10-900132/910000","Content-Type":"video/mp4"}});
    Object.defineProperty(response,"url",{value:address});
    return response;
  });
  const response = await make()(url,{headers:{Range:"bytes=10-900132",Authorization:"never forwarded"}});
  assert.equal(response.status,206);
  assert.equal(response.headers.get("content-range"),"bytes 10-900132/910000");
  assert.equal(response.url,url);
  const reader=response.body.getReader(), chunks=[];
  for (;;) {const part=await reader.read();if(part.done)break;assert.ok(part.value.length<=256*1024);chunks.push(part.value);}
  assert.equal(chunks.length,4);
  assert.deepEqual(Buffer.concat(chunks),Buffer.from(data));
  assert.equal(fetchSignal.aborted,false);
});
test("canceling the response aborts its watch-tab fetch, and a changed video cannot service it", async t => {
  let lastSignal, calls=0;
  const doc=watch(t,(_url,{signal})=>{lastSignal=signal;calls++;return new Response(new ReadableStream({}));});
  const get=make();
  const result=await get(url);
  await result.body.cancel();
  assert.equal(lastSignal.aborted,true);
  doc.changeVideo();
  await assert.rejects(get(url),/original video page/);
  assert.equal(calls,1);
  doc.leave();
  await assert.rejects(get(url),/original video tab open/);
});
test("only a declared file or its streaming package uses page requests", async t => {
  const fetched=[], normal=[];
  watch(t,async (address,init)=>{fetched.push([address,init.method]);return new Response(null,{status:204});});
  const ordinary=async address=>{normal.push(address);return new Response(null,{status:204});};
  const a=make({},ordinary);
  await a("https://other.example/file.mp4");
  await a("https://media.example/unrelated.mp4");
  const master="https://v.phncdn.com/media/master.m3u8", chunk="https://v2.phncdn.com/media/segment1.ts";
  const h=make({url:master,kind:"hls"},ordinary);
  assert.equal((await h(chunk,{method:"HEAD"})).body,null);
  await h("https://unrelated.example/third-party.m3u8");
  assert.deepEqual(fetched,[[chunk,"HEAD"]]);
  assert.equal(normal.length,3);
});
