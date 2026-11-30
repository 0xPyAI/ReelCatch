import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createJobs } from "../extension/jobs.js";
import { downloadPath, folderPath, normalizeOptions, normalizeSettings, outputDetails, siteSettings } from "../extension/preferences.js";
import { mediaRequest, sessionFor } from "../extension/media-request.js";

function store() {
  const data = {};
  return {data, async get(keys) {
    const entries = (Array.isArray(keys) ? keys : [keys]).filter(k => Object.hasOwn(data,k)).map(k => [k, data[k]]);
    return structuredClone(Object.fromEntries(entries));
  }, async set(vals) { Object.assign(data,structuredClone(vals)); }, async remove(keys) { for (const k of [].concat(keys)) delete data[k]; }};
}

test("FIFO queue preserves media while paused, survives worker recreation and keeps source URLs session-only", async t => {
  const local = store(), session = store(), browser = new Map(), starts = [], engineCommands = [], live = new Set();
  const root = "chrome-extension://example/";
  globalThis.chrome = {storage:{local,session},runtime:{getURL:s=>root+s,getContexts:async()=>[{}]}, downloads:{
    async download({url}) { starts.push(url); const id = starts.length; browser.set(id,{id, state:"in_progress",paused:false}); return id; },
    async search({id}) { return browser.has(id) ? [browser.get(id)] : []; },
    async pause(id) { browser.get(id).paused = true; }, async resume(id) { browser.get(id).paused = false; },
    async cancel(id) { Object.assign(browser.get(id),{state:"interrupted",error:"USER_CANCELED"}); }
  }};
  t.after(() => { delete globalThis.chrome; });
  await local.set({preferences:{maxConcurrent:1}});
  const engine = async m => {
    engineCommands.push(m.action);
    if (m.action === "active") return [...live];
    if (m.action === "start") live.add(m.id);
    if (m.action === "cancel") live.delete(m.id);
  };
  let manager = createJobs(engine,async id => live.delete(id));
  const recipe = (name, process = false) => ({item:{url:"https://example.test/"+name+"?signed=temporary",kind:process?"hls":"file"},
    options:normalizeOptions({}),process,sourceKey:name,site:"example.test",filename:name+".mp4",sessionOnly:false});
  const [a,b,c] = await manager.add([recipe("one",true),recipe("two"),recipe("three")]);
  async function until(fn) {
    for (let i=0;i<100;i++) { const list=await manager.list(); if (fn(list)) return list; await delay(4); }
    assert.fail("Queue did not reach the expected state.");
  }
  const status = (id,s) => list => list.some(j => j.id === id && j.status === s);
  await until(status(a,"preparing"));
  await manager.fromEngine({type:"STREAM_PROGRESS",id:a,value:0.2,activity:{phase:"fetching",completed:2,total:10}});
  await manager.control("PAUSE",a);
  await until(status(b,"saving"));
  await manager.control("RESUME",a);
  await until(status(a,"queued"));
  await manager.nativeChanged({id:1,paused:{current:false}});
  Object.assign(browser.get(1),{state:"complete"});
  await manager.nativeChanged({id:1,state:{current:"complete"}});
  await until(status(a,"preparing"));
  assert.ok(engineCommands.includes("resume"));
  assert.equal(engineCommands.filter(s=>s==="start").length,1);
  manager = createJobs(engine,async id => live.delete(id));
  await manager.recover();
  await manager.fromEngine({type:"STREAM_READY",id:a,url:"blob:"+root+"file"});
  await until(status(a,"saving"));
  Object.assign(browser.get(2),{state:"complete"}); await manager.nativeChanged({id:2,state:{current:"complete"}});
  await until(status(c,"saving"));
  await manager.control("CANCEL",c); await until(status(c,"canceled"));
  const [again] = await manager.control("RETRY",c);
  await until(status(again,"saving"));
  assert.equal(starts.filter(s=>s.includes("/three?")).length,2);
  assert.doesNotMatch(JSON.stringify(local.data),/signed=temporary/);
  await manager.clear();
  assert.deepEqual((await manager.list()).map(j=>j.id),[again]);
  await manager.forgetHistory();
  assert.equal(local.data.jobs.length,0);
  assert.equal(session.data.ephemeralJobs.length,1);
  await manager.control("CANCEL",again);
  await manager.clear(); await manager.pump();
});

