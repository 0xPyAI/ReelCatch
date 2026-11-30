const $ = id => document.getElementById(id);
const clock = n => Math.floor(n / 60) + ":" + (n % 60).toFixed(2).padStart(5, "0");
const rounded = n => Math.round(n * 1000) / 1000;

export function createClipEditor(save) {
  let tile, timeline, duration = 0, saving = false;
  const list = $("highlight-list"), status = $("highlight-status");
  function ready() { return Number.isFinite(duration) && duration > 0; }
  function refresh() {
    if (!tile) return;
    const clips = tile.highlights, draft = tile.draft;
    $("mark-start").disabled = $("mark-end").disabled = !ready();
    $("mark-start").textContent = draft.start == null ? "Mark start" : "Start " + clock(draft.start);
    $("mark-end").textContent = draft.end == null ? "Mark end" : "End " + clock(draft.end);
    $("add-highlight").disabled = saving || !(draft.start != null && draft.end > draft.start);
    $("save-highlights").disabled = saving || !clips.length;
    $("save-highlights").textContent = saving ? "Queuing…" : "Download highlights" + (clips.length ? " (" + clips.length + ")" : "");
    list.replaceChildren();
    for (const [i, clip] of clips.entries()) {
      const row = document.createElement("li"), remove = document.createElement("button");
      remove.type = "button"; remove.className = "text-button"; remove.textContent = "Remove"; remove.disabled = saving;
      remove.setAttribute("aria-label", "Remove " + clip.name);
      remove.onclick = () => { clips.splice(i,1); refresh(); };
      row.append(document.createTextNode(clip.name + " · " + clock(clip.start) + "–" + clock(clip.end)), remove);
      list.append(row);
    }
  }
  $("highlight-name").oninput = () => { if (tile) tile.draft.name = $("highlight-name").value; };
  for (const [id, field] of [["mark-start","start"],["mark-end","end"]]) $(id).onclick = () => {
    const time = timeline?.();
    if (!ready() || !Number.isFinite(time)) return;
    tile.draft[field] = rounded(Math.max(0, Math.min(time, duration)));
    status.textContent = tile.draft.start != null && tile.draft.end != null && tile.draft.end <= tile.draft.start ? "Mark an end after the start." : "";
    refresh();
  };
  $("add-highlight").onclick = () => {
    if (!tile || $("add-highlight").disabled) return;
    const {start,end,name} = tile.draft;
    const number = (tile.highlightCount || 0) + 1;
    tile.highlightCount = number;
    tile.highlights.push({start,end,name:name?.trim() || "Highlight " + number});
    tile.draft = {}; $("highlight-name").value = ""; status.textContent = ""; refresh();
  };
  $("save-highlights").onclick = async () => {
    if (!tile || saving || !tile.highlights.length) return;
    const source = tile, clips = [...source.highlights];
    saving = true; refresh();
    try {
      await save(source, clips);
      source.highlights.splice(0, clips.length);
      if (tile === source) status.textContent = clips.length + (clips.length === 1 ? " highlight queued." : " highlights queued.");
    } catch (error) { if (tile === source) status.textContent = error.message; }
    finally { saving = false; refresh(); }
  };
  return {
    open(source, getTime) {
      tile = source; timeline = getTime; duration = 0;
      tile.highlights ||= []; tile.draft ||= {};
      $("highlight-name").value = tile.draft.name || "";
      $("highlight-tools").open = !!tile.highlights.length || tile.draft.start != null;
      status.textContent = "Waiting for the video duration."; refresh();
    },
    duration(value) {
      if (!tile || Object.is(duration,value)) return;
      duration = value; status.textContent = ready() ? "" : "Highlights need a video with a fixed duration."; refresh();
    },
    close() { tile = null; timeline = null; }
  };
}
