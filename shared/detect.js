// Videoerkennung. Läuft in jeder Seite und jedem eingebetteten Rahmen, auf Windows (WebView2) und iOS (WKWebView).
// Gemeldet werden nur Medienadressen, der Text von Manifesten, Linkklicks und CSS-Klassen für den Werbeschutz.
(() => {
  'use strict';
  if (window.__nbDetect) return;
  const host = location.hostname;
  if (host === 'challenges.cloudflare.com' || host.endsWith('.challenges.cloudflare.com') || location.pathname.startsWith('/cdn-cgi/challenge-platform')) return;
  Object.defineProperty(window, '__nbDetect', { value: true, enumerable: false });

  const windowsBridge = window.chrome?.webview;
  const appleBridge = window.webkit?.messageHandlers?.neurave;
  const post = (kind, d) => {
    try {
      const message = { neurave: kind, d };
      if (windowsBridge) windowsBridge.postMessage(message); else appleBridge?.postMessage(message);
    } catch {}
  };

  const MAX_BODY = 262144;
  const mediaPath = /\.(m3u8|mpd|mp4|m4v|webm|mkv|mov)$/i;
  const manifestPath = /\.(m3u8|mpd)$/i;
  const manifestMime = /mpegurl|dash\+xml/i;
  const segment = /\.(ts|m4s|cmfv|cmfa|aac)$|^(?:init|dashinit|seg(?:ment)?|chunk|frag(?:ment)?)[-_0-9][^/]*\.(mp4|m4v)$|^(?:init|\d+)\.(mp4|m4v)$/i;
  const isManifest = text => /^\uFEFF?\s*#EXTM3U/.test(text) || /^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)?<MPD[\s>]/.test(text);

  const seen = new Set();
  let remaining = 1500;
  function emit(url, source, { mime = '', body = '', size = 0, element = false, drm = false } = {}) {
    try {
      const u = new URL(url, document.baseURI);
      if (!/^https?:$/.test(u.protocol) || u.href.length > 8192) return;
      const file = u.pathname.split('/').pop();
      const manifest = body && isManifest(body);
      if (!manifest && segment.test(file)) return;
      if (!manifest && !element && !drm && !mediaPath.test(u.pathname) && !manifestMime.test(mime) && !/^video\//i.test(mime)) return;
      const key = u.href + '|' + (manifest ? 'body' : /^video\//i.test(mime) || manifestMime.test(mime) ? 'mime' : '') + '|' + drm;
      if (seen.has(key) || remaining-- <= 0) return;
      seen.add(key);
      post('media', { url: u.href, source, mime: String(mime).slice(0, 200), body: manifest ? body.slice(0, MAX_BODY) : '', size: Number(size) || 0, element, drm });
    } catch {}
  }
  const sniff = (url, text, source, mime) => { if (typeof text === 'string' && isManifest(text.slice(0, 2048))) emit(url, source, { mime, body: text }); };
  const sniffBuffer = (url, buffer, source, mime) => {
    try {
      const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : null;
      if (!bytes || bytes.length < 7 || (bytes[0] !== 0x23 && bytes[0] !== 0x3c && bytes[0] !== 0xef)) return;
      sniff(url, new TextDecoder().decode(bytes.subarray(0, MAX_BODY)), source, mime);
    } catch {}
  };

  // Antworten erst dann mitlesen, wenn die Seite sie selbst liest. So entstehen keine zusätzlichen Anfragen.
  const originalFetch = window.fetch;
  const origins = new WeakMap();
  if (originalFetch) {
    window.fetch = function (...args) {
      const promise = Reflect.apply(originalFetch, this, args);
      promise.then(response => {
        const url = response.url || (typeof args[0] === 'string' ? args[0] : args[0]?.url || String(args[0]));
        const mime = response.headers.get('content-type') || '';
        origins.set(response, { url, mime });
        emit(url, 'fetch', { mime, size: response.headers.get('content-length') });
      }).catch(() => {});
      return promise;
    };
    const cloneOriginal = Response.prototype.clone;
    Response.prototype.clone = function () {
      const copy = Reflect.apply(cloneOriginal, this, []);
      if (origins.has(this)) origins.set(copy, origins.get(this));
      return copy;
    };
    for (const [name, read] of [['text', sniff], ['arrayBuffer', sniffBuffer]]) {
      const original = Response.prototype[name];
      Response.prototype[name] = function () {
        const promise = Reflect.apply(original, this, []);
        const from = origins.get(this);
        if (from) promise.then(value => read(from.url, value, 'fetch', from.mime)).catch(() => {});
        return promise;
      };
    }
  }
  const requested = new WeakMap();
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    requested.set(this, String(url));
    return Reflect.apply(open, this, [method, url, ...rest]);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => {
      try {
        const url = this.responseURL || requested.get(this);
        const mime = this.getResponseHeader('content-type') || '';
        emit(url, 'xhr', { mime, size: this.getResponseHeader('content-length') });
        if (!this.responseType || this.responseType === 'text') sniff(url, this.responseText, 'xhr', mime);
        else if (this.responseType === 'arraybuffer') sniffBuffer(url, this.response, 'xhr', mime);
      } catch {}
    }, { once: true });
    return Reflect.apply(send, this, args);
  };

  // Manche Player bauen ihr Manifest selbst und übergeben es als Blob.
  const createObjectURL = URL.createObjectURL;
  URL.createObjectURL = function (object) {
    const url = Reflect.apply(createObjectURL, this, [object]);
    if (object instanceof Blob && object.size < 4 * MAX_BODY && (manifestMime.test(object.type) || object.type === '' || /^text\//.test(object.type))) {
      object.slice(0, MAX_BODY).text().then(text => { if (isManifest(text.slice(0, 2048))) embedded(text); }).catch(() => {});
    }
    return url;
  };
  function embedded(text) {
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+/g)) if (manifestPath.test(match[0].split(/[?#]/)[0])) emit(match[0], 'blob');
  }

  function inspect(node) {
    if (!(node instanceof Element)) return;
    const query = 'video,audio,source,a[href]';
    const list = node.matches(query) ? [node] : [];
    for (const el of node.querySelectorAll(query)) { if (list.length >= 600) break; list.push(el); }
    for (const el of list) {
      if (el.tagName === 'A') { if (mediaPath.test(el.pathname || '')) emit(el.href, 'link'); continue; }
      const url = el.currentSrc || el.src;
      if (!url) continue;
      const image = el.tagName === 'SOURCE' && el.parentElement?.tagName === 'PICTURE';
      const audio = el.tagName === 'AUDIO' || el.parentElement?.tagName === 'AUDIO';
      if (url.startsWith('data:') && manifestMime.test(url.slice(0, 80))) {
        try { const comma = url.indexOf(','); const raw = url.slice(comma + 1); embedded(/;base64/i.test(url.slice(0, comma)) ? atob(raw) : decodeURIComponent(raw)); } catch {}
      } else if (!image && !audio) emit(url, 'element', { mime: el.type || '', element: true });
    }
  }

  // JW Player und Video.js: nur die öffentliche Playlist-Schnittstelle, keine Schlüssel.
  const players = new WeakSet();
  function inspectPlayers() {
    const add = source => {
      const url = source?.file || source?.src;
      if (typeof url === 'string') emit(url, 'player', { mime: source.type === 'hls' ? 'application/vnd.apple.mpegurl' : source.type === 'dash' ? 'application/dash+xml' : String(source.type || ''), element: source.type !== undefined, drm: !!source.drm });
    };
    if (typeof window.jwplayer === 'function') for (const box of [...document.querySelectorAll('.jwplayer[id]')].slice(0, 24)) {
      try {
        const player = window.jwplayer(box.id);
        const read = () => { try { for (const item of (player.getPlaylist?.() || []).slice(0, 20)) { add(item); (item.allSources || item.sources || []).slice(0, 40).forEach(add); } } catch {} };
        read();
        if (player?.on && !players.has(player)) { players.add(player); for (const event of ['ready', 'playlist', 'playlistItem']) player.on(event, read); }
      } catch {}
    }
    try { for (const player of (window.videojs?.getAllPlayers?.() || []).slice(0, 24)) (player.currentSources?.() || []).forEach(add); } catch {}
  }

  let scheduled = false;
  const pending = new Set();
  new MutationObserver(records => {
    for (const record of records) {
      if (pending.size > 500) break;
      if (record.type === 'attributes') pending.add(record.target); else for (const node of record.addedNodes) if (node instanceof Element) pending.add(node);
    }
    if (records.some(record => record.addedNodes.length)) collectSoon();
    if (!scheduled && pending.size) { scheduled = true; setTimeout(() => { scheduled = false; const nodes = [...pending]; pending.clear(); nodes.forEach(inspect); inspectPlayers(); }, 120); }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href'] });

  try {
    new PerformanceObserver(list => { for (const entry of list.getEntries()) emit(entry.name, 'network'); }).observe({ type: 'resource', buffered: true });
  } catch {}
  for (const event of ['loadedmetadata', 'loadstart', 'play']) document.addEventListener(event, e => inspect(e.target), true);
  // Nur das öffentliche Signal, dass ein Video geschützt ist.
  document.addEventListener('encrypted', e => { post('drm', {}); if (e.target?.currentSrc) emit(e.target.currentSrc, 'element', { element: true, drm: true }); }, true);

  // Unsichtbare Links über der halben Seite fangen Klicks ab, um Werbung zu öffnen. Solche Klicks sind nicht gewollt.
  function isTrap(link, target) {
    if (link.checkVisibility && !link.checkVisibility({ opacityProperty: true })) return true;
    const box = (target instanceof Element ? target : link).getBoundingClientRect();
    if (box.width * box.height < innerWidth * innerHeight / 2) return false;
    return !link.innerText.trim() && !link.querySelector('img,picture,video,svg,canvas');
  }
  // Angeklickte Links merken, damit der Popupschutz gewollte von ungewollten Fenstern unterscheidet.
  for (const event of ['click', 'auxclick']) document.addEventListener(event, e => {
    const link = e.isTrusted && e.composedPath().find(node => node instanceof HTMLAnchorElement && node.href);
    if (link && !isTrap(link, e.target)) post('intent', { url: link.href, background: (e.button === 1 || e.ctrlKey) && !e.shiftKey });
  }, true);

  // Klassen und IDs für allgemeine Ausblendregeln. Nur neue Werte melden.
  const sent = new Set();
  function collect() {
    const classes = [], ids = [], hrefs = [];
    const add = (list, prefix, value, max) => { const key = prefix + value; if (value && value.length < 200 && list.length < max && !sent.has(key)) { sent.add(key); list.push(value); } };
    for (const el of document.querySelectorAll('[class],[id],a[href]')) {
      for (const name of el.classList) add(classes, '.', name, 4000);
      add(ids, '#', el.id, 2000);
      if (el.tagName === 'A') add(hrefs, '@', el.href, 500);
    }
    if (classes.length || ids.length || hrefs.length) post('dom', { classes, ids, hrefs });
  }
  // Nachgeladene Inhalte ebenfalls melden, aber höchstens alle 400 ms.
  let collecting = false;
  function collectSoon() {
    if (collecting) return;
    collecting = true;
    setTimeout(() => { collecting = false; collect(); }, 400);
  }
  function ready() {
    inspect(document.documentElement); inspectPlayers(); collect();
    for (const delay of [1000, 3000, 8000]) setTimeout(() => { inspectPlayers(); collect(); }, delay);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true }); else ready();
})();