test("restart recovery restores the same stream job after losing session storage, respects pause, and clears its saved recipe", async t => {
  const local = store(), session = store(), launches = [], stopped = [];
  globalThis.chrome = {storage:{local,session},runtime:{getURL:s=>"chrome-extension://test/"+s,getContexts:async()=>[]},
    downloads:{search:async()=>[]}};
  t.after(() => { delete globalThis.chrome; });
  await local.set({preferences:{restartStreams:true,history:true}});
  const engine = async m => { if (m.action === "start") launches.push(m); if (m.action === "cancel") stopped.push(m.id); };
  const create = () => createJobs(engine,async()=>{});
  let mgr = create();
  const recipe = {item:{url:"https://site.test/clip.m3u8?Signature=temporary",kind:"hls"},options:normalizeOptions({}),
    process:true,sourceKey:"stream",filename:"test.mp4",site:"site.test",sessionOnly:false};
  const [id] = await mgr.add([recipe]);
  for (let i=0; !launches.length && i<60; i++) await delay(3);
  assert.equal(launches[0].checkpoint,true);
  await mgr.fromEngine({type:"STREAM_PROGRESS",id,value:0.2,activity:{phase:"fetching",completed:2,total:10}});
  await mgr.control("PAUSE",id);
  await session.remove(Object.keys(session.data));
  mgr = create(); await mgr.recover();
  assert.equal((await mgr.list())[0].status,"paused");
  assert.equal(launches.length,1);
  await mgr.control("RESUME",id);
  for (let i=0; launches.length < 2 && i<60; i++) await delay(3);
  assert.equal(launches[1].id,id); assert.equal(launches[1].url,recipe.item.url);
  await mgr.control("CANCEL",id);
  assert.deepEqual(stopped,[id]); assert.doesNotMatch(JSON.stringify(local.data),/Signature=temporary/);
  await mgr.pump();
});

test("in-flight renewal keeps one job and locks its quality; canceling a rescan prevents a restart", async t => {
  const local = store(), session = store(), starts = [];
  globalThis.chrome = {storage:{local,session},runtime:{getURL:s=>"chrome-extension://queue/"+s,getContexts:async()=>[]}};
  t.after(() => { delete globalThis.chrome; });
  let enter, unlock;
  const fresh = new Promise(resolve => { unlock = resolve; });
  const entered = new Promise(resolve => { enter = resolve; });
  const recipe = {item:{kind:"hls",url:"https://cdn.example/stream.m3u8?Signature=old"},pageUrl:"https://site.example/watch",
    sourceTabId:3,options:normalizeOptions({}),process:true,sourceKey:"asset",filename:"movie.mp4"};
  let calls = 0;
  const engine = async m => { if (m.action === "start") starts.push(m); };
  const refresh = async (r, choice) => {
    calls++;
    if (r.sourceKey === "cancel") { enter(); await fresh; }
    return {...r,item:{...r.item,url:r.item.url.replace("old","new")},options:{...r.options,choice:choice.id},lockedQuality:choice,renewed:true};
  };
  const manager = createJobs(engine,async()=>{},false,async()=>false,refresh);
  async function waitStarts(n) {
    for (let i=0; starts.length<n && i<100; i++) await delay(3);
    assert.equal(starts.length,n);
  }
  const [id] = await manager.add([recipe]);
  await waitStarts(1);
  const expired = {type:"STREAM_ERROR",expired:true,error:"HTTP 403",choice:{id:"v-2-720-500000",height:720}};
  await manager.fromEngine({...expired,id});
  await waitStarts(2);
  assert.equal(starts[1].id,id);
  assert.equal(starts[1].choice,expired.choice.id);
  assert.equal(starts[1].checkpoint,true);
  assert.equal(starts[1].url,recipe.item.url.replace("old","new"));
  await manager.fromEngine({...expired,id});
  assert.equal((await manager.list())[0].status,"failed");
  assert.equal(calls,1);
  const [second] = await manager.add([{...recipe,sourceKey:"cancel"}]);
  await waitStarts(3);
  const scanning = manager.fromEngine({...expired,id:second});
  await entered;
  await manager.control("CANCEL",second);
  unlock(); await scanning; await manager.pump();
  assert.equal((await manager.list()).find(j=>j.id===second).status,"canceled");
  assert.equal(starts.length,3);
  assert.doesNotMatch(JSON.stringify(local.data),/Signature=/);
});

