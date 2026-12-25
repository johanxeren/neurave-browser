// Wertet HLS- und DASH-Manifeste aus und fasst gemeldete Adressen zu einer übersichtlichen Videoliste zusammen.
// Reines JavaScript ohne Browser-API, damit Windows, iOS (JavaScriptCore) und die Tests denselben Code nutzen.
(function (root, factory) { root.NeuraveMedia = factory(); })(globalThis, () => {
  'use strict';
  const resolve = (url, base) => { try { return new URL(url, base).href; } catch { return url; } };
  function attributes(text) {
    const out = {};
    for (const m of text.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
    return out;
  }
  const DRM_FORMATS = /widevine|playready|streamingkeydelivery|edef8ba9|9a04f079/i;

  function parseHls(text, base) {
    if (!/^\uFEFF?\s*#EXTM3U/.test(text)) return null;
    const out = { type: 'hls', kind: 'media', live: false, duration: 0, drm: false, encrypted: false, variants: [], audio: [], subtitles: [], children: [] };
    const lines = text.split(/\r?\n/);
    let ended = false, vod = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const a = attributes(line.slice(18));
        let next = i + 1;
        while (next < lines.length && (!lines[next].trim() || lines[next].startsWith('#'))) next++;
        if (next >= lines.length) continue;
        out.kind = 'master';
        const [width, height] = (a.RESOLUTION || '').split('x').map(Number);
        const url = resolve(lines[next].trim(), base);
        out.children.push(url);
        out.variants.push({ url, width: width || 0, height: height || 0, bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0, fps: Number(a['FRAME-RATE']) || 0, codecs: a.CODECS || '' });
        i = next;
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const a = attributes(line.slice(13));
        const entry = { name: a.NAME || a.LANGUAGE || '', language: a.LANGUAGE || '' };
        if (a.URI) out.children.push(resolve(a.URI, base));
        if (a.TYPE === 'AUDIO') out.audio.push(entry); else if (a.TYPE === 'SUBTITLES') out.subtitles.push(entry);
      } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
        const uri = attributes(line.slice(26)).URI; if (uri) out.children.push(resolve(uri, base));
      } else if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
        const a = attributes(line.slice(line.indexOf(':') + 1));
        if (a.METHOD && a.METHOD !== 'NONE') { out.encrypted = true; if (DRM_FORMATS.test(a.KEYFORMAT || '') || /^skd:/i.test(a.URI || '')) out.drm = true; }
      } else if (line.startsWith('#EXTINF:')) out.duration += parseFloat(line.slice(8)) || 0;
      else if (line === '#EXT-X-ENDLIST') ended = true;
      else if (/^#EXT-X-PLAYLIST-TYPE:\s*VOD/.test(line)) vod = true;
    }
    if (out.kind === 'media') out.live = !ended && !vod; else out.duration = 0;
    out.variants.sort((x, y) => y.height - x.height || y.bandwidth - x.bandwidth);
    return out;
  }

  function isoDuration(value) {
    const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(value || '');
    return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
  }
  function parseDash(text) {
    const mpd = /<MPD\b([^>]*)>/.exec(text);
    if (!mpd) return null;
    const get = (tag, name) => new RegExp('\\b' + name + '="([^"]*)"').exec(tag)?.[1] || '';
    const out = { type: 'dash', kind: 'master', live: get(mpd[1], 'type') === 'dynamic', duration: isoDuration(get(mpd[1], 'mediaPresentationDuration')), drm: /<ContentProtection\b/.test(text), encrypted: false, variants: [], audio: [], subtitles: [], children: [] };
    for (const set of text.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)) {
      const first = /<Representation\b([^>]*)>/.exec(set[2])?.[1] || '';
      const kind = (get(set[1], 'contentType') || get(set[1], 'mimeType') || get(first, 'mimeType')).split('/')[0];
      const language = get(set[1], 'lang');
      if (kind === 'audio') out.audio.push({ name: language, language });
      else if (kind === 'text') out.subtitles.push({ name: language, language });
      else for (const r of set[2].matchAll(/<Representation\b([^>]*)>/g)) {
        const height = Number(get(r[1], 'height') || get(set[1], 'height')) || 0;
        out.variants.push({ url: '', width: Number(get(r[1], 'width')) || 0, height, bandwidth: Number(get(r[1], 'bandwidth')) || 0, fps: 0, codecs: get(r[1], 'codecs') });
      }
    }
    out.encrypted = out.drm;
    out.variants.sort((x, y) => y.height - x.height || y.bandwidth - x.bandwidth);
    return out;
  }
  const parse = (text, base) => parseHls(text, base) || parseDash(text);

  function kindOf(url, mime) {
    const path = String(url).split(/[?#]/)[0].toLowerCase();
    if (/mpegurl/i.test(mime) || path.endsWith('.m3u8')) return 'hls';
    if (/dash\+xml/i.test(mime) || path.endsWith('.mpd')) return 'dash';
    if (/^video\/(?!mp2t|iso\.segment)/i.test(mime) || /\.(mp4|m4v|webm|mkv|mov)$/.test(path)) return 'file';
    return '';
  }

  /** Sammelt die Meldungen eines Tabs. */
  class Collector {
    constructor() { this.items = new Map(); this.children = new Set(); this.drm = false; }
    key(url) { return String(url).split('#')[0]; }
    add(report) {
      const key = this.key(report.url);
      const info = report.body ? parse(report.body, report.finalUrl || report.url) : null;
      const type = info?.type || kindOf(report.url, report.mime || '') || (report.element ? 'file' : '');
      if (!type) return false;
      let item = this.items.get(key);
      const created = !item;
      if (created) {
        if (this.items.size >= 200) return false;
        item = { url: key, type, info: null, size: 0, drm: false, source: report.source || '', page: report.page || '', frame: report.frame || '', mime: '', order: this.items.size };
        this.items.set(key, item);
      }
      const before = JSON.stringify(item);
      if (report.size > item.size) item.size = report.size;
      if (report.mime) item.mime = report.mime;
      if (report.frame && !item.frame) item.frame = report.frame;
      if (report.drm) item.drm = true;
      if (info) { item.type = info.type; item.info = info; for (const child of info.children) this.children.add(this.key(child)); if (info.drm) item.drm = true; }
      return created || before !== JSON.stringify(item);
    }
    needsManifest(url) { const item = this.items.get(this.key(url)); return !!item && !item.info && item.type !== 'file' && !this.children.has(this.key(url)); }
    list() {
      const all = [...this.items.values()].filter(item => !this.children.has(item.url));
      const large = all.some(item => item.type !== 'file' || item.size > 3e6);
      return all.filter(item => !(large && item.type === 'file' && item.size > 0 && item.size < 4e5)).map(item => {
        const best = item.info?.variants[0];
        const score = (item.info ? 40 : 0) + (item.info?.kind === 'master' ? 30 : 0) + (item.type !== 'file' ? 20 : 0) + Math.min(20, (best?.height || 0) / 108) +
          (item.info?.live || item.info?.duration > 300 || item.size > 5e7 ? 15 : 0) - (item.info && !item.info.live && item.info.kind === 'media' && item.info.duration < 40 ? 50 : 0) - (item.source === 'link' ? 10 : 0);
        return { ...item, score };
      }).sort((x, y) => y.score - x.score || x.order - y.order);
    }
  }
  return { parse, parseHls, parseDash, kindOf, Collector };
});
