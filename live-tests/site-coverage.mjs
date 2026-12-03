// Live site-coverage check for the ReelCatch extension, read through the real panel.
// For each page: open it in a throwaway headless browser profile with the unpacked extension, start playback,
// open the ReelCatch panel on that tab, and record the cards and quality menus a user would see,
// first on their own, then after "Scan again". "Check link" then tests that the best card is fetchable.
// This check uses the public internet and is not part of "npm test".
// Usage, from the project folder: node live-tests/site-coverage.mjs live-tests/sites.json [only,names]
// Settings (environment): RC_BROWSER (Chromium-based browser program), RC_EXT (unpacked extension folder),
// RC_OUT (result JSON), RC_PROFILE (throwaway profile folder), RC_CONCURRENCY, RC_SCAN=0 (skip "Scan again"),
// RC_DOWNLOAD=1 (click Download on the best card and inspect the saved file; use RC_CONCURRENCY=1), RC_DL (download folder),
// RC_SECURE_DNS=1 (resolve names with DNS over HTTPS). The panel shows the cards that it does not fold; the log adds "+N folded".
// The desktop resolver answers only the extension IDs that its setup registered. Run setup for RC_EXT to include it.
import {execFileSync, spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EXT = path.resolve(process.env.RC_EXT || "extension");
const BROWSER = process.env.RC_BROWSER || "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
const PROFILE = process.env.RC_PROFILE || path.join(os.tmpdir(), "reelcatch-coverage-profile");
const OUT = process.env.RC_OUT || path.join(os.tmpdir(), "reelcatch-coverage.json");
const PORT = Number(process.env.RC_PORT || 9351);
const CONCURRENCY = Number(process.env.RC_CONCURRENCY || 3);
const SCAN = process.env.RC_SCAN !== "0";
const DOWNLOAD = process.env.RC_DOWNLOAD === "1";
const DL = path.resolve(process.env.RC_DL || path.join(os.tmpdir(), "reelcatch-coverage-downloads"));
const only = process.argv[3] ? new Set(process.argv[3].split(",")) : null;
const sites = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).filter(s => !only || only.has(s.name));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

fs.rmSync(PROFILE, {recursive: true, force: true});
fs.mkdirSync(path.join(PROFILE, "Default"), {recursive: true});
fs.rmSync(DL, {recursive: true, force: true});
fs.mkdirSync(DL, {recursive: true});
fs.writeFileSync(path.join(PROFILE, "Default", "Preferences"), JSON.stringify({
  download: {default_directory: DL, prompt_for_download: false, directory_upgrade: true}, savefile: {default_directory: DL}}));
// RC_SECURE_DNS=1 resolves names through DNS over HTTPS, as a browser with secure DNS does. Some networks block sites in plain DNS.
if (process.env.RC_SECURE_DNS === "1") fs.writeFileSync(path.join(PROFILE, "Local State"),
  JSON.stringify({dns_over_https: {mode: "secure", templates: "https://chrome.cloudflare-dns.com/dns-query"}}));
