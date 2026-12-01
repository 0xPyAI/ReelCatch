import assert from "node:assert/strict";
import {test} from "node:test";
import {availableQualities, downloadSource, mediaCatalog, previewSources} from "../extension/catalog.js";

const page = "https://publisher.example/lesson", cdn = "https://cdn.example/";
const media = (id, path, kind = "hls", frame = "doc") => ({id, url:cdn + path, kind, frame});
const build = rows => mediaCatalog(rows, page, "doc");

test("nested masters and current player mirrors resolve to one card in any observation order", () => {
  const master = media("player", "main.m3u8");
  const dash = media("dash", "main.mpd", "dash"), file = media("file", "film.mp4", "file");
  const mirror = media("mirror", "mirror.m3u8"), mid = media("middle", "720/index.m3u8");
  const leaf = media("leaf", "720/video.m3u8", "hls", "frame-0");
  const otherFrame = media("other-frame", "720/video.m3u8", "hls", "second-embed");
  master.vimeoId = "45";
  master.sourceAliases = [mirror.url];
  master.declaredSources = [master, {...dash}, {...file, height:720, ext:"mp4"}];
  mirror.manifestChildren = [mid.url];
  mid.manifestChildren = [leaf.url];
  // The same leaf was also explicitly declared by the primary playlist.
  master.manifestChildren = [leaf.url];
  const raw = [master, dash, file, mirror, mid, leaf, otherFrame];
  for (const rows of [raw, [...raw].reverse(), [leaf, otherFrame, dash, mirror, mid, file, master]]) {
    const {items,byId} = build(rows);
    assert.equal(items.length, 2);
    const card = byId.get("player");
    for (const id of ["dash","file","mirror","middle","leaf"]) assert.equal(byId.get(id), card);
    assert.equal(byId.get("other-frame"), otherFrame);
    assert.deepEqual(new Set(card.renditions.map(r => r.url)), new Set([dash.url,file.url]));
    assert.equal(availableQualities(card).length, 2);
    assert.equal(previewSources(card).some(r => r.url === mirror.url), false);
    assert.equal(downloadSource(card, {choice:"observed/file"}).item.url, file.url);
  }
});

test("members reported later by an inspected child follow that child and disappear when its list changes", () => {
  const a = media("root","root.m3u8"), b = media("selected","selected.m3u8");
  const old = media("old","track.m3u8?version=1"), current = media("new","track.m3u8?version=2");
  a.manifestChildren = [b.url];
  const rows = [old, b, a, current];
  assert.deepEqual(new Set(build(rows).items.map(i => i.id)), new Set(["root","old","new"]));
  b.manifestChildren = [old.url];
  assert.equal(build(rows).byId.get("old").id, "root");
  b.manifestChildren = [current.url];
  const updated = build(rows);
  assert.equal(updated.byId.get("new").id, "root");
  assert.equal(updated.byId.get("old").id, "old");
  const retired = {...a, manifestChildren:[], sourceAliases:[b.url]};
  assert.equal(build([retired,b,current]).byId.get("new").id, "root");
  assert.equal(build([{...retired, sourceAliases:[]},b,current]).byId.get("new").id, "selected");
});

test("conflicting owners, independent player identities and cycles cannot absorb a separate media card", () => {
  const a = media("a","first.m3u8"), b = media("b","second.m3u8"), shared = media("shared","common.m3u8"), child = media("child","child.m3u8");
  a.vimeoId = "101"; b.vimeoId = "202";
  a.sourceAliases = [shared.url, b.url];
  b.manifestChildren = [shared.url];
  shared.manifestChildren = [child.url];
  for (const rows of [[a,b,shared,child], [child,shared,b,a]]) {
    const {byId,items} = build(rows);
    assert.equal(items.length, 3);
    assert.equal(byId.get("a").id, "a");
    assert.equal(byId.get("b").id, "b");
    assert.equal(byId.get("shared").id, "shared");
    assert.equal(byId.get("child").id, "shared");
  }
  const one = media("one","loop-a.m3u8"), two = media("two","loop-b.m3u8");
  one.manifestChildren = [one.url,two.url];
  two.manifestChildren = [one.url,child.url];
  for (const rows of [[one,two,child],[child,two,one]]) {
    const {byId} = build(rows);
    for (const i of rows) assert.equal(byId.get(i.id).id, i.id);
  }
});

test("a publisher's explicit complete mirror list survives a reordering of the same player's file sources", () => {
  const cdn = "https://cdn.media.ccc.de/events/sps26/";
  const mirror = "https://us.mirror.ionos.com/projects/media.ccc.de//events/sps26/";
  const paths = ["h264-hd/import-110881-eng-Closing_-_Day_2_hd.mp4","h264-sd/import-110881-eng-Closing_-_Day_2_sd.mp4",
    "webm-sd/import-110881-eng-Closing_-_Day_2_webm-sd.webm"];
  const source = (url,id,height) => ({kind:"file",frame:"doc",url,id,height});
  const originals = paths.map((part,i) => source(cdn+part,"canonical-"+i,i ? 576 : 1080));
  const mirrors = paths.map((part,i) => source(mirror+part,"mirror-"+i));
  const native = {...originals[0],id:"native",siteMediaId:"ccc/18165",declaredSources:originals,sourceAliases:mirrors.map(m => m.url)};
  const [high,low,webm] = mirrors;
  high.declaredSources = mirrors;
  low.declaredSources = [low,high,webm];
  const embed = {...low,id:"other-frame",frame:"another-document"};
  const rows = [high,low,webm,native,...originals.slice(1),embed];
  for (const order of [rows,[...rows].reverse()]) {
    const {items,byId} = build(order);
    assert.deepEqual(new Set(items.map(s => s.id)),new Set(["native","other-frame"]));
    for (const member of [high,low,webm,...originals.slice(1)]) assert.equal(byId.get(member.id),byId.get("native"));
    assert.deepEqual(byId.get("native").renditions.map(s => s.url), originals.map(s => s.url));
    assert.equal(byId.get("other-frame").id,"other-frame");
  }
  assert.equal(build(rows.filter(r => r !== native)).byId.get(high.id).id,high.id);
  const rival = {...native,id:"other-clip",siteMediaId:"ccc/other",sourceAliases:[high.url,low.url]};
  const ambiguous = build([...rows,rival]);
  assert.equal(ambiguous.byId.get(high.id).id,high.id);
  assert.equal(ambiguous.byId.get(low.id).id,low.id);
  assert.equal(ambiguous.byId.get("other-clip").id,"other-clip");
});

