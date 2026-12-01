import {extensionApi} from "./platform.js";
import { formats, formatLabels, heights, normalizeSettings, readSettings } from "./preferences.js";
const api = extensionApi();
const $ = id => document.getElementById(id);
const options = (select, entries) => { for (const [value,label] of entries) select.add(new Option(label, value)); };
const fmt = formats.map(f => [f,formatLabels[f]]);
const quality = heights.map(n => [n, n ? n + "p or lower" : "Highest available"]);
options($("format"),fmt); options($("quality"),quality);
options($("history-limit"),[[0,"All downloads"], ...[10,40,80,200].map(n => [n,String(n)])]);
function ruleRow(rule = {}) {
  const row = document.createElement("div"); row.className = "rule";
  const fields = [
    ["host","Hostname"], ["folder","Additional subfolder"], ["template","Filename template"], ["selector","Page text CSS selector"],
    ["format","Output format",fmt], ["qualityHeight","Quality",quality]
  ];
  for (const [key, name, entries] of fields) {
    const label = document.createElement("label"); label.textContent = name;
    const input = document.createElement(entries ? "select" : "input");
    input.dataset.key = key;
    if (entries) options(input, [["","Use default"],...entries]);
    if (key === "host") { input.required = true; input.placeholder = "example.com"; }
    if (key === "selector") input.placeholder = "e.g. h1.video-title";
    input.value = rule[key] ?? "";
    label.append(input); row.append(label);
  }
  const retain = document.createElement("label"); retain.className = "check";
  const session = document.createElement("input"); session.type = "checkbox"; session.dataset.key = "sessionMedia"; session.checked = !!rule.sessionMedia;
  retain.append(session, document.createTextNode("Use my browser session for media on this exact HTTPS origin")); row.append(retain);
  const remove = document.createElement("button"); remove.type = "button"; remove.className = "text-button"; remove.textContent = "Remove rule";
  remove.onclick = () => row.remove(); row.append(remove); $("rules").append(row);
  return row;
}
function feedback(message, error = false) {
  $("feedback").textContent = message; $("feedback").className = error ? "error" : "";
}
function fill(settings) {
  for (const [id,key] of Object.entries({format:"format",quality:"qualityHeight",parallel:"maxConcurrent",folder:"folder",template:"template",audio:"audioLanguage",subtitles:"subtitleLanguage",theme:"theme",sort:"sort","history-limit":"historyLimit","popup-width":"width","text-size":"textSize"})) $(id).value = settings[key];
  $("restart-streams").checked = settings.restartStreams;
  $("embed").checked = settings.includeSubtitles; $("history").checked = settings.history; $("save-as").checked = settings.saveAs;
  $("restart-streams").disabled = !settings.history;
  $("notifications").checked = settings.notifications; $("context-menu").checked = settings.contextMenu;
  $("prepare-qualities").checked = settings.prepareQualities;
  document.documentElement.dataset.theme = settings.theme;
  $("rules").replaceChildren(); settings.rules.forEach(ruleRow);
}
fill(await readSettings());
$("history").onchange = () => { $("restart-streams").disabled = !$("history").checked; };
$("reset").onclick = () => { fill(normalizeSettings()); feedback("Defaults loaded. Save to apply them."); };
$("import-prefs").onclick = () => $("prefs-file").click();
$("prefs-file").onchange = async () => {
  try {
    const file = $("prefs-file").files[0];
    if (!file) return;
    if (file.size > 200000) throw new Error("The settings file exceeds 200 KB.");
    const data = JSON.parse(await file.text());
    if (data.reelcatchSettings !== 1 || !data.preferences) throw new Error("Choose a ReelCatch settings backup.");
    fill(normalizeSettings(data.preferences)); feedback("Settings imported. Review and save to apply them.");
  } catch (e) { feedback(e.message,true); }
  finally { $("prefs-file").value = ""; }
};
$("export-prefs").onclick = async () => {
  const blob = new Blob([JSON.stringify({reelcatchSettings:1,preferences:await readSettings()}, null, 2)],{type:"application/json"});
  const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href=url; a.download="ReelCatch-settings.json"; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};
$("add-rule").onclick = () => ruleRow().querySelector("input").focus();
$("theme").onchange = () => { document.documentElement.dataset.theme = $("theme").value; };
$("preferences").onsubmit = async event => {
  event.preventDefault();
  try {
    const rules = [...$("rules").children].map(row => Object.fromEntries([...row.querySelectorAll("[data-key]")].map(n => [n.dataset.key,n.type === "checkbox" ? n.checked : n.value])));
    const preferences = normalizeSettings({format:$("format").value, qualityHeight:$("quality").value, maxConcurrent:$("parallel").value,
      folder:$("folder").value, template:$("template").value, audioLanguage:$("audio").value, subtitleLanguage:$("subtitles").value,
      includeSubtitles:$("embed").checked, restartStreams:$("restart-streams").checked, history:$("history").checked, historyLimit:$("history-limit").value,
      notifications:$("notifications").checked, contextMenu:$("context-menu").checked, width:$("popup-width").value, textSize:$("text-size").value,
      prepareQualities:$("prepare-qualities").checked,
      saveAs:$("save-as").checked, theme:$("theme").value, sort:$("sort").value, rules});
    if (preferences.notifications && !await api.permissions.request({permissions:["notifications"]})) {
      $("notifications").checked = false; preferences.notifications = false;
    }
    await api.storage.local.set({preferences});
    feedback("Settings saved.");
  } catch (error) { feedback(error.message, true); }
};
