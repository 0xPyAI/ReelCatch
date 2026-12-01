import {itemRequest} from "./media-request.js";

let library;
async function adaptiveLibrary() {
  library ??= import("./vendor/shaka-player.js").then(() => {
    const shaka = globalThis.shaka;
    shaka.polyfill.installAll();
    return shaka;
  });
  return library;
}

// The owner aborts this signal when a tile leaves view or the user changes media.
export async function attachPreview(media, item, signal) {
  signal.throwIfAborted();
  let player;
  let source = item.url;
  signal.addEventListener("abort", () => {
    media.pause();
    if (player) player.destroy().catch(() => {});
    else { media.removeAttribute("src"); media.load(); }
  }, {once: true});
  if (item.kind === "file") {
    media.src = source;
    return;
  }
  const mime = item.kind === "hls" ? "application/x-mpegurl" : "application/dash+xml";
  let manifest = item.kind === "hls" ? item.inlineHls : item.inlineDash;
  const fetchMedia = itemRequest(item,item.previewOrigin);
  if (item.previewChoice && !["auto","source"].includes(item.previewChoice)) {
    if (item.kind === "hls") {
      const {hlsPreviewSource} = await import("./hls.js");
      const selected = await hlsPreviewSource(source,item.previewChoice,item.previewAudioLanguage,signal,fetchMedia);
      manifest = selected.manifest;
      if (selected.url) source = selected.url;
    } else {
      const {dashPreviewManifest} = await import("./dash.js");
      manifest = await dashPreviewManifest(source,item.previewChoice,item.previewAudioLanguage,signal,fetchMedia);
    }
  }
  const local = new Map((item.inlineHlsChildren || []).map(child => [child.url,child.body]));
  manifest ||= local.get(source);
  const dataUrl = text => "data:" + mime + "," + encodeURIComponent(text);
  if (manifest) source = dataUrl(manifest);
  const shaka = await adaptiveLibrary();
  signal.throwIfAborted();
  if (!shaka.Player.isBrowserSupported()) {
    if (!media.canPlayType(mime)) throw new Error("This stream cannot be previewed here.");
    media.src = source;
    return;
  }
  player = new shaka.Player();
  player.configure({
    manifest: {disableText: true, disableThumbnails: true, retryParameters: {maxAttempts: 1}},
    streaming: {bufferingGoal: 3, rebufferingGoal: 0.5, bufferBehind: 3, retryParameters: {maxAttempts: 2}},
    abr: {defaultBandwidthEstimate: 400000, restrictToElementSize: true}
  });
  const types = shaka.net.NetworkingEngine.RequestType;
  player.getNetworkingEngine().registerRequestFilter((type, request) => {
    if (type === types.LICENSE || type === types.SERVER_CERTIFICATE) throw new Error("A protected stream has no preview.");
    const urls = request.uris.map(value => new URL(value));
    if (urls.some(u => !(manifest && type === types.MANIFEST && u.href === source) &&
        (!["http:", "https:"].includes(u.protocol) || u.username || u.password))) throw new Error("Unsupported preview address.");
    if (type === types.MANIFEST && local.size) request.uris = request.uris.map(value => local.has(value) ? dataUrl(local.get(value)) : value);
    request.allowCrossSiteCredentials = false;
  });
  player.addEventListener("error", event => {
    if (!signal.aborted && event.detail?.severity === shaka.util.Error.Severity.CRITICAL) media.dispatchEvent(new Event("error"));
  });
  await player.attach(media);
  signal.throwIfAborted();
  await player.load(source, null, mime);
  signal.throwIfAborted();
}
