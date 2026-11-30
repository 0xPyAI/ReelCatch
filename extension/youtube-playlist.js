export function youtubePlaylistId(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return "";
    const supported = /^(?:(?:www|m|music)\.)?youtube\.com$/i.test(url.hostname)
      ? /^\/(?:playlist|watch)\/?$/.test(url.pathname) || /^\/shorts\/[\w-]{11}\/?$/.test(url.pathname)
      : url.hostname === "youtu.be" && /^\/[\w-]{11}\/?$/.test(url.pathname);
    const id = url.searchParams.get("list") || "";
    return supported && /^[\w-]{2,150}$/.test(id) ? id : "";
  } catch { return ""; }
}

// Also runs in the tab's main world. Only read the requested list and title-bearing video rows.
export function youtubePlaylistEntries(listId, supplied) {
  const live = supplied === undefined;
  const data = live ? window.ytInitialData : supplied;
  const videos = new Map();
  const text = value => typeof value === "string" ? value : value?.simpleText || value?.content || value?.runs?.map(r => r.text).join("") || "";
  let continuation = false, total = 0;
  function add(id, name, index, unavailable) {
    if (!/^[\w-]{11}$/.test(id || "")) return;
    const title = text(name).trim().slice(0,300);
    const previous = videos.get(id);
    if (previous) {
      if (!previous.title && title) previous.title = title;
      return;
    }
    videos.set(id, {url:"https://www.youtube.com/watch?v=" + id, kind:"watch", title,
      index:Number.isInteger(index) && index >= 0 ? index : videos.size,
      ...(unavailable ? {unavailable:true} : {})});
  }
  function visit(node, member = false) {
    if (!node || typeof node !== "object") return;
    if (node.continuationItemRenderer) { if (member) continuation = true; return; }
    const row = node.playlistVideoRenderer || node.playlistPanelVideoRenderer || node.lockupViewModel;
    if (row) {
      if (row.contentType && row.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") return;
      const tap = row.rendererContext?.commandContext?.onTap;
      const endpoint = row.navigationEndpoint?.watchEndpoint || tap?.innertubeCommand?.watchEndpoint;
      if (endpoint?.playlistId ? endpoint.playlistId !== listId : !member) return;
      const id = row.videoId || row.contentId;
      if (endpoint?.videoId && id !== endpoint.videoId) return;
      const title = row.title || row.metadata?.lockupMetadataViewModel?.title;
      const unavailable = row.isPlayable === false || (!endpoint && /^\[(?:private|deleted) video\]$/i.test(text(title)));
      add(id, title, endpoint?.index, unavailable);
      return;
    }
    for (const name of ["sectionListRenderer","itemSectionRenderer","playlistVideoListRenderer","richGridRenderer","richItemRenderer"]) {
      if (!node[name]) continue;
      const section = node[name], target = section.playlistId || section.targetId;
      if (section.playlistId && section.playlistId !== listId) return;
      const belongs = member || target === listId || target === "VL" + listId;
      for (const child of section.contents || [section.content]) visit(child, belongs);
    }
  }
  const contents = data?.contents;
  const browse = contents?.twoColumnBrowseResultsRenderer || contents?.singleColumnBrowseResultsRenderer;
  const header = data?.header?.playlistHeaderRenderer;
  for (const {tabRenderer:tab} of browse?.tabs || []) {
    if (tab?.content && tab.selected !== false) visit(tab.content, header?.playlistId === listId ||
      tab.endpoint?.browseEndpoint?.browseId === "VL" + listId);
  }
  const panel = contents?.twoColumnWatchNextResults?.playlist?.playlist;
  if (panel?.playlistId === listId) {
    total = Number(panel.totalVideos) || 0;
    if (!total) continuation = true;
    for (const item of panel.contents || []) visit(item, true);
  }
  if (live && new URL(location.href).searchParams.get("list") === listId) {
    const initialCount = videos.size;
    let lastList;
    const rows = "yt-lockup-view-model,ytd-playlist-video-renderer,ytm-playlist-video-renderer,ytd-playlist-panel-video-renderer,ytm-playlist-panel-video-renderer";
    for (const row of document.querySelectorAll(rows)) {
      if (row.closest("[hidden]")) continue;
      const label = row.querySelector("h3 a[href],a#video-title,#video-title,.media-item-headline");
      if (!label) continue;
      const link = label.closest("a[href]") || row.querySelector('a[href*="watch?"]');
      if (!link) continue;
      let url;
      try { url = new URL(link.href, location.href); } catch { continue; }
      const id = url.searchParams.get("v");
      if (!/^(?:(?:www|m|music)\.)?youtube\.com$/i.test(url.hostname) || url.pathname !== "/watch" || url.searchParams.get("list") !== listId) continue;
      const pos = Number(url.searchParams.get("index"));
      add(id, label.getAttribute("title") || label.textContent, pos > 0 ? pos - 1 : undefined);
      lastList = row.closest("ytd-playlist-video-list-renderer,ytd-item-section-renderer") || lastList;
    }
    if (videos.size > initialCount && lastList && !lastList.querySelector("ytd-continuation-item-renderer")) continuation = false;
  }
  const entries = [...videos.values()].sort((a,b) => a.index - b.index).map(({index, ...entry}) => entry);
  const error = (data?.alerts || []).map(a => a.alertRenderer).find(a => a?.type === "ERROR");
  return {entries, partial:total ? entries.length < total : continuation, error:text(error?.text)};
}
