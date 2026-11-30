import {heights} from "./preferences.js";

export function setupPlaylist(send, getPrefs, showJobs, notify) {
  const $ = id => document.getElementById(id);
  const dialog = $("playlist-dialog"), entries = $("playlist-entries"), save = $("playlist-save");
  const status = $("playlist-status");
  let list = [], revision = 0, busy = false;
  for (const h of heights) $("playlist-quality").add(new Option(h ? h + "p or lower" : "Highest available", String(h)));
  const selected = () => Array.from(entries.querySelectorAll("input:checked"), el => Number(el.value));
  function update() {
    const count = selected().length;
    save.disabled = busy || !count; save.textContent = count ? "Download selected (" + count + ")" : "Download selected";
  }
  function display(next, previous) {
    list = Array.isArray(next) ? next : next.entries;
    if (previous && !list.some(e => previous.choices.has(e.url))) previous = undefined;
    entries.replaceChildren();
    for (const [i, entry] of list.entries()) {
      const label = document.createElement("label"), input = document.createElement("input");
      input.type = "checkbox"; input.value = String(i); input.disabled = !!entry.unavailable;
      input.checked = !input.disabled && (previous?.choices.get(entry.url) ?? previous?.all ?? true);
      label.className = "check";
      label.append(input, document.createTextNode((entry.title || new URL(entry.url).searchParams.get("v") || new URL(entry.url).pathname.split("/").pop() || entry.url) + (entry.unavailable ? " (unavailable)" : "")));
      entries.append(label);
    }
    $("playlist-fallback-label").hidden = !list.some(e => e.kind === "watch");
    $("playlist-record-help").hidden = $("playlist-fallback-label").hidden || $("playlist-fallback").value !== "record";
    status.textContent = list.length ? list.length + (list.length === 1 ? " entry" : " entries") +
      (next.partial ? " loaded. Open the playlist in YouTube, scroll to load more videos, then choose Read current page." : " loaded.") : "No entries on this page. Paste a playlist above.";
    update();
  }
  async function load(fromPage) {
    const choices = new Map(Array.from(entries.querySelectorAll("input:enabled"), el => [list[Number(el.value)].url, el.checked]));
    const previous = fromPage && list.length ? {choices, all:[...choices.values()].every(Boolean)} : undefined;
    const seq = ++revision; busy = true; display([]); status.textContent = "Reading entries…";
    try {
      const next = fromPage ? await send("PLAYLIST_ENTRIES") : await send("IMPORT_PLAYLIST", {value:$("playlist-url").value});
      if (seq === revision) display(next, previous);
    } catch (error) { if (seq === revision) status.textContent = error.message; }
    finally { if (seq === revision) { busy = false; update(); } }
  }
  function open(value = "") {
    display([]);
    $("playlist-url").value = value; $("playlist-quality").value = getPrefs().qualityHeight;
    $("playlist-skip").checked = true; $("playlist-fallback").value = "player";
    dialog.showModal(); return load(!value);
  }
  $("playlist").onclick = () => open();
  dialog.onclose = () => { revision++; busy = false; };
  $("playlist-import").onclick = () => load(false);
  $("playlist-current").onclick = () => load(true);
  $("playlist-fallback").onchange = () => { $("playlist-record-help").hidden = $("playlist-fallback").value !== "record"; };
  entries.onchange = update;
  for (const id of ["playlist-all","playlist-none"]) $(id).onclick = () => {
    for (const input of entries.querySelectorAll("input:enabled")) input.checked = id === "playlist-all";
    update();
  };
  $("playlist-form").onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const seq = ++revision, indices = selected();
    busy = true; update(); $("playlist-current").disabled = $("playlist-import").disabled = true;
    status.textContent = "Adding selected entries…";
    try {
      const fallback = $("playlist-fallback").value;
      const result = await send("QUEUE_PLAYLIST", {entries:indices.map(i => list[i]), height:Number($("playlist-quality").value), skipSaved:$("playlist-skip").checked,
        readPlayer:fallback !== "link", recordPlayback:fallback === "record"});
      if (seq !== revision) return;
      const note = [result.queued + " queued", result.skipped && result.skipped + " already saved", result.active && result.active + " already queued"].filter(Boolean).join(" · ");
      if (!result.errors.length) { dialog.close(); showJobs(); notify(note); return; }
      const errors = new Map(result.errors.map(e => [indices[e.index], e.message]));
      for (const input of entries.querySelectorAll("input")) {
        const i = Number(input.value);
        input.checked = errors.has(i);
        input.parentElement.querySelector("small")?.remove();
        if (errors.has(i)) {
          const message = document.createElement("small"); message.textContent = errors.get(i);
          input.parentElement.append(message);
        }
      }
      status.textContent = note + " · " + errors.size + " unavailable";
    } catch (error) { if (seq === revision) status.textContent = error.message; }
    finally { $("playlist-current").disabled = $("playlist-import").disabled = false; if (seq === revision) { busy = false; update(); } }
  };
  return {open, close() { if (dialog.open) dialog.close(); }};
}