const browser = spawn(BROWSER, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  "--no-first-run", "--no-default-browser-check", "--disable-sync", `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
  "--window-size=1366,850", "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--lang=en-US",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  "--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  "about:blank"], {stdio: "ignore"});

const CONSENT = `(() => { const re = /^(accept( all)?( cookies)?|i agree|agree|allow all( cookies)?|accept & continue|got it|ok|okay|continue|i accept|yes, i agree|i understand|consent|agree and continue)$/i;
  for (const el of document.querySelectorAll('button, [role="button"], a.button, input[type="button"], input[type="submit"]')) {
    const t = (el.innerText || el.value || "").trim();
    if (t.length < 32 && re.test(t)) { const r = el.getBoundingClientRect(); if (r.width > 20 && r.height > 10) { el.click(); return t; } }
  } return ""; })()`;
const PLAY = `(() => { let n = 0; for (const m of document.querySelectorAll("video,audio")) { try { m.muted = true; const p = m.play(); p && p.catch && p.catch(() => {}); n++; } catch {} } return n; })()`;
const PLAYBTN = `(() => { const sel = [".vjs-big-play-button", ".jw-icon-display", ".plyr__control--overlaid", "[data-plyr=play]", "button[aria-label*=play i]", "[role=button][aria-label*=play i]", "button[title*=play i]", "[class*=play-button i]", "[class*=playButton i]", "[class*=play_button i]", "[class*=big-play i]", "[data-testid*=play i]", "button[class*=play i]", ".playbutton", "#play"];
  for (const s of sel) for (const el of document.querySelectorAll(s)) { const r = el.getBoundingClientRect(); if (r.width < 12 || r.height < 12) continue; const cs = getComputedStyle(el); if (cs.visibility === "hidden" || cs.display === "none") continue;
    const label = String(el.getAttribute("aria-label") || el.title || ""); if (/pause|playlist|autoplay|store|playback|speed/i.test(label)) continue; el.click(); return s; }
  return ""; })()`;
const PLAYING = `[...document.querySelectorAll("video,audio")].some(m => !m.paused && m.currentTime > 0)`;
const POINT = `(() => { let best = null;
  for (const el of document.querySelectorAll('video, iframe, [class*="player" i], [id*="player" i]')) {
    const r = el.getBoundingClientRect(); if (r.width < 200 || r.height < 110) continue;
    if (getComputedStyle(el).visibility === "hidden" || getComputedStyle(el).display === "none") continue;
    const area = r.width * r.height * (el.matches("video,iframe") ? 3 : 1); if (!best || area > best.area) best = {area, el};
  }
  if (!best) return null; best.el.scrollIntoView({block: "center"}); const r = best.el.getBoundingClientRect();
  return {x: Math.round(r.left + r.width / 2), y: Math.round(Math.max(5, Math.min(r.top + r.height / 2, innerHeight - 5)))}; })()`;
const PAGE = `({title: document.title.slice(0, 80), url: location.href.slice(0, 200), videos: document.querySelectorAll("video").length, audios: document.querySelectorAll("audio").length,
  iframes: document.querySelectorAll("iframe").length, blob: [...document.querySelectorAll("video")].some(v => (v.currentSrc || "").startsWith("blob:")),
  drm: [...document.querySelectorAll("video")].some(v => !!v.mediaKeys), text: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 140)})`;
const PANEL = `(() => { const cards = [...document.querySelectorAll("article.source-card")].map(a => {
    const opts = [...a.querySelectorAll(".quality-picker select option")].map(o => o.textContent);
    const height = t => Number(/(?:^|\\D)(\\d{3,4})p(?:\\d{2})?\\b/.exec(t)?.[1] || /×\\s*(\\d{3,4})\\b/.exec(t)?.[1] || 0);
    return {id: (a.querySelector(".download-quality")?.id || "").replace(/^quality-/, ""), title: (a.querySelector("h2")?.textContent || "").slice(0, 60),
      format: a.querySelector(".source-format")?.textContent, facts: (a.querySelector(".source-facts")?.textContent || "").slice(0, 80),
      button: a.querySelector(".quick-save")?.textContent, label: a.querySelector(".download-quality")?.textContent, options: opts.length,
      heights: [...new Set(opts.map(height).filter(Boolean))].sort((x, y) => y - x), audio: opts.filter(t => /^Audio ·/.test(t)).length, sample: opts.slice(0, 3)}; });
  const formats = document.getElementById("youtube-formats"), notice = document.getElementById("notice");
  return {site: document.getElementById("site")?.textContent, count: cards.length, cards, more: document.querySelector(".more-media")?.textContent || "",
    empty: cards.length ? "" : (document.getElementById("media-list")?.innerText || "").replace(/\\s+/g, " ").slice(0, 240),
    resolver: formats && !formats.hidden ? document.getElementById("youtube-format-status")?.textContent : "", notice: notice && !notice.hidden ? notice.textContent : ""}; })()`;

let ws, control;
const results = [];
try {
  let version;
  for (let i = 0; i < 80 && !version; i++) {
    try { version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(500); }
  }
  if (!version) throw new Error("The browser did not open its debugging port.");
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const waiting = new Map(), rootOf = new Map(), frames = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const {res, rej} = waiting.get(m.id); waiting.delete(m.id);
      m.error ? rej(new Error(m.error.message || JSON.stringify(m.error))) : res(m.result);
    } else if (m.method === "Target.attachedToTarget" && m.sessionId) {
      const root = rootOf.get(m.sessionId) || m.sessionId, child = m.params.sessionId;
      rootOf.set(child, root);
      if (!frames.has(root)) frames.set(root, new Set());
      frames.get(root).add(child);
      cdp("Target.setAutoAttach", {autoAttach: true, flatten: true, waitForDebuggerOnStart: false}, child).catch(() => {});
    } else if (m.method === "Target.detachedFromTarget" && m.params?.sessionId) {
      frames.get(rootOf.get(m.params.sessionId))?.delete(m.params.sessionId);
    }
  };
  const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq; waiting.set(id, {res, rej});
    ws.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
    setTimeout(() => { if (waiting.delete(id)) rej(new Error(method + " timed out")); }, 150000);
  });
  const evalIn = async (sessionId, expression) => {
    const r = await cdp("Runtime.evaluate", {expression, awaitPromise: true, returnByValue: true}, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.slice(0, 300) || r.exceptionDetails.text);
    return r.result.value;
  };
  const evalAll = async (root, expression) => Promise.all([root, ...(frames.get(root) || [])].map(s => evalIn(s, expression).catch(() => null)));

  let extId;
  for (let i = 0; i < 60 && !extId; i++) {
    const {targetInfos} = await cdp("Target.getTargets");
    const worker = targetInfos.find(t => t.type === "service_worker" && t.url.startsWith("chrome-extension://"));
    extId = worker && new URL(worker.url).host;
    if (!extId) await sleep(500);
  }
  if (!extId) throw new Error("The extension service worker did not start.");
  const panelUrl = `chrome-extension://${extId}/panel.html`;
  const made = await cdp("Target.createTarget", {url: panelUrl});
  control = (await cdp("Target.attachToTarget", {targetId: made.targetId, flatten: true})).sessionId;
  await sleep(1200);
  const HELPERS = `globalThis.late = (ms, value) => new Promise(r => setTimeout(() => r(value), ms));
    globalThis.call = async (type, data = {}) => { const r = await chrome.runtime.sendMessage({type, ...data}); if (!r?.ok) throw new Error(r?.error || "no response"); return r.data; }; true`;
  await evalIn(control, HELPERS);
  if (DOWNLOAD) await cdp("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: DL}).catch(e => log("download behavior:", e.message));
  log("extension", extId, "| sites:", sites.length);

  let chain = Promise.resolve();
  const lock = fn => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };
  const click = async (s, x, y) => {
    await cdp("Input.dispatchMouseEvent", {type: "mouseMoved", x, y}, s);
    await cdp("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button: "left", clickCount: 1}, s);
    await cdp("Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button: "left", clickCount: 1}, s);
  };
  // Opens a tab through the extension API (which returns its tab ID) and finds the matching debugging target.
  const openTab = (expression, match) => lock(async () => {
    const before = new Set((await cdp("Target.getTargets")).targetInfos.map(t => t.targetId));
    const ids = await evalIn(control, expression);
    for (let i = 0; i < 60; i++) {
      const {targetInfos} = await cdp("Target.getTargets");
      const target = targetInfos.find(t => t.type === "page" && !before.has(t.targetId) && match(t.url));
      if (target) return {...ids, targetId: target.targetId};
      await sleep(250);
    }
    throw new Error("No debugging target for the new tab.");
  });
  async function settle(p, limit = 75000) {
    let last = "", same = 0, view;
    for (const end = Date.now() + limit; Date.now() < end;) {
      view = await evalIn(p, PANEL);
      const busy = /Finding|Checking|Looking/.test(view.resolver || "") || view.cards.some(c => !c.options || c.label === "…");
      const sign = JSON.stringify(view.cards.map(c => [c.id, c.options, c.label])) + view.empty;
      same = sign === last && !busy ? same + 1 : 0;
      last = sign;
      if (same >= 2) break;
      await sleep(1500);
    }
    return view;
  }

  async function runSite(site) {
    const r = {name: site.name, url: site.url}, t0 = Date.now();
    let windowId;
    try {
      const tab = await openTab(`chrome.windows.create({url: ${JSON.stringify(site.url)}, focused: false, width: 1366, height: 850}).then(w => ({windowId: w.id, tabId: w.tabs[0].id}))`,
        url => !url.startsWith("chrome-extension://"));
      windowId = tab.windowId;
      const s = (await cdp("Target.attachToTarget", {targetId: tab.targetId, flatten: true})).sessionId;
      await cdp("Target.setAutoAttach", {autoAttach: true, flatten: true, waitForDebuggerOnStart: false}, s);
      for (let i = 0; i < 70; i++) { if (await evalIn(s, "document.readyState").catch(() => "") === "complete") break; await sleep(500); }
      await sleep(2000);
      r.consent = (await evalAll(s, CONSENT)).filter(Boolean).join("|");
      if (r.consent) await sleep(1500);
      await evalAll(s, PLAY);
      await sleep(3500);
      let playing = (await evalAll(s, PLAYING)).some(Boolean);
      if (!playing) {
        r.playButton = (await evalAll(s, PLAYBTN)).filter(Boolean).join("|");
        await sleep(3500);
        playing = (await evalAll(s, PLAYING)).some(Boolean);
      }
      if (!playing) {
        const point = await evalIn(s, POINT).catch(() => null);
        if (point) { await click(s, point.x, point.y).catch(() => {}); await sleep(2000); await evalAll(s, PLAY); r.clicked = true; }
        await sleep(3500);
        playing = (await evalAll(s, PLAYING)).some(Boolean);
      }
      r.playing = playing;
      const pages = (await evalAll(s, PAGE)).filter(Boolean);
      r.page = {...pages[0], frames: pages.length, frameVideos: pages.reduce((n, p) => n + p.videos, 0), blob: pages.some(p => p.blob), drm: pages.some(p => p.drm)};
      await sleep(6000);
      r.badge = await evalIn(control, `Promise.race([call("LIST", {tabId: ${tab.tabId}}).then(x => x.length, e => "ERR " + e.message), late(20000, "ERR timeout")])`);
      // Open the real panel beside the page. It binds to the window's active tab, then needs to be visible to render.
      const panel = await openTab(`chrome.tabs.create({windowId: ${windowId}, url: ${JSON.stringify(panelUrl)}, active: false}).then(t => ({panelTabId: t.id}))`,
        url => url.startsWith(panelUrl));
      const p = (await cdp("Target.attachToTarget", {targetId: panel.targetId, flatten: true})).sessionId;
      await sleep(2500);
      await evalIn(control, `chrome.tabs.update(${panel.panelTabId}, {active: true}).then(() => true)`);
      await evalIn(p, HELPERS);
      r.auto = await settle(p);
      if (r.auto.site && !site.url.includes(r.auto.site) && !r.page.url.includes(r.auto.site)) r.wrongTab = r.auto.site;
      if (SCAN) {
        const t1 = Date.now();
        r.scanError = await evalIn(p, `Promise.race([call("RESCAN_TAB", {tabId: ${tab.tabId}, fresh: true}).then(() => "", e => e.message), late(110000, "timeout")])`);
        await sleep(1500);
        r.scan = await settle(p);
        r.scanSeconds = Math.round((Date.now() - t1) / 1000);
      }
      const view = r.scan || r.auto;
      if (view.cards.length) {
        const best = [...view.cards].sort((a, b) => (b.heights[0] || 0) - (a.heights[0] || 0) || b.options - a.options)[0];
        r.best = {title: best.title, format: best.format, heights: best.heights, audio: best.audio, label: best.label, button: best.button, facts: best.facts};
        r.check = await evalIn(p, `Promise.race([call("CHECK_LINK", {tabId: ${tab.tabId}, itemId: ${JSON.stringify(best.id)}, options: {choice: "auto"}}).then(c => c, e => ({error: e.message})), late(80000, {error: "CHECK_LINK timed out"})])`);
        r.checks = [];
        for (const card of view.cards.filter(c => c.id !== best.id).slice(0, 2)) {
          const c = await evalIn(p, `Promise.race([call("CHECK_LINK", {tabId: ${tab.tabId}, itemId: ${JSON.stringify(card.id)}, options: {choice: "auto"}}).then(c => c, e => ({error: e.message})), late(60000, {error: "CHECK_LINK timed out"})])`);
          r.checks.push({format: card.format, top: card.heights[0] || 0, ok: !!c.ok, message: (c.message || c.error || "").slice(0, 80)});
        }
      }
      if (DOWNLOAD && view.cards.length) {
        // Click Download on the best card as a user would, then wait for the job and inspect the saved file.
        const before = (await evalIn(p, `call("JOBS")`)).map(j => j.id);
        const megabytes = c => Number(/([d.]+) MB/.exec(c.facts || "")?.[1] || 0);
        const bestId = (process.env.RC_PICK === "largest" ? [...view.cards].sort((a, b) => megabytes(b) - megabytes(a)) : [...view.cards].sort((a, b) => (b.heights[0] || 0) - (a.heights[0] || 0) || b.options - a.options))[0].id;
        await evalIn(p, `(() => { const a = [...document.querySelectorAll("article.source-card")].find(a => (a.querySelector(".download-quality")?.id || "") === "quality-" + ${JSON.stringify(bestId)}); a?.querySelector(".quick-save")?.click(); return !!a; })()`);
        let job;
        for (const end = Date.now() + Number(process.env.RC_DOWNLOAD_SECONDS || 150) * 1000; Date.now() < end;) {
          await sleep(2500);
          job = (await evalIn(p, `call("JOBS")`)).find(j => !before.includes(j.id));
          if (job && ["complete", "failed"].includes(job.status)) break;
        }
        r.download = job ? {status: job.status, error: job.error, filename: job.filename, progress: Math.round((job.progress || 0) * 100),
          checked: job.verification && {status: job.verification.status, width: job.verification.width, height: job.verification.height,
            duration: Math.round(job.verification.duration || 0), audio: job.verification.audioTracks ?? job.verification.hasAudio, warning: job.verification.warning}} : {status: "no job"};
        if (job && !["complete", "failed"].includes(job.status)) await evalIn(p, `call("CANCEL", {id: ${JSON.stringify(job.id)}}).catch(() => {})`);
        if (job?.status === "complete") {
          const name = String(job.filename).split(/[\\/]/).pop();
          const saved = fs.readdirSync(DL, {recursive: true}).map(String).find(f => f.split(/[\\/]/).pop() === name);
          if (saved) {
            const full = path.join(DL, saved);
            r.download.bytes = fs.statSync(full).size;
            try {
              r.download.probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height", "-of", "compact", full],
                {encoding: "utf8", timeout: 30000}).trim().replace(/\r?\n/g, " ; ").slice(0, 220);
            } catch (e) { r.download.probe = "ffprobe failed: " + String(e.message).slice(0, 120); }
            fs.rmSync(full, {force: true});
          } else r.download.probe = "saved file not found in the test folder";
        }
      }
    } catch (e) { r.error = e.message; }
    finally { if (windowId != null) await evalIn(control, `chrome.windows.remove(${windowId}).then(() => true, () => false)`).catch(() => {}); }
    r.seconds = Math.round((Date.now() - t0) / 1000);
    const folded = v => Number(/\((\d+)\)/.exec(v.more || "")?.[1] || 0);
    const cell = v => v ? v.count + (v.count ? " " + JSON.stringify(v.cards.map(c => c.heights[0] || c.format)).slice(0, 60) : "") + (folded(v) ? " +" + folded(v) + " folded" : "") : "-";
    log(site.name.padEnd(13), "badge:", r.badge, "| auto:", cell(r.auto), "| scan:", SCAN ? cell(r.scan) : "-", "| playing:", r.playing,
      "| check:", r.check ? (r.check.ok ? "OK" : (r.check.error || r.check.message || "").slice(0, 80)) : "-",
      r.download ? "| download: " + r.download.status + (r.download.error ? " (" + String(r.download.error).slice(0, 70) + ")" : "") + (r.download.probe ? " [" + r.download.probe.slice(0, 110) + "]" : "") : "",
      r.error ? "| ERROR " + r.error : "", !r.auto?.count && r.auto?.empty ? "| " + r.auto.empty.slice(0, 90) : "");
    results.push(r);
    try { fs.writeFileSync(OUT, JSON.stringify(results, null, 1)); } catch (e) { log("results not written:", e.message); }
  }

  const queue = [...sites];
  await Promise.all(Array.from({length: CONCURRENCY}, async () => { for (let site; (site = queue.shift());) await runSite(site); }));
} catch (e) {
  log("FATAL", e.message);
} finally {
  // Close the browser and delete its throwaway profile even when the results cannot be written, for example on a full disk.
  try { fs.writeFileSync(OUT, JSON.stringify(results, null, 1)); } catch (e) { log("results not written:", e.message); }
  try { ws?.close(); } catch {}
  await sleep(1000);
  browser.kill();
  await sleep(1500);
  fs.rmSync(PROFILE, {recursive: true, force: true, maxRetries: 5, retryDelay: 500});
  log("results:", OUT);
}
