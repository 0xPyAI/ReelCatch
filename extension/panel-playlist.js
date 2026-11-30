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
  function display(next) {
    list = next; entries.replaceChildren();
    for (const [i, entry] of list.entries()) {
      const label = document.createElement("label"), input = document.createElement("input");
      input.type = "checkbox"; input.value = String(i); input.checked = true;
      label.className = "check";
      label.append(input, document.createTextNode(entry.title || new URL(entry.url).pathname.split("/").pop() || entry.url));
      entries.append(label);
    }
    status.textContent = list.length ? "" : "No entries on this page. Paste a playlist above.";
    update();
  }
  async function load(fromPage) {
    const seq = ++revision; busy = true; display([]); status.textContent = "Reading entries…";
    try {
      const next = fromPage ? await send("PLAYLIST_ENTRIES") : await send("IMPORT_PLAYLIST", {value:$("playlist-url").value});
      if (seq === revision) display(next);
    } catch (error) { if (seq === revision) status.textContent = error.message; }
    finally { if (seq === revision) { busy = false; update(); } }
  }
  $("playlist").onclick = () => {
    $("playlist-url").value = ""; $("playlist-quality").value = getPrefs().qualityHeight;
    $("playlist-skip").checked = true; dialog.showModal(); void load(true);
  };
  dialog.onclose = () => { revision++; busy = false; };
  $("playlist-import").onclick = () => load(false);
  entries.onchange = update;
  for (const id of ["playlist-all","playlist-none"]) $(id).onclick = () => {
    for (const input of entries.querySelectorAll("input")) input.checked = id === "playlist-all";
    update();
  };
  $("playlist-form").onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const seq = ++revision, indices = selected();
    busy = true; update(); $("playlist-import").disabled = true;
    status.textContent = "Adding selected entries…";
    try {
      const result = await send("QUEUE_PLAYLIST", {entries:indices.map(i => list[i]), height:Number($("playlist-quality").value), skipSaved:$("playlist-skip").checked});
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
    finally { $("playlist-import").disabled = false; if (seq === revision) { busy = false; update(); } }
  };
  return () => { if (dialog.open) dialog.close(); };
}
