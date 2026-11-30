import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";
import {importPlaylist} from "../extension/playlist.js";
import {youtubePlaylistEntries, youtubePlaylistId} from "../extension/youtube-playlist.js";

const listId = "PLexample123", other = "PLelsewhere", first = "abcdefghijk", second = "ABCDEFGHIJK";
const url = "https://www.youtube.com/playlist?list=" + listId;
function lockup(videoId, title, index, playlistId = listId) {
  return {lockupViewModel:{contentType:"LOCKUP_CONTENT_TYPE_VIDEO",contentId:videoId,
    metadata:{lockupMetadataViewModel:{title:{content:title}}},
    rendererContext:{commandContext:{onTap:{innertubeCommand:{watchEndpoint:{playlistId,videoId,index}}}}}}};
}
function browse(rows) {
  return {contents:{twoColumnBrowseResultsRenderer:{tabs:[{tabRenderer:{selected:true,
    content:{sectionListRenderer:{targetId:"VL" + listId, contents:[{itemSectionRenderer:{contents:rows}}]}}}}]}}};
}
test("YouTube playlist imports expand a shared watch link into ordered unique titles, excluding other lists and cards", async () => {
  const entries = [lockup(second,"Second",1), lockup(first,'First { "video" }',0), lockup(first,"Duplicate",2),
    lockup("ignored0000","Other list",1,other), {videoRenderer:{videoId:"suggested00"}},
    {lockupViewModel:{contentId:"channel0000",contentType:"LOCKUP_CONTENT_TYPE_CHANNEL"}},
    {continuationItemRenderer:{}}];
  const html = "<script>window[\"ytInitialData\"] = " + JSON.stringify(browse(entries)) + ";</script>";
  const fetchMedia = async (target, options) => {
    assert.equal(target,url); assert.ok(options.signal); return new Response(html);
  };
  for (const link of [url,"https://m.youtube.com/watch?v="+second+"&list="+listId,"https://youtu.be/"+first+"?list="+listId]) {
    const result = await importPlaylist(link,fetchMedia);
    assert.deepEqual(result.entries.map(e => [e.title,e.url]), [
      ['First { "video" }',"https://www.youtube.com/watch?v="+first],["Second","https://www.youtube.com/watch?v="+second]]);
    assert.equal(result.partial,true);
  }
  for (const link of ["https://youtube.com.example/playlist?list="+listId,"https://www.youtube.com/results?list="+listId,
    "https://user@www.youtube.com/playlist?list="+listId,"https://www.youtube.com/playlist?list=bad/id"]) assert.equal(youtubePlaylistId(link),"");
});

test("legacy playlist and watch panel metadata preserve unavailable rows and mark a partial watch panel", async () => {
  const removed = {playlistVideoRenderer:{videoId:first,title:{simpleText:"Private video"},isPlayable:false}};
  const available = {playlistVideoRenderer:{videoId:second,title:{runs:[{text:"Part "},{text:"two"}]},navigationEndpoint:{watchEndpoint:{videoId:second,playlistId:listId,index:1}}}};
  const result = youtubePlaylistEntries(listId,browse([{playlistVideoListRenderer:{playlistId:listId,contents:[removed,available]}}]));
  assert.deepEqual(result.entries.map(e=>[e.title,!!e.unavailable]),[["Private video",true],["Part two",false]]);
  assert.equal(result.partial,false);
  const panel = {contents:{twoColumnWatchNextResults:{playlist:{playlist:{playlistId:listId,totalVideos:6,contents:[
    {playlistPanelVideoRenderer:available.playlistVideoRenderer}]}}}}};
  assert.equal(youtubePlaylistEntries(listId,panel).partial,true);
  assert.equal(youtubePlaylistEntries(other,panel).entries.length,0);
  const denied = {alerts:[{alertRenderer:{type:"ERROR",text:{simpleText:"This playlist is private."}}}]};
  await assert.rejects(importPlaylist(url,async()=>new Response("var ytInitialData = "+JSON.stringify(denied))),/private/);
});

test("the playback recorder declines a protected media element before requesting any capture tracks", async () => {
  const script = await readFile(new URL("../extension/watch-player.js",import.meta.url),"utf8");
  let connected, begin, captured = 0, complete;
  const result = new Promise(resolve => { complete = resolve; });
  const api = {runtime:{id:"test", onConnect:{addListener:fn=>{connected=fn;},removeListener(){}}}};
  const port = {name:"reelcatch-record-watch",sender:{id:"test"},onDisconnect:{addListener(){}},
    onMessage:{addListener:fn=>{begin=fn;}},postMessage:complete};
  const video = {mediaKeys:{},pause(){},captureStream(){captured++;}};
  runInNewContext(script,{chrome:api,location:new URL("https://www.youtube.com/watch?v="+first),URL,AbortController,setTimeout,
    document:{querySelector:()=>({querySelector:()=>video})}});
  connected(port); begin({videoId:first,duration:180});
  assert.match((await result).error,/protected playback/); assert.equal(captured,0);
});

test("playback waits through a pre-roll and reports YouTube's player error without saving the advertisement", async () => {
  const script = await readFile(new URL("../extension/watch-player.js",import.meta.url),"utf8");
  const messages = [];
  let connected, begin, tick, failed = false;
  const api = {runtime:{id:"test",onConnect:{addListener:fn=>{connected=fn;},removeListener(){}}}};
  const video = {readyState:4,videoWidth:854,currentTime:2,duration:30,pause(){},captureStream(){assert.fail("Advertisement captured");}};
  const player = {matches:()=>true,querySelector:selector=>selector.startsWith("video") ? video :
    failed ? {getBoundingClientRect:()=>({height:30}),innerText:"Something went wrong. Refresh or try again later.\nLearn more"} : null};
  const done = new Promise(resolve => {
    const port = {name:"reelcatch-record-watch",sender:{id:"test"},onDisconnect:{addListener(){}},
      onMessage:{addListener:fn=>{begin=fn;}},postMessage:m=>{messages.push(m);if(m.error)resolve();}};
    runInNewContext(script,{chrome:api,location:new URL("https://www.youtube.com/watch?v="+first),URL,AbortController,
      setTimeout:fn=>{tick=fn;},document:{querySelector:()=>player}});
    connected(port); begin({videoId:first,duration:182});
  });
  assert.equal(messages[0].waiting,"advertisement");
  failed = true; tick(); await done;
  assert.match(messages.at(-1).error,/Refresh or try again later/);
  assert.equal(messages.some(m=>m.packet || m.done),false);
});