test("playlist skips an existing rendition across quality settings and requeues a removed or different output", async t => {
  const local = store(), session = store(), native = new Map([[1,{state:"complete",exists:true}]]);
  globalThis.chrome = {storage:{local,session},runtime:{getURL:s=>s,getContexts:async()=>[]},
    downloads:{search:async({id})=>native.has(id)?[native.get(id)]:[],download:async()=>2}};
  t.after(() => { delete globalThis.chrome; });
  const original = {id:"old",filename:"one.mp4",status:"complete",downloadId:1,sourceKey:"old",savedKey:"highest",renditionKey:"720",kind:"file"};
  await local.set({jobs:[original]});
  const mgr = createJobs(async()=>{},async()=>{});
  const recipe = {item:{url:"https://s.test/a.mp4",kind:"file"},options:normalizeOptions({}),savedKey:"ceiling",renditionKey:"720",sourceKey:"a",filename:"one.mp4"};
  const batch = {skipSaved:true};
  assert.deepEqual(await mgr.add([recipe],batch),{ids:[],skipped:1,active:0});
  const other = await mgr.add([{...recipe,sourceKey:"b",renditionKey:"480"}],batch);
  assert.equal(other.ids.length,1);
  native.get(1).exists = false;
  const restored = await mgr.add([{...recipe,savedKey:"allowed"}],batch);
  assert.equal(restored.ids.length,1);
  await mgr.pump(); await delay(15);
});

