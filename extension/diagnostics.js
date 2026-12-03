// Store observations per frame so removing a player or navigating clears its explanation.
export function scanFacts(value = {}) {
  const facts = Object.fromEntries(["player", "started", "temporary", "protected", "fragments"].map(key => [key, value[key] === true]));
  // The frame's largest player, which the panel uses to show the video that a person watches.
  const seen = value.watching;
  if (seen && typeof seen === "object") {
    const number = n => Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    facts.watching = {src:typeof seen.src === "string" && seen.src.length <= 8192 && /^https?:\/\//i.test(seen.src) ? seen.src : "",
      stream:seen.stream === true, inUse:seen.inUse === true, started:seen.started === true, area:number(seen.area), duration:number(seen.duration)};
  }
  return facts;
}

export function explainEmpty(state = {}) {
  const frames = Object.values(state.scanFrames || {});
  const saw = key => frames.some(frame => frame[key]);
  if (saw("protected")) return ["Protected playback detected", "A player on this page is using protected playback."];
  if (state.fragments || saw("fragments")) return ["Only stream fragments detected", "The site sent pieces of a video. Play it and scan again to look for the playlist that joins them."];
  if (saw("temporary")) return ["The player uses a temporary source", "The browser has a player, but ReelCatch hasn’t seen its media file or playlist. Start playback and scan again."];
  if (saw("started")) return ["Playback detected", "The player started, but a downloadable source hasn’t appeared. Scan again while it plays."];
  if (saw("player")) return ["Waiting for playback", "Press play on the video so ReelCatch can detect its file or playlist."];
  if (state.scanUnavailable) return ["This page couldn’t be scanned", "Check ReelCatch’s site access in your browser, then reload the page and scan again."];
  if (frames.length) return ["No player found yet", "Scroll to the video or open its player, then scan again."];
  return ["Looking for media", "Open the video player or scan this page again."];
}
