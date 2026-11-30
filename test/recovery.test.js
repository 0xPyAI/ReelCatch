import assert from "node:assert/strict";
import test from "node:test";
import {createCheckpoint} from "../extension/checkpoint.js";
import {renewedRecipe} from "../extension/renewal.js";
import {explainEmpty, scanFacts} from "../extension/diagnostics.js";
import {isMediaFragment} from "../extension/discovery.js";

test("link renewal requires the same asset and rendition and preserves the chosen transforms", () => {
  const url = "https://cdn.example/lecture.m3u8?episode=1&Signature=";
  const item = {id:"old",kind:"hls",url:url+"yesterday"};
  const fresh = {...item,id:"new",url:url+"today"};
  const catalog = card => ({items:[card], byId:new Map([[card.id,card]])});
  const recipe = {item,cardId:item.id, options:{choice:"auto",audioLanguage:"ta",format:"mkv",start:2}};
  const locked = {id:"v-1-720-2000000",height:720,width:1280};
  const next = renewedRecipe(recipe,catalog(fresh),locked);
  assert.equal(next.item.url,fresh.url);
  assert.deepEqual(next.options,{...recipe.options,choice:locked.id});
  const duplicateFrames = {items:[item,fresh],byId:new Map([[item.id,item],[fresh.id,fresh]])};
  assert.equal(renewedRecipe(recipe,duplicateFrames,locked,new Set([fresh.url])).item.url,fresh.url);
  assert.deepEqual(next.lockedQuality,locked);
  assert.throws(() => renewedRecipe(recipe,catalog({...fresh,url:fresh.url.replace("episode=1","episode=2")})),/no longer/);
  const file = {id:"instagram/asset/1",kind:"file",url:"https://cdn.example/high.mp4",height:720,instagramId:"instagram/asset/1"};
  const low = {id:"low",kind:"file",url:"https://cdn.example/low.mp4",height:360};
  const selected = {...recipe,item:low,cardId:file.id,routeId:"low"};
  assert.throws(() => renewedRecipe(selected,catalog({...file,renditions:[]})),/rendition/);
  assert.throws(() => renewedRecipe(selected,catalog({...file,renditions:[{...low,url:low.url+"?new",height:720}]})),/quality/);
  assert.equal(renewedRecipe(selected,catalog({...file,renditions:[{...low,url:low.url+"?new"}]})).item.height,360);
});

test("empty explanations use only observed frame facts and actual media fragments", () => {
  assert.deepEqual(scanFacts({player:true,temporary:"true",url:"private"}),{player:true,started:false,temporary:false,protected:false,fragments:false});
  const title = (facts, extra) => explainEmpty({scanFrames:{0:scanFacts(facts)},...extra})[0];
  assert.match(title({player:true}),/Waiting for playback/);
  assert.match(title({player:true,started:true}),/Playback detected/);
  assert.match(title({temporary:true}),/temporary/);
  assert.match(title({protected:true},{fragments:true}),/Protected/);
  assert.match(title({},{fragments:true}),/fragments/);
  assert.match(explainEmpty({scanUnavailable:true})[0],/scanned/);
  assert.ok(isMediaFragment("https://cdn.example/seg-001.m4s"));
  assert.equal(isMediaFragment("https://cdn.example/keys/a.key"),false);
  assert.equal(isMediaFragment("https://cdn.example/full.mp4"),false);
});

test("cached ranges revalidate strong ETags on renewed URLs and never reuse unconfirmed bytes", async t => {
  const files = new Map();
  const dir = {async getFileHandle(key,{create} = {}) {
    if (!create && !files.has(key)) throw new Error("missing");
    return {getFile:async () => files.get(key), async createWritable() {
      const chunks = [];
      return {write:async v=>chunks.push(v), close:async()=>files.set(key,new Blob(chunks)),abort:async()=>{}};
    }};
  },removeEntry:async key=>files.delete(key)};
  Object.defineProperty(navigator,"storage",{configurable:true,value:{getDirectory:async()=>({getDirectoryHandle:async()=>dir})}});
  t.after(()=>delete navigator.storage);
  const cache = createCheckpoint("test");
  const received = [];
  const url = "https://cdn.example/part.ts?episode=1&Signature=";
  let body = "abc", tag = '"first"';
  const fetchMedia = async (url, init) => {
    const headers = new Headers(init.headers);
    received.push([url, headers.get("If-None-Match"), headers.get("Range")]);
    if (headers.get("If-None-Match") === tag) return new Response(null,{status:304,headers:{etag:tag}});
    return new Response(body,{status:206,headers:{etag:tag,"content-range":"bytes 0-2/6"}});
  };
  const read = async (manifest, signature, range="bytes=0-2") => {
    const wrapped = await cache.wrap(fetchMedia,manifest);
    return (await wrapped(url+signature,{headers:{Range:range}})).text();
  };
  assert.equal(await read("manifest 1","old"),"abc");
  assert.equal(await read("manifest 1","old"),"abc");
  assert.equal(received.length,1);
  assert.equal(await read("manifest 2","new"),"abc");
  assert.deepEqual(received.at(-1),[url+"new",'"first"',"bytes=0-2"]);
  tag='"next"'; body="def";
  assert.equal(await read("manifest 3","newest"),"def");
  assert.equal(received.at(-1)[1],'"first"');
  await read("manifest 4","other","bytes=3-5");
  assert.equal(received.at(-1)[1],null);
  await cache.stop();
});
