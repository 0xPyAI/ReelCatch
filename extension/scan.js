(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const installKey = Symbol.for('reelcatch.mediaScanner');
  if (globalThis[installKey]) {
    globalThis[installKey]();
    return;
  }

  const instagram = /^(?:(?:www|m)\.)?instagram\.com$/i.test(location.hostname);
  const selector = ['video', 'audio', 'source', 'track', 'a[href]', 'meta[property^="og:video" i]', 'meta[property^="og:audio" i]',
    'meta[name^="twitter:player:stream" i]', 'meta[property^="twitter:player:stream" i]',
    'script[type="application/ld+json" i]', 'link[rel~="preload" i][as="video" i]', 'link[rel~="preload" i][as="audio" i]',
    ...(instagram ? ['script[type="application/json" i]'] : [])].join(',');
  const linkExtension = /\.(?:3g[2p]|aac|aiff?|asf|avi|flac|flv|m3u8|m4[av]|mk[av]|mov|mp[34deg]|mpeg|ogg|og[av]|opus|vob|wav|web[am]|wm[av])$/i;
  const mimeAliases = new Map(Object.entries({mp3: 'audio/mpeg', aac: 'audio/aac', flac: 'audio/flac', mov: 'video/quicktime',
    m3u8: 'application/vnd.apple.mpegurl', hls: 'application/vnd.apple.mpegurl', mpd: 'application/dash+xml', dash: 'application/dash+xml'}));
  const seen = new Map();
  const roots = new Set();
  const timedMedia = new Map();
  let resourceSince = 0, instagramDirty = instagram, instagramLookup = false;
  let timer;
  let lastPageCaptions = '[]';

  function mediaUrl(value) {
    if (typeof value !== 'string' || !value || value.length > 16384) return null;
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
    const poster = mediaUrl(fields.poster)?.href;
    if (poster && (player || !previous?.player || !item.poster)) item.poster = poster;
    for (const name of ['width', 'height', 'duration']) {
      if (Number.isFinite(fields[name]) && fields[name] > 0) item[name] = fields[name];
    }
    if (fields.captions && JSON.stringify(fields.captions) !== JSON.stringify(item.captions || [])) {
      item.captions = fields.captions;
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

  function captionsOf(player) {
    const captions = [];
    for (const track of player.children) {
      if (track.localName !== 'track' || !['subtitles', 'captions'].includes((track.getAttribute('kind') || 'subtitles').toLowerCase())) continue;
      const url = mediaUrl(track.getAttribute('src'));
      if (!url || captions.some(caption => caption.url === url.href)) continue;
      captions.push({ url: url.href, language: (track.srclang || track.getAttribute('srclang') || 'und').slice(0, 50),
        label: (track.label || track.getAttribute('label') || '').slice(0, 100), default: track.hasAttribute('default') });
      if (captions.length === 32) break;
    }
    return captions;
  }

  function inspectPlayer(player, changes) {
    const title = player.getAttribute('title') || player.getAttribute('aria-label') || '';
    const fields = { title: title || document.title, captions: captionsOf(player), poster: player.getAttribute('poster') };
    const rank = title ? 3 : 1;
    const current = mediaUrl(player.currentSrc);
    const source = mediaUrl(player.getAttribute('src'));
    add(changes, source, { ...fields, mime: player.getAttribute('type') }, rank, true);
    for (const child of player.children) {
      if (child.localName === 'source') add(changes, mediaUrl(child.getAttribute('src')), { ...fields, mime: child.type }, rank, true);
    }
    add(changes, current, { ...fields, width: player.videoWidth, height: player.videoHeight, duration: player.duration }, rank, true);
  }

  function socialImage() {
    if (document.querySelectorAll('video, audio').length > 1) return;
    const declared = document.querySelectorAll('meta[property="og:video" i],meta[name="twitter:player:stream" i]');
    if (new Set(Array.from(declared, meta => meta.content)).size > 1) return;
    for (const selector of ['meta[property="og:image:secure_url" i]', 'meta[property="og:image" i]', 'meta[name="twitter:image" i]', 'meta[property="twitter:image" i]']) {
      const url = mediaUrl(document.querySelector(selector)?.content);
      if (url) return url.href;
    }
  }

  function artworkFor(url, soleStream) {
    const videos = Array.from(document.querySelectorAll('video'));
    let player = videos.find(video => [video.currentSrc, video.getAttribute('src'), ...Array.from(video.querySelectorAll('source'), s => s.src)]
      .some(value => mediaUrl(value)?.href === url));
    // A sole MSE player can supply the still for the manifest observed in its own frame.
    if (!player && soleStream && videos.length === 1 && (videos[0].currentSrc || videos[0].src || '').startsWith('blob:')) player = videos[0];
    const pictures = [];
    if (player) {
      if (player.readyState >= 2 && player.videoWidth && player.videoHeight && !player.mediaKeys) {
        try {
          const scale = Math.min(1, 240 / player.videoWidth, 160 / player.videoHeight);
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(player.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(player.videoHeight * scale));
          canvas.getContext('2d').drawImage(player, 0, 0, canvas.width, canvas.height);
          pictures.push(canvas.toDataURL('image/jpeg', 0.72));
        } catch { /* A cross-origin player may permit display only. Its poster still works. */ }
      }
      if (player.poster) pictures.push(player.poster);
    }
    const declared = Array.from(document.querySelectorAll('meta[property^="og:video" i],meta[name="twitter:player:stream" i]'))
      .some(meta => mediaUrl(meta.content)?.href === url);
    if (declared || (player && videos.length === 1)) pictures.push(socialImage());
    return pictures.filter(Boolean);
  }

  function schemaDuration(value) {
    if (typeof value !== 'string') return;
    const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(value);
    return m && Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
  }

  function schemaMime(value, audio) {
    if (typeof value !== 'string') return '';
    const type = value.trim().toLowerCase();
    if (/^(?:video|audio|application)\/[\w.+-]+(?:\s*;|$)/.test(type)) return type;
    if (['mp4', 'webm', 'ogg'].includes(type)) return (audio ? 'audio/' : 'video/') + type;
    return mimeAliases.get(type) || '';
  }

  function inspectSchema(script, changes, budget) {
    const raw = script.textContent;
    if (!raw || raw.length > 256 * 1024 || raw.length > budget.characters || !budget.nodes) return;
    budget.characters -= raw.length;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    const pending = [data];
    const strings = x => Array.isArray(x) ? x : [x];
    const field = (obj, name) => obj[name] ?? obj['schema:' + name] ?? obj['https://schema.org/' + name] ?? obj['http://schema.org/' + name];
    const scalar = value => value && typeof value === 'object' ? (value.value ?? value['@value']) : value;
    const dimension = value => typeof value === 'number' || typeof value === 'string' ? Number(value) : undefined;
    while (pending.length && budget.nodes > 0) {
      const row = pending.pop();
      if (!row || typeof row !== 'object') continue;
      budget.nodes--;
      const types = strings(row['@type']);
      if (types.some(type => typeof type === 'string' && /^(?:(?:https?:\/\/schema\.org\/)|schema:)?(?:VideoObject|AudioObject)$/i.test(type))) {
        const title = scalar(field(row, 'name'));
        const audio = types.some(type => typeof type === 'string' && /AudioObject$/i.test(type));
        const poster = strings(field(row, 'thumbnailUrl') ?? field(row, 'thumbnail')).map(p =>
          typeof p === 'string' ? p : p?.contentUrl || p?.url || p?.['@id']).find(p => mediaUrl(p));
        for (const variant of [row, ...strings(field(row, 'encoding'))]) {
          if (!variant || typeof variant !== 'object') continue;
          const format = scalar(field(variant, 'encodingFormat') ?? field(row, 'encodingFormat'));
          for (const entry of strings(field(variant, 'contentUrl'))) {
            const uri = typeof entry === 'string' ? entry : entry?.['@id'];
            const url = typeof uri === 'string' && mediaUrl(uri);
            if (!url) continue;
            add(changes, url, {title: typeof title === 'string' ? title : '', mime: schemaMime(format, audio), poster,
              width: dimension(scalar(field(variant, 'width') ?? field(row, 'width'))), height: dimension(scalar(field(variant, 'height') ?? field(row, 'height'))),
              duration: schemaDuration(field(row, 'duration'))}, 2);
          }
        }
      }
      for (const child of Object.values(row)) {
        if (child && typeof child === 'object' && pending.length < budget.nodes) pending.push(child);
      }
    }
  }

  function inspectMeta(element, changes) {
    const key = (element.getAttribute('property') || element.getAttribute('name') || '').toLowerCase();
    const group = key.startsWith('og:audio') ? 'og:audio' : key.startsWith('og:video') ? 'og:video' : 'twitter:player:stream';
    const typeKey = group + (group.startsWith('og:') ? ':type' : ':content_type');
    const selectMeta = name => 'meta[property="' + name + '" i],meta[name="' + name + '" i]';
    const names = group.startsWith('og:') ? [group, group + ':url', group + ':secure_url'] : [group];
    const mime = document.querySelector(selectMeta(typeKey))?.content;
    if (mime && /^text\/html\b/i.test(mime)) return;
    const fields = {mime, title: document.title, poster: socialImage()};
    if (names.includes(key)) add(changes, mediaUrl(element.content), fields, 1);
    else if (key === typeKey) {
      for (const source of document.querySelectorAll(names.map(selectMeta).join(','))) {
        add(changes, mediaUrl(source.content), fields, 1);
      }
    }
  }

  function inspect(element, changes, budget) {
    if (element.localName === 'video' || element.localName === 'audio') {
      inspectPlayer(element, changes);
    } else if (element.localName === 'source' || element.localName === 'track') {
      const parent = element.parentElement;
      if (parent && ['video', 'audio'].includes(parent.localName)) inspectPlayer(parent, changes);
    } else if (element.localName === 'a') {
      const url = mediaUrl(element.getAttribute('href'));
      const mime = element.getAttribute('type') || '';
      if (!url || !(linkExtension.test(url.pathname) || /^(?:audio\/|video\/|application\/(?:dash\+xml|(?:vnd\.apple\.|x-)?mpegurl))/i.test(mime))) return;
      const title = element.getAttribute('download') || element.getAttribute('title') || '';
      const image = element.querySelector('img');
      add(changes, url, { title, mime, poster: image?.currentSrc || image?.getAttribute('src') }, 2);
    } else if (element.localName === 'meta') {
      inspectMeta(element, changes);
    } else if (element.localName === 'link') {
      add(changes, mediaUrl(element.getAttribute('href')), {mime: element.type, title: element.title}, 1);
    } else if (instagram && element.localName === 'script' && element.type.toLowerCase() === 'application/json') {
      if (/"(?:video_dash_manifest|video_versions|video_url)"/.test(element.textContent)) instagramDirty = true;
    } else if (element.localName === 'script') {
      inspectSchema(element, changes, budget);
    }
  }

  function visibleInstagramPermalink() {
    for (const video of document.querySelectorAll('article video,[role="article"] video')) {
      if (video.paused) continue;
      const rect = video.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) continue;
      const article = video.closest('article,[role="article"]');
      const dateLink = article.querySelector('time')?.closest('a[href]');
      for (const a of [dateLink, ...article.querySelectorAll('a[href*="/reel/"],a[href*="/p/"]')]) {
        const url = mediaUrl(a?.href);
        if (url?.origin === location.origin && /\/(?:p|reel)\/[\w-]{5,64}\/?$/.test(url.pathname)) return url.href;
      }
    }
  }

  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    checkPage();
    const changes = new Map();
    const budget = {characters: 1024 * 1024, nodes: 5000};
    for (const {url, mime} of timedMedia.values()) add(changes, url, {mime}, 0);
    timedMedia.clear();
    // An inserted container and its descendants can appear in the same mutation delivery.
    for (const root of roots) {
      if (!root.isConnected) continue;
      let parent = root.parentNode;
      while (parent && !roots.has(parent)) parent = parent.parentNode;
      if (parent) continue;
      if (root.matches?.(selector)) inspect(root, changes, budget);
      for (const element of root.querySelectorAll(selector)) inspect(element, changes, budget);
    }
    roots.clear();
    // The worker displays the newest entries first, so actual players should arrive last.
    const items = Array.from(changes.values()).sort((a, b) => Number(a.player) - Number(b.player)).map(entry => entry.item);
    try {
      let instagramMessage;
      if (instagramDirty) {
        instagramMessage = {type:'INSTAGRAM_MEDIA', permalink:visibleInstagramPermalink(), lookup:instagramLookup};
        instagramLookup = false;
        instagramDirty = false;
      }
      const players = document.querySelectorAll('video, audio');
      const only = players.length === 1 ? players[0] : null;
      const pageCaptions = only && (only.currentSrc || only.getAttribute('src') || '').startsWith('blob:') ? captionsOf(only) : [];
      const serialized = JSON.stringify(pageCaptions);
      const pageChanged = serialized !== lastPageCaptions;
      lastPageCaptions = serialized;
      for (let i = 0; i < items.length || (i === 0 && pageChanged); i += 32) {
        const message = { type: 'DISCOVER', items: items.slice(i, i + 32) };
        if (i === 0 && pageChanged) message.pageCaptions = pageCaptions;
        await api.runtime.sendMessage(message);
      }
      if (instagramMessage) await api.runtime.sendMessage(instagramMessage);
    } catch {
      // The document may survive an extension reload. A rescan can submit fresh results.
    }
  }

  function enqueue(root) {
    if (!root || (root.nodeType !== Node.ELEMENT_NODE && root !== document)) return;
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
    checkPage();
    seen.clear();
    instagramDirty = instagram;
    instagramLookup = instagram;
    collectResources(performance.getEntriesByType('resource'));
    lastPageCaptions = null;
    roots.clear();
    roots.add(document);
    return flush();
  }

  // Resource Timing also sees completed fetches when the extension opened after playback began.
  function collectResources(entries) {
    for (const entry of entries) {
      const status = entry.responseStatus;
      if (entry.startTime < resourceSince || (status && (status < 200 || status >= 300 || status === 204 || status === 205))) continue;
      const mime = entry.contentType || '';
      const url = mediaUrl(entry.name);
      // The worker checks MIME and extension together, including text/plain HLS and XML DASH.
      if (!url || (!linkExtension.test(url.pathname) && !/^(?:audio\/|video\/|application\/(?:dash\+xml|(?:vnd\.apple\.|x-)?mpegurl|mp4))/i.test(mime))) continue;
      if (url.searchParams.has('bytestart') || url.searchParams.has('byteend') || /^(?:bytes=)?\d+-\d*$/i.test(url.searchParams.get('range') || '')) continue;
      timedMedia.set(url.href, {url, mime});
    }
    if (timedMedia.size && timer === undefined) timer = setTimeout(flush, 100);
  }

  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target.matches(selector)) enqueue(record.target);
        else if (record.target.localName === 'img') enqueue(record.target.closest('a[href]'));
      } else {
        for (const node of record.addedNodes) enqueue(node);
        if (record.target.localName === 'script' && record.target.matches(selector)) enqueue(record.target);
        else if (record.removedNodes.length && ['video', 'audio'].includes(record.target.localName)) enqueue(record.target);
        else if (Array.from(record.removedNodes).some(node => node.matches?.('video, audio') || node.querySelector?.('video, audio'))) enqueue(document);
      }
    }
  }).observe(document, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['src', 'srcset', 'poster', 'type', 'href', 'content', 'property', 'name', 'rel', 'as', 'download', 'title', 'aria-label', 'kind', 'label', 'srclang', 'default'],
  });
  for (const event of ['loadstart', 'loadedmetadata', 'durationchange', 'resize', 'emptied', 'play']) {
    document.addEventListener(event, ({ target }) => {
      if (target.localName === 'video' || target.localName === 'audio') {
        if (instagram && event === 'play') instagramDirty = true;
        enqueue(target);
      }
    }, true);
  }
  let pageUrl = location.href.split('#', 1)[0];
  function checkPage() {
    const next = location.href.split('#', 1)[0];
    if (next === pageUrl) return;
    pageUrl = next;
    seen.clear();
    timedMedia.clear();
    resourceSince = performance.now();
    instagramDirty = instagram;
    instagramLookup = instagram;
    lastPageCaptions = '[]';
    enqueue(document);
  }
  window.navigation?.addEventListener('navigatesuccess', checkPage);
  window.addEventListener('popstate', checkPage);
  window.addEventListener('pageshow', event => {
    if (event.persisted) { seen.clear(); enqueue(document); }
  });
  api.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type === 'PLAYLIST_ENTRIES') {
      const entries = [];
      if (/^(?:(?:www|m|music)\.)?youtube\.com$/i.test(location.hostname) && new URL(location.href).searchParams.has('list')) {
        const list = new URL(location.href).searchParams.get('list'), videos = new Map();
        for (const link of document.querySelectorAll('a[href*="watch?"]')) {
          const url = mediaUrl(link.href), id = url?.searchParams.get('v');
          if (!id || !/^[\w-]{11}$/.test(id) || url.pathname !== '/watch' || !/^(?:(?:www|m|music)\.)?youtube\.com$/i.test(url.hostname)) continue;
          const row = link.closest('ytd-playlist-video-renderer,ytd-playlist-panel-video-renderer,ytm-playlist-video-renderer,ytm-playlist-panel-video-renderer');
          if (!row && url.searchParams.get('list') !== list) continue;
          const title = row?.querySelector('#video-title')?.textContent.trim() || link.title || link.textContent.trim() || link.getAttribute('aria-label');
          const entry = videos.get(id);
          if (entry) entry.title ||= title;
          else videos.set(id, {url:'https://www.youtube.com/watch?v=' + id, title, kind:'watch'});
        }
        for (const entry of videos.values()) entries.push(entry);
      }
      reply(entries); return false;
    }
    if (message?.type === 'PREVIEW_ART') {
      reply({pictures: artworkFor(message.url, message.soleStream)});
      return false;
    }
    if (message?.type !== 'RESCAN') return;
    rescan().then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  });
  globalThis[installKey] = rescan;
  collectResources(performance.getEntriesByType('resource'));
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('resource')) {
    new PerformanceObserver(list => collectResources(list.getEntries())).observe({type:'resource'});
  }
  enqueue(document);
})();
