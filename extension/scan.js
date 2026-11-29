(() => {
  const installKey = Symbol.for('reelcatch.mediaScanner');
  if (globalThis[installKey]) {
    globalThis[installKey]();
    return;
  }

  const selector = 'video, audio, source, a[href], meta[property^="og:video"]';
  const linkExtension = /\.(?:3g[2p]|aac|aiff?|asf|avi|flac|flv|m3u8|m4[av]|mk[av]|mov|mp[34deg]|mpeg|ogg|og[av]|opus|vob|wav|web[am]|wm[av])$/i;
  const seen = new Map();
  const roots = new Set();
  let timer;

  function mediaUrl(value) {
    if (!value || value.length > 16384) return null;
    try {
      const url = new URL(value, document.baseURI);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      url.hash = '';
      return url;
    } catch {
      return null;
    }
  }

  function add(changes, url, fields, rank, player = false) {
    if (!url) return;
    const previous = seen.get(url.href);
    const item = { ...previous?.item, url: url.href };
    let titleRank = previous?.titleRank || 0;
    if (fields.title && rank >= titleRank) {
      item.title = fields.title.trim().slice(0, 240);
      titleRank = rank;
    }
    if (fields.mime && (player || !previous?.player)) item.mime = fields.mime.slice(0, 160);
    for (const name of ['width', 'height', 'duration']) {
      if (Number.isFinite(fields[name]) && fields[name] > 0) item[name] = fields[name];
    }
    // Keep the most informative metadata across repeated events and source tags.
    player = player || Boolean(previous?.player);
    if (previous && player === previous.player && titleRank === previous.titleRank && Object.keys(item).every(key => item[key] === previous.item[key])) return;
    const entry = { item, titleRank, player };
    seen.delete(url.href);
    seen.set(url.href, entry);
    if (seen.size > 512) seen.delete(seen.keys().next().value);
    changes.set(url.href, entry);
  }

  function inspectPlayer(player, changes) {
    const title = player.getAttribute('title') || player.getAttribute('aria-label') || '';
    const fields = { title: title || document.title };
    const rank = title ? 3 : 1;
    const current = mediaUrl(player.currentSrc);
    const source = mediaUrl(player.getAttribute('src'));
    add(changes, source, { ...fields, mime: player.getAttribute('type') }, rank, true);
    for (const child of player.children) {
      if (child.localName === 'source') add(changes, mediaUrl(child.getAttribute('src')), { ...fields, mime: child.type }, rank, true);
    }
    add(changes, current, { ...fields, width: player.videoWidth, height: player.videoHeight, duration: player.duration }, rank, true);
  }

  function inspect(element, changes) {
    if (element.localName === 'video' || element.localName === 'audio') {
      inspectPlayer(element, changes);
    } else if (element.localName === 'source') {
      const parent = element.parentElement;
      if (parent && ['video', 'audio'].includes(parent.localName)) inspectPlayer(parent, changes);
    } else if (element.localName === 'a') {
      const url = mediaUrl(element.getAttribute('href'));
      const mime = element.getAttribute('type') || '';
      if (!url || !(linkExtension.test(url.pathname) || /^(?:audio\/|video\/|application\/(?:dash\+xml|(?:vnd\.apple\.|x-)?mpegurl))/i.test(mime))) return;
      const title = element.getAttribute('download') || element.getAttribute('title') || '';
      add(changes, url, { title, mime }, 2);
    } else if (element.localName === 'meta' && ['og:video', 'og:video:url', 'og:video:secure_url'].includes(element.getAttribute('property'))) {
      const mime = document.querySelector('meta[property="og:video:type"]')?.content;
      if (mime && /^text\/html\b/i.test(mime)) return;
      add(changes, mediaUrl(element.content), { mime, title: document.title }, 1);
    }
  }

  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    const changes = new Map();
    // An inserted container and its descendants can appear in the same mutation delivery.
    for (const root of roots) {
      if (!root.isConnected) continue;
      let parent = root.parentNode;
      while (parent && !roots.has(parent)) parent = parent.parentNode;
      if (parent) continue;
      if (root.matches?.(selector)) inspect(root, changes);
      for (const element of root.querySelectorAll(selector)) inspect(element, changes);
    }
    roots.clear();
    // The worker displays the newest entries first, so actual players should arrive last.
    const items = Array.from(changes.values()).sort((a, b) => Number(a.player) - Number(b.player)).map(entry => entry.item);
    try {
      for (let i = 0; i < items.length; i += 32) {
        await chrome.runtime.sendMessage({ type: 'DISCOVER', items: items.slice(i, i + 32) });
      }
    } catch {
      // The document may survive an extension reload. A rescan can submit fresh results.
    }
  }

  function enqueue(root) {
    if (root.nodeType !== Node.ELEMENT_NODE && root !== document) return;
    if (root !== document && !root.firstElementChild && !root.matches(selector)) return;
    if (!roots.has(document)) {
      if (root === document || roots.size >= 512) {
        roots.clear();
        roots.add(document);
      } else {
        roots.add(root);
      }
    }
    if (timer === undefined) timer = setTimeout(flush, 100);
  }

  function rescan() {
    seen.clear();
    roots.clear();
    roots.add(document);
    return flush();
  }

  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target.matches(selector)) enqueue(record.target);
      } else {
        for (const node of record.addedNodes) enqueue(node);
      }
    }
  }).observe(document, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['src', 'type', 'href', 'content', 'property', 'download', 'title', 'aria-label'],
  });
  for (const event of ['loadedmetadata', 'durationchange', 'resize']) {
    document.addEventListener(event, ({ target }) => {
      if (target.localName === 'video' || target.localName === 'audio') enqueue(target);
    }, true);
  }
  let pageUrl = location.href.split('#', 1)[0];
  function checkPage() {
    const next = location.href.split('#', 1)[0];
    if (next === pageUrl) return;
    pageUrl = next;
    seen.clear();
    enqueue(document);
  }
  window.navigation?.addEventListener('navigatesuccess', checkPage);
  window.addEventListener('popstate', checkPage);
  window.addEventListener('pageshow', event => {
    if (event.persisted) { seen.clear(); enqueue(document); }
  });
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type !== 'RESCAN') return;
    rescan().then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  });
  globalThis[installKey] = rescan;
  enqueue(document);
})();
