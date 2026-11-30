(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const installKey = Symbol.for('reelcatch.mediaScanner');
  if (globalThis[installKey]) {
    globalThis[installKey]();
    return;
  }

  const instagram = /^(?:(?:www|m)\.)?instagram\.com$/i.test(location.hostname);
  const pornhub = /(^|\.)pornhub\.(com|org|net)$/i.test(location.hostname);
  const eporner = /^(?:www\.)?eporner\.com$/i.test(location.hostname);
  const selector = ['video', 'audio', 'source', 'track', 'a[href]', 'meta[property^="og:video" i]', 'meta[property^="og:audio" i]',
    'meta[name^="og:video" i]', 'meta[name^="og:audio" i]', '[itemprop~="contentUrl" i]',
    'meta[name^="twitter:player:stream" i]', 'meta[property^="twitter:player:stream" i]',
    'script[type="application/ld+json" i]', 'script[type="application/json" i]', '[data-setup]', '[data-sources]',
    '[data-video-src]', '[data-video-url]', '[data-hls-src]', '[data-dash-src]', 'iframe[src]', 'embed[src]', 'object[data]', 'iframe[data-src]', 'embed[data-src]',
    'link[rel~="preload" i][as="video" i]', 'link[rel~="preload" i][as="audio" i]'].join(',');
  const linkExtension = /\.(?:3g[2p]|aac|aiff?|asf|avi|flac|flv|m3u8|m4[av]|mk[av]|mov|mp[34deg]|mpeg|ogg|og[av]|opus|vob|wav|web[am]|wm[av])$/i;
  const mimeAliases = new Map(Object.entries({mp3: 'audio/mpeg', aac: 'audio/aac', flac: 'audio/flac', mov: 'video/quicktime',
    m3u8: 'application/vnd.apple.mpegurl', hls: 'application/vnd.apple.mpegurl', mpd: 'application/dash+xml', dash: 'application/dash+xml'}));
  const seen = new Map();
  const roots = new Set();
  const shadowRoots = new Map();
  const waitingTags = new Set();
  const timedMedia = new Map();
  let resourceSince = 0, instagramDirty = instagram, instagramLookup = false;
  let pornhubDirty = pornhub;
  let epornerDirty = eporner;
  let timer;
  let lastScan;
  let lastPageCaptions = '[]';
  let lastFacts;
  let sawFragments = false;

  function mediaUrl(value) {
    if (typeof value !== 'string' || !value.trim() || value.startsWith('#') || value.length > 16384) return null;
    try {
      const url = new URL(value, document.baseURI);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      url.hash = '';
      return url;
    } catch {
      return null;
    }
  }

  function mediaHint(url, mime) {
    if (!url) return false;
    return linkExtension.test(url.pathname) || /^(?:audio\/|video\/|application\/(?:dash\+xml|(?:vnd\.apple\.|x-)?mpegurl|mp4))/i.test(mime || '') ||
      (url.search && ['filename','file','download'].some(key => linkExtension.test(url.searchParams.get(key) || '') && !/[:/\\]/.test(url.searchParams.get(key))));
  }

  function add(changes, url, fields, rank, player = false) {
    if (!url) return;
    changes.observed?.add(url.href);
    const previous = seen.get(url.href);
    const item = { ...previous?.item, url: url.href };
    if (fields.playingType) item.playingType = fields.playingType;
    if (fields.hasAudio) item.hasAudio = true;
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
    if (fields.alternatives && JSON.stringify(fields.alternatives) !== JSON.stringify(item.alternatives || [])) item.alternatives = fields.alternatives;
    // Keep the most informative metadata across repeated events and source tags.
    player = player || Boolean(previous?.player);
    if (previous && player === previous.player && titleRank === previous.titleRank && Object.keys(item).every(key => item[key] === previous.item[key])) return;
    const entry = { item, titleRank, player };
    seen.delete(url.href);
    seen.set(url.href, entry);
    if (seen.size > 512) seen.delete(seen.keys().next().value);
    changes.set(url.href, entry);
  }

  // Only a single player's declared source list establishes that these encodings are alternatives.
  function addSources(changes, sources, fields, rank, player = false) {
    const variants = new Map();
    for (const source of sources) {
      const url = mediaUrl(source.src);
      if (!mediaHint(url, source.mime)) {
        if (player && url) add(changes, url, {...fields, mime:source.mime}, rank, true);
        continue;
      }
      add(changes, url, {...fields, mime:source.mime, width:source.width, height:source.height}, rank, player);
      variants.set(url.href, {url:url.href, mime:source.mime, width:source.width, height:source.height});
    }
    const choices = [...variants.values()];
    if (choices.length < 2) return;
    const adaptive = s => /(?:mpegurl|dash\+xml)/i.test(s.mime || '') || /\.(?:m3u8|mpd)$/i.test(new URL(s.url).pathname);
    const videos = choices.filter(s => !/^audio\//i.test(s.mime) && (s.height || /^video\//i.test(s.mime) || /\.(?:mp4|m4v|webm|mkv|mov|ogv)$/i.test(new URL(s.url).pathname)));
    const primary = choices.find(adaptive) || (videos.length ? videos : choices).reduce((best, s) => (s.height || 0) > (best.height || 0) ? s : best);
    add(changes, mediaUrl(primary.url), {alternatives:choices}, rank, player);
  }

  function elementSources(element) {
    const mime = element.getAttribute('type') || element.getAttribute('data-type') || '';
    const size = element.getAttribute('size') || element.getAttribute('label') || element.getAttribute('data-res') || '';
    const height = Number(/^(\d{2,5})p?$/.exec(size)?.[1]) || undefined;
    return ['src','data-src','data-lazy-src','data-original'].map(attr => ({src:element.getAttribute(attr), mime, height})).filter(s => s.src);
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
    const fields = { title: title || document.title, captions: captionsOf(player), poster: player.getAttribute('poster') || player.getAttribute('data-poster') };
    const rank = title ? 3 : 1;
    const current = mediaUrl(player.currentSrc);
    const source = mediaUrl(player.getAttribute('src'));
    add(changes, source, { ...fields, mime: player.getAttribute('type') }, rank, true);
    const children = Array.from(player.children).filter(child => child.localName === 'source').flatMap(elementSources);
    // A playlist can reuse its element and leave old <source> children behind when src changes.
    addSources(changes, children.length ? children : elementSources(player), fields, rank, true);
    const playingType = current && player.readyState >= 1 && !player.mediaKeys && !mediaHint(current, player.getAttribute('type'))
      ? (player.videoWidth ? 'video' : player.localName === 'audio' ? 'audio' : undefined) : undefined;
    const hasAudio = player.audioTracks?.length > 0 || player.mozHasAudio === true || player.webkitAudioDecodedByteCount > 0;
    add(changes, current, { ...fields, playingType, hasAudio, width: player.videoWidth, height: player.videoHeight, duration: player.duration }, rank, true);
  }

  function allPlayers(selector) {
    return [document, ...shadowRoots.keys()].flatMap(root => [...root.querySelectorAll(selector)]);
  }

  function socialImage() {
    if (allPlayers('video, audio').length > 1) return;
    const declared = document.querySelectorAll('meta[property="og:video" i],meta[name="twitter:player:stream" i]');
    if (new Set(Array.from(declared, meta => meta.content)).size > 1) return;
    for (const selector of ['meta[property="og:image:secure_url" i]', 'meta[property="og:image" i]', 'meta[name="twitter:image" i]', 'meta[property="twitter:image" i]']) {
      const url = mediaUrl(document.querySelector(selector)?.content);
      if (url) return url.href;
    }
  }

  function artworkFor(url, soleStream) {
    const videos = allPlayers('video');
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

  function inspectConfig(raw, changes, sourceArray = false) {
    if (!raw || raw.length > 2 * 1024 * 1024 || (!sourceArray && !/"(?:sources|playlist|file)"\s*:/.test(raw))) return;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    const pending = [sourceArray && Array.isArray(data) ? {sources:data} : data];
    while (pending.length) {
      const row = pending.pop();
      if (!row || typeof row !== 'object' || row.drm || row.keySystems || row.is_drm_protected) continue;
      const sources = Array.isArray(row.sources) ? row.sources : typeof row.file === 'string' ? [row] : [];
      if (sources.length) {
        const variants = [];
        for (const entry of sources) {
          const s = typeof entry === 'string' ? {src:entry} : entry;
          if (!s || s.drm || s.keySystems || s.licenseUrl) continue;
          const src = s.file || s.src || s.url;
          const height = Number(s.height) || Number(/^(\d{2,5})p?$/i.exec(s.label || s.size || '')?.[1]) || undefined;
          variants.push({src, mime:schemaMime(s.type || s.mimeType, false), width:Number(s.width) || undefined, height});
        }
        addSources(changes, variants, {title:typeof row.title === 'string' ? row.title : '', poster:row.poster || row.image}, 2);
      }
      for (const [key, value] of Object.entries(row)) {
        if (!value || typeof value !== 'object' || /^(?:sources|advertising|ads|tracks|thumbnails|recommendations|related)$/i.test(key)) continue;
        pending.push(value);
      }
    }
  }

  function inspect(element, changes, budget) {
    if (instagram && (element.localName === 'video' || (element.localName === 'a' && /\/(?:p|reels?|tv)\//.test(element.href)))) instagramDirty = true;
    const setup = element.getAttribute('data-setup');
    if (setup) inspectConfig(setup, changes);
    const sources = element.getAttribute('data-sources');
    if (sources) inspectConfig(sources, changes, true);
    if (element.matches('[itemprop~="contentUrl" i]')) {
      const scope = element.closest('[itemscope]');
      const types = scope?.getAttribute('itemtype') || '';
      if (/(?:^|\s)https?:\/\/schema\.org\/(?:VideoObject|AudioObject)(?:\s|$)/i.test(types)) {
        const value = el => el?.getAttribute('content') || el?.getAttribute('href') || el?.getAttribute('src') || el?.textContent.trim();
        const prop = name => value(scope.querySelector('[itemprop~="' + name + '" i]'));
        const url = mediaUrl(value(element));
        add(changes, url, {title:prop('name'), poster:prop('thumbnailUrl'), mime:schemaMime(prop('encodingFormat'), /AudioObject/i.test(types))}, 2);
      }
    }
    for (const [attr, mime] of [['data-video-src',''],['data-video-url',''],['data-hls-src','application/vnd.apple.mpegurl'],['data-dash-src','application/dash+xml']]) {
      const url = mediaUrl(element.getAttribute(attr));
      if (mediaHint(url, mime)) add(changes, url, {mime, title:element.title, poster:element.getAttribute('poster')}, 1);
    }
    if (element.localName === 'video' || element.localName === 'audio') {
      inspectPlayer(element, changes);
    } else if (element.localName === 'source' || element.localName === 'track') {
      const parent = element.parentElement;
      if (parent && ['video', 'audio'].includes(parent.localName)) inspectPlayer(parent, changes);
    } else if (element.localName === 'a') {
      const url = mediaUrl(element.getAttribute('href'));
      const mime = element.getAttribute('type') || '';
      if (!mediaHint(url, mime)) return;
      const title = element.getAttribute('download') || element.getAttribute('title') || '';
      const image = element.querySelector('img');
      add(changes, url, { title, mime, poster: image?.currentSrc || image?.getAttribute('src') }, 2);
    } else if (element.localName === 'meta') {
      inspectMeta(element, changes);
    } else if (element.localName === 'link') {
      add(changes, mediaUrl(element.getAttribute('href')), {mime: element.type, title: element.title}, 1);
    } else if (element.localName === 'script' && element.type.toLowerCase() === 'application/json') {
      if (instagram) instagramDirty = true;
      else inspectConfig(element.textContent, changes);
    } else if (element.localName === 'script' && element.type.toLowerCase() === 'application/ld+json') {
      inspectSchema(element, changes, budget);
    } else if (element.localName.includes('-') || ['iframe','embed','object'].includes(element.localName)) {
      const url = mediaUrl(element.getAttribute(element.localName === 'object' ? 'data' : 'src') || element.getAttribute('data-src'));
      const mime = element.getAttribute('type');
      if (mediaHint(url, mime)) add(changes, url, {mime, title:element.title, poster:element.getAttribute('poster')}, 1);
    }
  }

  function instagramLinks() {
    const links = new Set(), videoLinks = new Set(), articles = new Map();
    for (const a of document.querySelectorAll('main a[href],article a[href],[role="main"] a[href],[role="article"] a[href]')) {
      const url = mediaUrl(a.href);
      if (url?.origin !== location.origin || !/\/(?:p|reels?|tv)\/[\w-]{5,64}\/?$/.test(url.pathname)) continue;
      const article = a.closest('article,[role="article"]');
      const hasPlayer = article?.querySelector('video');
      if (!a.querySelector('time,img,video') && !hasPlayer) continue;
      const link = url.origin + url.pathname;
      links.add(link);
      if (hasPlayer) {
        if (!articles.has(article)) articles.set(article, new Set());
        articles.get(article).add(link);
      }
      if (a.querySelector('video') || (a.querySelector('time') && hasPlayer)) videoLinks.add(link);
    }
    for (const urls of articles.values()) if (urls.size === 1) videoLinks.add(urls.values().next().value);
    return {permalinks:[...links], videoLinks:[...videoLinks]};
  }

  function scanTree(root, changes, budget) {
    const trees = [root];
    for (const tree of trees) {
      if (tree.matches?.(selector)) inspect(tree, changes, budget);
      for (const el of tree.querySelectorAll(selector)) inspect(el, changes, budget);
      const visitHost = el => {
        if (el.localName?.includes('-') && (el.getAttribute?.('src') || el.getAttribute?.('data-src')) && !el.matches(selector)) inspect(el, changes, budget);
        if (el.shadowRoot) {
          if (!shadowRoots.has(el.shadowRoot)) shadowRoots.set(el.shadowRoot, observeTree(el.shadowRoot));
          trees.push(el.shadowRoot);
        } else if (el.localName?.includes('-') && globalThis.customElements && !waitingTags.has(el.localName) && !customElements.get(el.localName)) {
          // Components can upgrade after their host was already scanned.
          const tag = el.localName;
          waitingTags.add(tag);
          customElements.whenDefined(tag).then(() => { waitingTags.delete(tag); enqueue(document); }).catch(() => waitingTags.delete(tag));
        }
      };
      visitHost(tree);
      for (const el of tree.querySelectorAll('*')) visitHost(el);
    }
  }

  async function flush(reportSources = false) {
    clearTimeout(timer);
    timer = undefined;
    checkPage();
    const changes = new Map();
    const budget = {characters: 1024 * 1024, nodes: 5000};
    for (const {url, mime} of timedMedia.values()) add(changes, url, {mime}, 0);
    timedMedia.clear();
    if (reportSources) changes.observed = new Set();
    // An inserted container and its descendants can appear in the same mutation delivery.
    for (const root of roots) {
      if (!root.isConnected) continue;
      let parent = root.parentNode;
      while (parent && !roots.has(parent)) parent = parent.parentNode;
      if (parent) continue;
      scanTree(root, changes, budget);
    }
    roots.clear();
    // The worker displays the newest entries first, so actual players should arrive last.
    const items = Array.from(changes.values()).sort((a, b) => Number(a.player) - Number(b.player)).map(entry => entry.item);
    const readPornhub = pornhubDirty;
    pornhubDirty = false;
    const readEporner = epornerDirty && /^\/(?:video-|embed\/|hd-porn\/)/.test(location.pathname);
    epornerDirty = false;
    try {
      let instagramMessage;
      if (instagramDirty) {
        instagramMessage = {type:'INSTAGRAM_MEDIA', ...instagramLinks(), lookup:instagramLookup};
        instagramLookup = false;
        instagramDirty = false;
      }
      const players = allPlayers('video, audio');
      const facts = {
        player: players.length > 0,
        started: players.some(p => p.paused === false || p.currentTime > 0),
        temporary: players.some(p => !!p.srcObject || /^(?:blob|mediasource):/.test(p.currentSrc || p.getAttribute('src') || '')),
        protected: players.some(p => !!p.mediaKeys),
        fragments: sawFragments
      };
      const factString = JSON.stringify(facts);
      const factsChanged = lastFacts !== factString;
      lastFacts = factString;
      const only = players.length === 1 ? players[0] : null;
      const pageCaptions = only && (only.currentSrc || only.getAttribute('src') || '').startsWith('blob:') ? captionsOf(only) : [];
      const serialized = JSON.stringify(pageCaptions);
      const pageChanged = serialized !== lastPageCaptions;
      lastPageCaptions = serialized;
      for (let i = 0; i < items.length || (i === 0 && (pageChanged || factsChanged)); i += 32) {
        const message = { type: 'DISCOVER', items: items.slice(i, i + 32) };
        if (i === 0 && factsChanged) message.facts = facts;
        if (i === 0 && pageChanged) message.pageCaptions = pageCaptions;
        await api.runtime.sendMessage(message);
      }
      if (instagramMessage) await api.runtime.sendMessage(instagramMessage);
      if (readEporner) {
        const links = [...document.querySelectorAll('a[href*="/dload/"]')].map(a=>a.href);
        const meta = name => document.querySelector('meta[property="'+name+'"]')?.content;
        const response = await api.runtime.sendMessage({type:'EPORNER_MEDIA',links,title:meta('og:title') || document.title,
          poster:meta('og:image') || document.querySelector('video[poster]')?.poster});
        if (reportSources) for (const url of response?.data || []) changes.observed.add(url);
      }
      if (readPornhub) {
        const response = await api.runtime.sendMessage({type:'PORNHUB_MEDIA'});
        if (reportSources) for (const url of response?.data || []) changes.observed.add(url);
      }
    } catch {
      // The document may survive an extension reload. A rescan can submit fresh results.
    }
    if (reportSources) return [...changes.observed];
  }

  function enqueue(root) {
    if (!root || (root.nodeType !== Node.ELEMENT_NODE && root !== document)) return;
    if (root !== document && !root.firstElementChild && !root.shadowRoot && !root.localName?.includes('-') && !root.matches(selector)) return;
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

  function rescan(reportSources = false) {
    checkPage();
    seen.clear();
    instagramDirty = instagram;
    epornerDirty = eporner;
    pornhubDirty = pornhub;
    instagramLookup = instagram;
    collectResources(performance.getEntriesByType('resource'));
    lastPageCaptions = null;
    lastFacts = null;
    roots.clear();
    roots.add(document);
    return flush(reportSources);
  }

  // Resource Timing also sees completed fetches when the extension opened after playback began.
  function collectResources(entries) {
    for (const entry of entries) {
      const status = entry.responseStatus;
      if (entry.startTime < resourceSince || (status && (status < 200 || status >= 300 || status === 204 || status === 205))) continue;
      const mime = entry.contentType || '';
      const url = mediaUrl(entry.name);
      if (!sawFragments && url && !['script','img','css','link'].includes(entry.initiatorType) &&
          /\.(?:m4s|cmfv|cmfa|m2ts|ts)$/i.test(url.pathname) && !/(?:javascript|ecmascript|text\/html)/i.test(mime)) {
        sawFragments = true;
        if (timer === undefined) timer = setTimeout(flush, 100);
      }
      // The worker checks MIME and extension together, including text/plain HLS and XML DASH.
      if (!mediaHint(url, mime)) continue;
      if (url.searchParams.has('bytestart') || url.searchParams.has('byteend') || /^(?:bytes=)?\d+-\d*$/i.test(url.searchParams.get('range') || '')) continue;
      timedMedia.set(url.href, {url, mime});
    }
    if (timedMedia.size && timer === undefined) timer = setTimeout(flush, 100);
  }

  function onMutations(records) {
    if (shadowRoots.size && records.some(record => record.removedNodes.length)) {
      for (const [root, stop] of shadowRoots) if (!root.host.isConnected) { stop(); shadowRoots.delete(root); }
    }
    for (const record of records) {
      if (record.target.shadowRoot && !shadowRoots.has(record.target.shadowRoot)) enqueue(record.target);
      if (record.type === 'attributes') {
        if (record.target.matches(selector) || record.target.localName?.includes('-')) enqueue(record.target);
        else if (record.target.localName === 'img') enqueue(record.target.closest('a[href]'));
      } else {
        for (const node of record.addedNodes) {
          const script = node.localName === 'script' ? node : record.target;
          if (pornhub && script.localName === 'script' && script.textContent.includes('mediaDefinitions')) {
            pornhubDirty = true;
            enqueue(document);
          } else enqueue(node);
        }
        if (record.target.localName === 'script' && record.target.matches(selector)) enqueue(record.target);
        else if (record.removedNodes.length && ['video', 'audio'].includes(record.target.localName)) enqueue(record.target);
        else if (Array.from(record.removedNodes).some(node => node.matches?.('video, audio') || node.querySelector?.('video, audio'))) enqueue(document);
      }
    }
  }
  function observeTree(tree) {
    const observer = new MutationObserver(onMutations);
    observer.observe(tree, {subtree:true, childList:true, attributes:true,
      attributeFilter:['src','srcset','data','poster','type','href','content','property','name','rel','as','download','title','aria-label',
        'kind','label','size','srclang','default','itemprop','itemtype','data-src','data-lazy-src','data-original','data-poster','data-type','data-res',
        'data-video-src','data-video-url','data-hls-src','data-dash-src','data-sources','data-setup']});
    const events = ['loadstart','loadedmetadata','durationchange','resize','emptied','play','encrypted','playing'];
    const onMedia = ({target, type}) => {
      if (target.localName !== 'video' && target.localName !== 'audio') return;
      if (instagram) { instagramDirty = true; if (type === 'play') instagramLookup = true; }
      if (pornhub && (type === 'loadedmetadata' || type === 'play')) pornhubDirty = true;
      enqueue(target);
    };
    for (const type of events) tree.addEventListener(type, onMedia, true);
    return () => {
      observer.disconnect();
      for (const type of events) tree.removeEventListener(type, onMedia, true);
    };
  }
  let pageUrl = location.href.split('#', 1)[0];
  function checkPage() {
    const next = location.href.split('#', 1)[0];
    if (next === pageUrl) return;
    pageUrl = next;
    seen.clear();
    timedMedia.clear();
    resourceSince = performance.now();
    sawFragments = false;
    lastFacts = null;
    instagramDirty = instagram;
    epornerDirty = eporner;
    pornhubDirty = pornhub;
    instagramLookup = instagram;
    lastPageCaptions = '[]';
    enqueue(document);
  }
  window.navigation?.addEventListener('navigatesuccess', checkPage);
  window.addEventListener('popstate', checkPage);
  // Chromium's isolated world can lack a custom-element registry. Recheck upgrades on
  // page load and immediately when a person interacts with a newly attached shadow tree.
  if (document.readyState !== 'complete') window.addEventListener('load', () => { pornhubDirty = pornhub; enqueue(document); }, {once:true});
  for (const type of ['pointerdown','focusin']) document.addEventListener(type, event => {
    for (const node of event.composedPath()) if (node.shadowRoot && !shadowRoots.has(node.shadowRoot)) enqueue(node);
  }, true);
  window.addEventListener('pageshow', event => {
    if (event.persisted) { seen.clear(); pornhubDirty = pornhub; enqueue(document); }
  });
  api.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type === 'SCANNER_DOCUMENT') { reply({active:!document.prerendering}); return false; }
    if (message?.type === 'PREVIEW_ART') {
      reply({pictures: artworkFor(message.url, message.soleStream)});
      return false;
    }
    if (message?.type !== 'RESCAN') return;
    if (!message.token || lastScan?.token !== message.token) lastScan = {token:message.token, result:rescan(message.reportSources === true)};
    lastScan.result.then(observed => reply(observed ? {ok:true, observed} : {ok:true}), () => reply({ok:false}));
    return true;
  });
  globalThis[installKey] = rescan;
  observeTree(document);
  collectResources(performance.getEntriesByType('resource'));
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('resource')) {
    new PerformanceObserver(list => collectResources(list.getEntries())).observe({type:'resource'});
  }
  enqueue(document);
})();
