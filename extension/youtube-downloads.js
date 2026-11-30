import {youtubeMediaSource} from "./youtube.js";

const host = "org.reelcatch.youtube";

export function resolvedYoutubeItem(data, videoId) {
  if (data?.error) throw new Error(data.error);
  if (data?.id !== videoId) throw new Error("The helper returned a different YouTube video.");
  const item = {youtubeId:videoId, youtubeResolved:true, title:data.title, duration:data.duration, originalLanguage:data.language};
  if (Array.isArray(data.extra) && Array.isArray(data.primaryHeights)) {
    item.youtubeExtra = data.extra.filter(q => {
      const source = youtubeMediaSource(q?.url);
      return source?.kind === "hls" && source.master && Number.isInteger(q.height) && q.height > 0 && Number.isInteger(q.width) && q.width > 0;
    });
    item.youtubeHeights = data.primaryHeights.filter(h => Number.isInteger(h) && h > 0);
  }
  const source = youtubeMediaSource(data.master);
  if (source?.kind === "hls" && source.master && data.master.startsWith("https://")) {
    return {...item, url:data.master, kind:"hls", ext:"m3u8", mediaType:"stream"};
  }
  if (typeof data.dash === "string" && data.dash.startsWith("<MPD ") && data.dash.length <= 960000) {
    return {...item, url:"https://www.youtube.com/watch?v=" + videoId, inlineDash:data.dash, kind:"dash", ext:"mpd", mediaType:"stream"};
  }
  throw new Error("YouTube returned no downloadable qualities.");
}

// Native messaging resolves the first-party addresses. The browser download engine transfers and combines the tracks.
export function youtubeDownloadResolver(api) {
  const pending = new Map();
  return function resolve(videoId) {
    if (!/^[\w-]{11}$/.test(videoId)) return Promise.reject(new Error("Invalid YouTube video ID."));
    if (!pending.has(videoId)) {
      const request = api.runtime.sendNativeMessage(host, {videoId}).then(data => resolvedYoutubeItem(data, videoId))
        .finally(() => pending.delete(videoId));
      pending.set(videoId, request);
    }
    return pending.get(videoId);
  };
}
