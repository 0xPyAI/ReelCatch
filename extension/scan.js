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
  const vimeo = location.hostname === 'player.vimeo.com';
  const ccc = location.origin === 'https://media.ccc.de';
  const sitePublisher = ccc || /(?:^|\.)(?:facebook\.com|fb\.watch|threads\.(?:net|com)|tiktok\.com|bilibili\.(?:com|tv)|vk\.(?:com|ru)|vkvideo\.ru|kick\.com|ok\.ru|canva\.com|iq\.com|twitcasting\.tv|sociofyme\.com|chaturbate\.(?:com|eu|global)|osmosis\.org)$/i.test(location.hostname);
  const taiav = /(?:^|\.)taiav\.com$/i.test(location.hostname);
  const libraryPlayer = '.jwplayer[id],.video-js[id],video-js[id]';
  const selector = [libraryPlayer, 'video', 'audio', 'source', 'track', 'a[href]', 'meta[property^="og:video" i]', 'meta[property^="og:audio" i]',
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
  let vimeoDirty = vimeo;
  let publisherDirty = sitePublisher, publisherAfter = 0, publisherTimer;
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

  function schemaContentUrl(value) {
    if (!ccc || !/^\/v\/[\w-]+\/?$/.test(location.pathname) || typeof value !== 'string' ||
        !/^(?:\.\/)?[^/?#\\]+\.(?:mp4|webm|m4v|ogv|mp3|m4a|ogg|opus)$/i.test(value)) return value;
    const players = document.querySelectorAll('.player video');
    if (players.length !== 1 || !/^\d{1,17}$/.test(players[0].getAttribute('data-id') || '')) return value;
    const main = players[0].closest('main');
    if (!main || main.querySelectorAll('.downloads').length !== 1) return value;
    const basename = value.replace(/^\.\//, '');
    const matches = new Set();
    for (const link of main.querySelectorAll('.downloads a.download[href]')) {
      const url = mediaUrl(link.href);
      if (url?.origin === 'https://cdn.media.ccc.de' && url.pathname.split('/').at(-1) === basename) matches.add(url.href);
    }
    if (!matches.size) return value;
    return matches.size === 1 ? matches.values().next().value : '';
  }

  // A thumbnail tile links to another page of the same site. A clip that an element in the tile names
  // is that page's hover preview, not media of this page.
  let inspecting = null, tileLink;
  const hoverChanges = new Map();
  function tilePage(element) {
    const link = element.parentElement?.closest?.('a[href]');
    if (!link) return '';
    const url = mediaUrl(link.getAttribute('href')), here = mediaUrl(location.href);
    if (!url || !here || mediaHint(url, link.getAttribute('type'))) return '';
    const site = host => host.toLowerCase().replace(/^www\./, '');
    return site(url.hostname) === site(here.hostname) && url.href !== here.href ? url.href : '';
  }

  // The last press of the pointer, in page coordinates. As in IDM, the player that a person clicks or focuses is the one in use.
  let lastPress = null;
  document.addEventListener('pointerdown', event => {
    lastPress = {x: event.clientX + (globalThis.scrollX || 0), y: event.clientY + (globalThis.scrollY || 0)};
    if (timer === undefined) timer = setTimeout(flush, 100);
  }, {capture: true, passive: true});

  // The player that a person watches. A player in use comes first, then the largest video, preferring one that plays a long clip.
  // A short clip that plays first, such as an advertisement, weighs less, and so does a wide strip.
  // Hover previews in tiles, hidden players and players moved off the page do not count.
  function watchedPlayer() {
    let best, bestScore = 0;
    const left = globalThis.scrollX || 0, top = globalThis.scrollY || 0;
    for (const player of allPlayers('video')) {
      if (player.parentElement?.closest?.('a[href]') && tilePage(player)) continue;
      // A player without a source shows nothing yet, even when a script asked it to play.
      const address = player.currentSrc || player.getAttribute('src') || '';
      if (!address && !player.srcObject) continue;
      const box = player.getBoundingClientRect?.();
      if (!box || box.width < 200 || box.height < 112) continue;
      if (box.right + left <= 0 || box.bottom + top <= 0 || globalThis.getComputedStyle?.(player)?.visibility === 'hidden') continue;
      const inUse = player === document.activeElement || (!!lastPress && box.left + left <= lastPress.x && lastPress.x <= box.right + left &&
        box.top + top <= lastPress.y && lastPress.y <= box.bottom + top);
      const started = player.currentTime > 0 || (player.paused === false && player.readyState >= 2);
      const duration = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : 0;
      // A player in use comes before every other player. The others compare by size, playback and clip length.
      const score = (inUse ? 1e9 : 0) + box.width * box.height * (started ? 4 : 1) * (duration && duration < 45 ? 0.2 : 1) *
        (box.width >= box.height * 3 ? 0.25 : 1);
      if (score > bestScore) { bestScore = score; best = {player, box, inUse, started, duration, address}; }
    }
    if (!best) return null;
    const {player, box, inUse, started, duration, address} = best;
    return {src: mediaUrl(address)?.href || '', stream: !!player.srcObject || /^(?:blob|mediasource):/i.test(address),
      area: Math.round(box.width * box.height), inUse, started, duration: Math.round(duration)};
  }

  function add(changes, url, fields, rank, player = false) {
    if (!url) return;
    changes.observed?.add(url.href);
    const previous = seen.get(url.href);
    const item = { ...previous?.item, url: url.href };
    if (fields.playingType) item.playingType = fields.playingType;
    if (fields.hasAudio) item.hasAudio = true;
    // Only a URL that the page's script fetched, and no element or declaration named, stays marked as fetched.
    if (fields.fetched && !previous) item.fetched = true;
    else if (!fields.fetched) delete item.fetched;
    // Only page elements tell a hover preview. One element outside a tile makes the address media of this page.
    if (inspecting && tileLink === undefined) tileLink = tilePage(inspecting);
    const ownPage = Boolean(previous?.ownPage || (inspecting && !tileLink));
    if (inspecting && tileLink && !ownPage) item.thumbnailPreview = true;
    else if (ownPage && item.thumbnailPreview) item.thumbnailPreview = false;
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
    if (previous && player === previous.player && titleRank === previous.titleRank && ownPage === Boolean(previous.ownPage) &&
        Object.keys(item).length === Object.keys(previous.item).length && Object.keys(item).every(key => item[key] === previous.item[key])) return;
    const entry = { item, titleRank, player, ownPage };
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
    const fields = { title: title || document.title, captions: captionsOf(player), poster: player.getAttribute('poster') || player.getAttribute('data-poster') ||
      (taiav ? socialImage() : undefined) };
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
    if (taiav) for (const script of document.querySelectorAll('script:not([src])')) {
      const raw = script.textContent;
      if (!raw || raw.length > 1024 * 1024) continue;
      const declared = /["']thumbnail(?:Url|_url)["']\s*:\s*("(?:\\.|[^"\\])*"|'[^'\\\r\n]+')/i.exec(raw)?.[1];
      if (!declared) continue;
      try {
        const url = mediaUrl(declared.startsWith('"') ? JSON.parse(declared) : declared.slice(1,-1));
        if (url?.protocol === 'https:') return url.href;
      } catch { /* An incomplete script can arrive before its artwork. */ }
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

  function ignoresMedia(row) {
    return row.drm || row.keySystems || row.is_drm_protected || row.isDrmProtected ||
      row.contentProtection || row.protectionData || row.licenseUrl || row.licenseServerUrl;
  }

  function nonMediaType(value) {
    return typeof value === 'string' && /^(?:text\/(?:html|css|javascript)|image\/|application\/(?:json|ld\+json|pdf|javascript|xhtml\+xml))\b/i.test(value.trim());
  }

  const skipConfigKey = /^(?:@context|advertising|advertisements?|ads|adBreaks|adConfig|analytics|tracking|tracks|subtitles?|captions?|thumbnails?|images?|recommendations|related|license|licenses)$/i;

  function inspectSchema(script, changes, budget) {
    const raw = script.textContent;
    if (!raw || raw.length > 256 * 1024 || raw.length > budget.characters || !budget.nodes) return;
    budget.characters -= raw.length;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    const pending = [data], rows = [], byId = new Map(), restricted = [];
    const list = value => {
      const items = value?.['@list'] ?? value?.['@set'] ?? value;
      return Array.isArray(items) ? items : items == null ? [] : [items];
    };
    const field = (obj, name) => obj[name] ?? obj['schema:' + name] ?? obj['https://schema.org/' + name] ?? obj['http://schema.org/' + name];
    const scalar = value => value && typeof value === 'object' ? (value.value ?? value['@value']) : value;
    const dimension = value => typeof value === 'number' || typeof value === 'string' ? Number(value) : undefined;
    const schemaType = row => list(row['@type']).map(type => typeof type === 'string' &&
      /^(?:(?:https?:\/\/schema\.org\/)|schema:)?(VideoObject|AudioObject|MediaObject)$/i.exec(type)?.[1]?.toLowerCase()).filter(Boolean);
    const nodeId = value => {
      if (typeof value !== 'string' || !value || value.length > 16384) return '';
      if (value.startsWith('_:')) return value;
      try { return new URL(value, document.baseURI).href; } catch { return ''; }
    };
    while (pending.length && budget.nodes > 0) {
      const row = pending.pop();
      if (!row || typeof row !== 'object') continue;
      budget.nodes--;
      const id = nodeId(row['@id']);
      if (id && Object.keys(row).some(key => key !== '@id' && key !== '@context')) {
        byId.set(id, byId.has(id) ? {...byId.get(id), ...row} : row);
      }
      if (ignoresMedia(row)) { restricted.push(row); continue; }
      if (row['@type'] && schemaType(row).length) rows.push(row);
      for (const [key, child] of Object.entries(row)) {
        if (skipConfigKey.test(key)) continue;
        if (child && typeof child === 'object' && pending.length < budget.nodes) pending.push(child);
      }
    }
    // An @id names a node in this script's graph. Only contentUrl identifies the bytes to download.
    const resolve = value => byId.get(nodeId(typeof value === 'string' ? value : value?.['@id'])) ??
      (value && typeof value === 'object' ? value : null);
    const encodings = row => [...list(field(row, 'encoding')), ...list(field(row, 'associatedMedia'))];
    const blocked = new Set(restricted.map(resolve));
    for (const row of blocked) {
      for (const ref of encodings(row)) {
        const linked = resolve(ref);
        if (linked) blocked.add(linked);
      }
    }
    const owned = new Set();
    for (const row of rows) {
      const owner = resolve(row);
      for (const ref of encodings(owner)) {
        const linked = resolve(ref);
        if (linked && linked !== owner) owned.add(linked);
      }
    }
    const processed = new Set();
    // Visit owners before their named encodings, regardless of the order of @graph entries.
    const ordered = [...rows.filter(row => !owned.has(resolve(row))), ...rows.filter(row => owned.has(resolve(row)))];
    for (const row of ordered) {
      const owner = resolve(row);
      if (processed.has(owner) || blocked.has(owner) || ignoresMedia(owner)) continue;
      processed.add(owner);
      const types = schemaType(owner);
      const concrete = types.some(t => t === 'audioobject' || t === 'videoobject');
      const title = scalar(field(owner, 'name'));
      const poster = list(field(owner, 'thumbnailUrl') ?? field(owner, 'thumbnail')).map(value => {
        const image = resolve(value);
        return (image && (field(image, 'contentUrl') || field(image, 'url'))) || (typeof value === 'string' ? value : value?.['@id']);
      }).find(value => mediaUrl(value));
      const fields = {title:typeof title === 'string' ? title : '', poster, duration:schemaDuration(scalar(field(owner, 'duration')))};
      const variants = [], group = new Set([owner]);
      for (const variant of group) {
        if (!variant || blocked.has(variant) || ignoresMedia(variant) || (variant['@type'] && !schemaType(variant).length)) continue;
        processed.add(variant);
        for (const ref of encodings(variant)) {
          if (group.size >= 256) break;
          const linked = resolve(ref);
          if (linked) group.add(linked);
        }
        const format = scalar(field(variant, 'encodingFormat') ?? field(owner, 'encodingFormat'));
        if (nonMediaType(format)) continue;
        const mime = schemaMime(format, types.includes('audioobject') || schemaType(variant).includes('audioobject'));
        const width = dimension(scalar(field(variant, 'width') ?? field(owner, 'width')));
        const height = dimension(scalar(field(variant, 'height') ?? field(owner, 'height')));
        for (const entry of list(field(variant, 'contentUrl'))) {
          const src = schemaContentUrl(scalar(entry) ?? entry?.['@id']);
          const url = mediaUrl(src);
          if (concrete && url && !mediaHint(url, mime)) add(changes, url, {...fields, mime, width, height}, 2);
          else variants.push({src, mime, width, height});
        }
      }
      addSources(changes, variants, fields, concrete ? 2 : 1);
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
    if (!raw || raw.length > 2 * 1024 * 1024) return;
    if (!sourceArray && !/"(?:sources?|playlist|file|hls|dash|progressive)"\s*:/.test(raw) &&
      !(/"(?:src|url|manifestUrl|manifestUri)"\s*:/.test(raw) && /"(?:type|mimeType|manifestMimeType)"\s*:/.test(raw))) return;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    const pending = [{row:sourceArray && Array.isArray(data) ? {sources:data} : data, playerContext:true}];
    let remaining = 5000;
    while (pending.length && remaining-- > 0) {
      const {row, playerContext, inherited} = pending.pop();
      if (!row || typeof row !== 'object' || ignoresMedia(row)) continue;
      if (Array.isArray(row)) {
        for (const item of row.slice(0, remaining)) pending.push({row:item, playerContext});
        continue;
      }
      const nested = row.source && typeof row.source === 'object' && !Array.isArray(row.source) ? row.source : null;
      const title = row.title || nested?.title || inherited?.title;
      const fields = {title:typeof title === 'string' ? title : '', poster:row.poster || row.image || nested?.poster || inherited?.poster};
      const variants = [];
      function leaf(value, manifestMime) {
        const item = typeof value === 'string' ? {src:value} : value;
        if (!item || typeof item !== 'object' || ignoresMedia(item)) return;
        const src = item.file || item.src || item.url || item.manifestUrl || item.manifestUri;
        const type = item.type || item.mimeType || item.manifestMimeType;
        if (typeof src !== 'string' || nonMediaType(type)) return;
        // Named settings such as {hls:"enabled"} are not declarative source addresses.
        if (manifestMime && (!/[/.?]/.test(src) || /\.(?:html?|json|js)(?:[?#]|$)/i.test(src))) return;
        const height = Number(item.height) || Number(/^(\d{2,5})p?$/i.exec(item.label || item.size || '')?.[1]) || undefined;
        variants.push({src, mime:manifestMime || schemaMime(type, false), width:Number(item.width) || undefined, height});
      }
      function sourceConfig(config, named, leafContext) {
        if (!config || ignoresMedia(config)) return;
        if (typeof config === 'string') { leaf(config); return; }
        const type = schemaMime(config.type || config.mimeType || config.manifestMimeType, false);
        if (config.file || leafContext || (named && /^(?:video\/|audio\/|application\/(?:dash\+xml|(?:x-|vnd\.apple\.)?mpegurl))/i.test(type))) leaf(config);
        if (!named) return;
        leaf(config.hls, 'application/vnd.apple.mpegurl');
        leaf(config.dash, 'application/dash+xml');
        if (Array.isArray(config.progressive)) for (const file of config.progressive.slice(0,256)) leaf(file);
      }
      sourceConfig(row, playerContext, false);
      // Only entries in the same source declaration are alternate encodings. Playlist entries are separate owners.
      for (const declared of [row.source, row.sources]) {
        if (!declared) continue;
        for (const entry of Array.isArray(declared) ? declared.slice(0,256) : [declared]) {
          if (typeof entry === 'string') leaf({src:entry, type:row.type || row.mimeType});
          else sourceConfig(entry, true, true);
          if (Array.isArray(entry?.sources) && !ignoresMedia(entry)) {
            for (const nestedSource of entry.sources.slice(0,256)) sourceConfig(nestedSource, true, true);
          }
          if (entry && !ignoresMedia(entry) && entry.playlist && typeof entry.playlist === 'object') {
            pending.push({row:entry.playlist, playerContext:true});
          }
        }
      }
      if (variants.length) addSources(changes, variants, fields, 2);
      for (const [key, value] of Object.entries(row)) {
        if (!value || typeof value !== 'object' || skipConfigKey.test(key) || /^(?:sources?|hls|dash|progressive)$/i.test(key)) continue;
        const playlist = key === 'playlist' || (playerContext && key === 'items');
        const player = /^(?:player|playerConfig|sourceConfig|media|playback|video|audio)$/i.test(key) || (playerContext && key === 'config');
        pending.push({row:value, playerContext:playlist || player, inherited:player ? fields : undefined});
      }
    }
  }

  function inspect(element, changes, budget) {
    inspecting = element;
    tileLink = undefined;
    try { inspectElement(element, changes, budget); }
    finally { inspecting = null; }
  }

  function inspectElement(element, changes, budget) {
    const playerRoot = element.id && element.matches(libraryPlayer) ? element :
      ['video','audio','source'].includes(element.localName) && element.closest?.(libraryPlayer);
    if (playerRoot?.id) {
      changes.libraryPlayers ||= new Set();
      changes.libraryPlayers.add(playerRoot.id);
    }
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
      // A wiki's page about a file ends with the file's name, after a namespace such as File: or Special:.
      // That address is a web page on the same site, not the media file.
      if (!mime && !element.hasAttribute('download') && url.origin === location.origin && /\/[A-Za-z][\w-]*(?::|%3A)[^/]/i.test(url.pathname)) return;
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
    const changes = new Map(hoverChanges);
    hoverChanges.clear();
    const budget = {characters: 1024 * 1024, nodes: 5000};
    for (const {url, mime, fetched} of timedMedia.values()) add(changes, url, {mime, fetched}, 0);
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
    if (changes.libraryPlayers?.size) {
      const sourcePage = location.href;
      const ids = [...changes.libraryPlayers];
      try {
        for (let start = 0; start < ids.length; start += 32) {
          const response = await api.runtime.sendMessage({type:'PUBLISHED_PLAYER_SOURCES', ids:ids.slice(start,start+32)});
          if (location.href !== sourcePage) break;
          if (!Array.isArray(response?.data)) continue;
          for (const {sources, title, poster, captions} of response.data) {
            addSources(changes, sources, {title, poster, captions}, 3, true);
          }
        }
      } catch { /* The frame can navigate while the player is initializing. */ }
    }
    // The worker displays the newest entries first, so actual players should arrive last.
    const items = Array.from(changes.values()).sort((a, b) => Number(a.player) - Number(b.player)).map(entry => entry.item);
    const readPornhub = pornhubDirty;
    pornhubDirty = false;
    const readVimeo = vimeoDirty;
    vimeoDirty = false;
    const readPublisher = publisherDirty && (reportSources || Date.now() >= publisherAfter);
    if (readPublisher) {
      publisherDirty = false;
      publisherAfter = Date.now() + 650;
      clearTimeout(publisherTimer);
      publisherTimer = undefined;
    } else if (publisherDirty && publisherTimer === undefined) {
      publisherTimer = setTimeout(() => { publisherTimer = undefined; void flush(); }, Math.max(1,publisherAfter - Date.now()));
    }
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
        fragments: sawFragments,
        watching: watchedPlayer()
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
      if (readPublisher) {
        const response = await api.runtime.sendMessage({type:'PUBLISHED_SITE_MEDIA'});
        if (reportSources) for (const url of response?.data || []) changes.observed.add(url);
      }
      if (readVimeo) {
        const response = await api.runtime.sendMessage({type:'VIMEO_MEDIA'});
        if (reportSources) for (const url of response?.data || []) changes.observed.add(url);
      }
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
    vimeoDirty = vimeo;
    publisherDirty = sitePublisher;
    publisherAfter = 0;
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
      if (url.searchParams.has('bytestart') || url.searchParams.has('byteend') || /^(?:bytes=)?\d+-\d*$/i.test(url.searchParams.get('range') || '') ||
          /^\d+-\d*$/.test(url.searchParams.get('bytes') || '')) continue;
      timedMedia.set(url.href, {url, mime, fetched:['xmlhttprequest','fetch'].includes(entry.initiatorType)});
    }
    if (timedMedia.size && timer === undefined) timer = setTimeout(flush, 100);
  }

  function onMutations(records) {
    if (shadowRoots.size && records.some(record => record.removedNodes.length)) {
      for (const [root, stop] of shadowRoots) if (!root.host.isConnected) { stop(); shadowRoots.delete(root); }
    }
    for (const record of records) {
      const changedCccPlayer = ccc && (record.target.closest?.('.player video,.downloads') ||
        Array.from(record.addedNodes || []).some(node => node.matches?.('.downloads,.player') || node.querySelector?.('.downloads,.player video[data-id]')));
      if (sitePublisher && (changedCccPlayer || record.target.localName === 'script' || record.attributeName === 'data-options' ||
          Array.from(record.addedNodes || []).some(node => node.matches?.('script:not([src]),video,[data-options],article,[role="article"]') ||
            node.querySelector?.('video,script:not([src]),[data-options]')))) {
        publisherDirty = true;
        if (timer === undefined) timer = setTimeout(flush, 100);
      }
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
        'data-video-src','data-video-url','data-hls-src','data-dash-src','data-sources','data-setup', ...(sitePublisher ? ['data-options'] : []), ...(ccc ? ['data-id'] : [])]});
    const events = ['loadstart','loadedmetadata','durationchange','resize','emptied','play','encrypted','playing'];
    const onMedia = ({target, type}) => {
      if (target.localName !== 'video' && target.localName !== 'audio') return;
      // A tile can remove its hover clip before the next scan. Read the clip when it starts to load.
      if (type === 'loadstart' && target.parentElement?.closest?.('a[href]')) {
        const early = new Map();
        inspect(target, early, {characters: 65536, nodes: 64});
        for (const [url, entry] of early) hoverChanges.set(url, entry);
      }
      if (instagram) { instagramDirty = true; if (type === 'play') instagramLookup = true; }
      if (pornhub && (type === 'loadedmetadata' || type === 'play')) pornhubDirty = true;
      if (vimeo && (type === 'loadedmetadata' || type === 'play')) vimeoDirty = true;
      if (sitePublisher && (type === 'loadedmetadata' || type === 'play')) publisherDirty = true;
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
    vimeoDirty = vimeo;
    publisherDirty = sitePublisher;
    publisherAfter = 0;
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
  if (document.readyState !== 'complete') window.addEventListener('load', () => { pornhubDirty = pornhub; publisherDirty = sitePublisher; enqueue(document); }, {once:true});
  for (const type of ['pointerdown','focusin']) document.addEventListener(type, event => {
    for (const node of event.composedPath()) if (node.shadowRoot && !shadowRoots.has(node.shadowRoot)) enqueue(node);
  }, true);
  window.addEventListener('pageshow', event => {
    if (event.persisted) { seen.clear(); pornhubDirty = pornhub; publisherDirty = sitePublisher; enqueue(document); }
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
