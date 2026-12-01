import assert from "node:assert/strict";
import {test} from "node:test";
import {publishedVimeoMedia, vimeoPlayerId} from "../extension/vimeo.js";

const id = "76979871", hls = "https://vod-adaptive-ak.vimeocdn.com/film/playlist.m3u8?series=one";
const mirror = "https://skyfire.vimeocdn.com/film/playlist.m3u8?series=two";
const dash = "https://vod-adaptive-ak.vimeocdn.com/film/playlist.mpd";
const mp4 = "https://vod-progressive.akamaized.net/film/720.mp4";
const config = {video:{id:Number(id), title:"Example clip", duration:32, thumbnail_url:"https://i.vimeocdn.com/video/cover.jpg"},
  request:{files:{hls:{default_cdn:"chosen",cdns:{mirror:{url:mirror},chosen:{url:hls}}},
    dash:{default_cdn:"chosen",cdns:{chosen:{url:dash}}},progressive:[{url:mp4,mime:"video/mp4",width:1280,height:720}]},
  text_tracks:[{kind:"subtitles",lang:"de",label:"Deutsch",url:"https://captions.cloud.vimeo.com/film.vtt"}]}};

test("a Vimeo player exposes its selected CDN, alternative formats, artwork and captions before playback", () => {
  const item = publishedVimeoMedia(id,config);
  assert.equal(item.url,hls);
  assert.deepEqual(item.alternatives.map(s => s.url),[hls,dash,mp4]);
  assert.deepEqual(item.sourceAliases,[mirror]);
  assert.equal(item.alternatives[2].height,720);
  assert.equal(item.title,"Example clip"); assert.equal(item.duration,32);
  assert.equal(item.captions[0].language,"de"); assert.equal(item.poster,config.video.thumbnail_url);
  assert.equal(publishedVimeoMedia("1",config),null);
  assert.equal(publishedVimeoMedia(id,{...config,video:{...config.video,drm:true}}),null);
});

test("only the actual player frame and supported published media URLs are eligible", () => {
  assert.equal(vimeoPlayerId("https://player.vimeo.com/video/"+id+"?autoplay=1"),id);
  for (const url of ["https://player.vimeo.com.evil.test/video/"+id,"https://x@player.vimeo.com/video/"+id,"https://vimeo.com/"+id]) assert.equal(vimeoPlayerId(url),"");
  const files = {dash:{cdns:{first:{url:"https://skyfire.vimeocdn.com/film/master.json"}}},
    progressive:[{url:"https://other.test/file.mp4",mime:"video/mp4"},{url:mp4,mime:"video/mp4",height:720}]};
  const item = publishedVimeoMedia(id,{video:config.video,request:{files}});
  assert.equal(item.url,mp4); assert.equal(item.alternatives.length,1);
});