test("playlist videos resolve in queue order, cancel during lookup, isolate failures and remember the saved file", async t => {
  const local = store(), session = store(), started = [], downloads = [];
  globalThis.chrome = {storage:{local,session},runtime:{getURL:s=>s,getContexts:async()=>[]},
    downloads:{search:async({id})=>[downloads[id]],download:async request => {
      downloads.push({...request,state:"complete",exists:true}); return downloads.length - 1;
    }}};
  t.after(() => { delete globalThis.chrome; });
  await local.set({preferences:{maxConcurrent:1}});
  const make = name => ({item:{kind:"watch",title:name,url:"https://www.youtube.com/watch?v="+name},
    pageUrl:"https://www.youtube.com/watch?v="+name, site:"www.youtube.com", options:normalizeOptions({qualityHeight:720}),
    filename:name+".mp4", sourceKey:name,savedKey:name,playlistKey:name,watch:{skipSaved:true}});
  const manager = createJobs(async()=>{},async()=>{},false,async()=>false,null,async (recipe, signal) => {
    const name = recipe.item.title; started.push(name);
    if (name === "cancel") await new Promise((_,reject) => signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
    if (name === "unavailable") throw new Error("Video is unavailable.");
    assert.equal(recipe.options.qualityHeight,720);
    return {...recipe,item:{kind:"file",url:"https://video.test/signed.mp4"},process:false,
      filename:"A selected video.mp4",savedKey:"actual-rendition",renditionKey:"720"};
  });
  const batch = {skipSaved:true};
  const {ids} = await manager.add(["cancel","unavailable","playable"].map(make),batch);
  async function until(check) {
    for (let i=0;i<150;i++) { if (check(await manager.list())) return; await delay(3); }
    assert.fail("Playlist jobs did not reach the expected state.");
  }
  await until(()=>started.length === 1);
  assert.deepEqual(started,["cancel"]);
  assert.equal((await manager.add([make("playable")],batch)).active,1);
  await manager.control("CANCEL",ids[0]);
  await until(rows=>rows.some(j=>j.id===ids[2] && j.status==="complete"));
  const byId = new Map((await manager.list()).map(j=>[j.id,j]));
  assert.equal(byId.get(ids[0]).status,"canceled"); assert.match(byId.get(ids[1]).error,/unavailable/);
  assert.equal(byId.get(ids[2]).filename,"A selected video.mp4");
  assert.deepEqual(started,["cancel","unavailable","playable"]);
  assert.equal(downloads.length,1);
  assert.equal((await manager.add([make("playable")],batch)).skipped,1);
  assert.doesNotMatch(JSON.stringify(local.data),/youtube\.com\/watch|signed\.mp4/);
  downloads[0].exists = false;
  assert.equal((await manager.add([make("playable")],batch)).ids.length,1);
  await until(()=>downloads.length === 2);
});

test("private and regular queues isolate identical links and a paused native download resumes after the source session ends", async t => {
  const local = store(), session = store(), native = new Map();
  globalThis.chrome = {storage: {local, session}, runtime: {getContexts: async () => []}, downloads: {
    async download() {
      const id = native.size + 1;
      native.set(id, {id, state: "in_progress", paused: false});
      return id;
    },
    async search({id}) { return native.has(id) ? [native.get(id)] : []; },
    async pause(id) { native.get(id).paused = true; },
    async resume(id) { native.get(id).paused = false; }
  }};
  t.after(() => { delete globalThis.chrome; });
  const engine = async () => [], release = async () => {};
  let regular = createJobs(engine, release);
  const privateWindow = createJobs(engine, release, true);
  const recipe = {item: {url: "https://example.test/both.mp4", kind: "file"}, filename: "both.mp4",
    sourceKey: "same-source-and-options", options: normalizeOptions({}), site: "example.test", process: false, sessionOnly: false};
  const [[regularId], [privateId]] = await Promise.all([regular.add([recipe]), privateWindow.add([recipe])]);
  assert.notEqual(regularId, privateId);
  async function savedToBrowser(manager) {
    for (let i = 0; i < 100; i++) {
      const [job] = await manager.list();
      if (job?.status === "saving" && job.downloadId != null && !native.get(job.downloadId).paused) return job;
      await delay(4);
    }
    assert.fail("Browser did not start the transfer.");
  }
  const [visible, hidden] = await Promise.all([savedToBrowser(regular), savedToBrowser(privateWindow)]);
  assert.equal(visible.id, regularId); assert.equal(hidden.id, privateId);
  assert.deepEqual(local.data.jobs.map(j => j.id), [regularId]);
  assert.deepEqual(session.data.privateJobs.map(j => j.id), [privateId]);
  await assert.rejects(regular.control("PAUSE", privateId), /left the list/);
  await regular.control("PAUSE", regularId);
  await session.remove("recipe:" + regularId);
  regular = createJobs(engine, release);
  await regular.recover();
  assert.equal((await regular.list())[0].status, "paused");
  await regular.control("RESUME", regularId);
  assert.equal((await savedToBrowser(regular)).downloadId, visible.downloadId);
  for (const [manager, entry] of [[regular, visible], [privateWindow, hidden]]) {
    native.get(entry.downloadId).state = "complete";
    await manager.nativeChanged({id: entry.downloadId, state: {current: "complete"}});
    await manager.pump();
  }
  await privateWindow.clear();
  assert.equal((await privateWindow.list()).length, 0);
  assert.equal((await regular.list())[0].status, "complete");
});

test("settings select the most specific host, keep filenames inside Downloads and isolate authenticated requests", async () => {
  const prefs=normalizeSettings({folder:"Library",qualityHeight:1080,rules:[
    {host:"example.test",template:"{site}-{title}"},
    {host:"media.example.test",folder:"Lessons",template:"{selector}-{title}",format:"m4a",qualityHeight:720,sessionMedia:true}
  ]});
  const format=siteSettings(prefs,"media.example.test"), media={kind:"file",ext:"mp4",url:"https://media.example.test/video.mp4",title:"A/B"};
  assert.equal(format.qualityHeight,720);
  assert.equal(downloadPath(media,normalizeOptions({},format),format,{host:"media.example.test",selectedText:"Week 2"}),"Library/Lessons/Week 2-A B.m4a");
  assert.equal(siteSettings(prefs,"notexample.test").format,"source");
  assert.throws(()=>folderPath("../outside"));
  assert.deepEqual(outputDetails({...media,mediaType:"audio",ext:"mp3"},normalizeOptions({audioLanguage:"en"})),{ext:"mp3",process:false});
  const origin=sessionFor("https://media.example.test/page",media.url,true);
  assert.equal(origin,"https://media.example.test");
  assert.equal(sessionFor("https://example.test/page",media.url,true),"");
  assert.equal(sessionFor("http://example.test/page","http://example.test/movie",true),"");
  const options=[];
  const get=mediaRequest(origin,async (_,init)=>{options.push(init); return new Response("ok");});
  await get(media.url); await get("https://cdn.example.test/segment",{credentials:"include"});
  assert.equal(options[0].credentials,"include"); assert.equal(options[0].redirect,"error");
  assert.equal(options[1].credentials,"omit");
});
