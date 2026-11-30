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
  const source = item.kind === "dash" && item.inlineDash
    ? "data:application/dash+xml," + encodeURIComponent(item.inlineDash) : item.url;
  signal.addEventListener("abort", () => {
    media.pause();
    if (player) player.destroy().catch(() => {});
    else { media.removeAttribute("src"); media.load(); }
  }, {once: true});
  if (item.kind === "file") {
    media.src = source;
    return;
  }
  const shaka = await adaptiveLibrary();
  signal.throwIfAborted();
  const mime = item.kind === "hls" ? "application/x-mpegurl" : "application/dash+xml";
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
    if (urls.some(u => !(item.inlineDash && type === types.MANIFEST && u.href === source) &&
        (!["http:", "https:"].includes(u.protocol) || u.username || u.password))) throw new Error("Unsupported preview address.");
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