test("one shared encoding between otherwise independent direct file lists keeps both players visible", () => {
  const shared = media("shared","common.mp4","file"), extra = media("extra","one.mp4","file");
  const solo = media("another","two.mp4","file");
  const a = {...extra,siteMediaId:"site/1",declaredSources:[extra,shared]};
  const b = {...shared,declaredSources:[shared,solo]};
  for (const rows of [[a,b,solo],[solo,b,a]]) {
    const {items,byId} = build(rows);
    assert.deepEqual(new Set(items.map(i => i.id)),new Set(["extra","shared"]));
    assert.equal(byId.get("another").id,"shared");
  }
});

const brightcove = "https://manifest.prod.boltdns.net/manifest/v1/hls/v4/clear/1234/";
const clip = "00000000-1111-2222-3333-444444444444";
const track = "55555555-6666-7777-8888-999999999999";
const masterPath = brightcove + clip + "/6s/master.m3u8";
const trackPath = brightcove + clip + "/" + track + "/6s/rendition.m3u8";

test("a published Brightcove master owns its observed clear rendition when only the signature rotates", () => {
  const list = trackPath + "?lang=en&fastly_token=list&role=main";
  const request = trackPath + "?fastly_token=player&lang=en&role=main";
  const audioPath = trackPath.replace(track, "aaaaaaaa-1111-2222-3333-444444444444");
  const master = {...media("master",""), url:masterPath+"?fastly_token=clip", title:"Film",
    manifestChildren:[list, audioPath+"?fastly_token=audio-list"]};
  const observed = {...media("video",""), url:request}, audio = {...media("audio",""),url:audioPath+"?fastly_token=player"};
  const foreign = {...observed,id:"embed",frame:"other-document"};
  const rows = [master, observed, audio, foreign];
  for (const order of [rows,[...rows].reverse()]) {
    const {items,byId} = build(order);
    assert.deepEqual(new Set(items.map(s => s.id)), new Set(["master","embed"]));
    assert.equal(byId.get("video"),byId.get("master"));
    assert.equal(byId.get("audio"),byId.get("master"));
    assert.equal(byId.get("master").url, masterPath+"?fastly_token=clip");
    assert.deepEqual(byId.get("master").manifestChildren, [list,audioPath+"?fastly_token=audio-list"]);
    assert.equal(observed.url,request);
  }
  assert.equal(build([{...master, manifestChildren:[]}, observed]).items.length,2);
});

test("Brightcove child ownership preserves clip, track, endpoint, HTTPS origin, and every other query field", () => {
  const listed = trackPath + "?fastly_token=old&lang=en";
  const seen = listed.replace("fastly_token=old","fastly_token=now");
  const unrelated = [
    [listed,seen.replace(clip,track)], [listed,seen.replace(track+"/6s",clip+"/6s")],
    [listed,seen.replace("lang=en","lang=de")], [listed,seen+"&edition=long"], [listed,seen+"&fastly_token=another"],
    [listed,seen.replace("fastly_token=now&","")], [listed,seen.replace("https:","http:")],
  ];
  for (const edit of [s => s.replace("manifest.prod.boltdns.net","elsewhere.example"), s => s.replace("/clear/","/private/"),
    s => s.replace("/rendition.m3u8","/different.m3u8"), s => s.replace("https:","http:")]) {
    unrelated.push([edit(listed),edit(seen)]);
  }
  for (const [declared, actual] of unrelated) {
    const master = {...media("m",""),url:masterPath,manifestChildren:[declared]};
    const child = {...media("c",""),url:actual};
    assert.equal(build([master,child]).items.length, 2, actual);
  }
  // A master outside this clear clip can still claim its exact declared URL.
  const otherMaster = {...media("m",""), url:masterPath.replace(clip,track), manifestChildren:[listed]};
  assert.equal(build([otherMaster, {...media("c",""), url:seen}]).items.length,2);
  assert.equal(build([otherMaster, {...media("c",""), url:listed}]).items.length,1);
});

test("independent Brightcove masters that claim the same rendition leave its owner ambiguous", () => {
  const first = {...media("a",""),url:masterPath+"?edition=one",manifestChildren:[trackPath+"?fastly_token=one"]};
  const second = {...media("b",""),url:masterPath+"?edition=two",manifestChildren:[trackPath+"?fastly_token=two"]};
  for (const token of ["one","two","rotated"]) {
    const child = {...media("child",""),url:trackPath+"?fastly_token="+token};
    const {items,byId} = build([second,child,first]);
    assert.equal(items.length,3);
    assert.equal(byId.get("child"), child);
  }
});
