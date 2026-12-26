// Speichert HLS- und DASH-Videos und wandelt schon geladene Dateien um. Bild und Ton werden nur umgepackt (Mediabunny, MPL-2.0).
// Neu berechnet wird allein der Ton, und nur für MP3 und WAV oder wenn er nicht in M4A passt.
// Verschlüsselte Videos werden abgelehnt. Netz und Datei kommen von außen, damit Windows, iOS und die Tests denselben Code nutzen.
import { ALL_FORMATS, BufferSource, Conversion, CustomPathedSource, CustomSource, HLS_FORMATS, Input, MkvOutputFormat, Mp3OutputFormat, Mp4OutputFormat, Output, StreamTarget, WavOutputFormat } from 'mediabunny';

const ROOT = 'https://plan.invalid/';
const AHEAD = 6, BLOCK = 2 << 20;
/** Alle Zielformate. sound: nur der Ton. */
const FORMATS = {
  mp4: { make: () => new Mp4OutputFormat({ fastStart: false }) }, mkv: { make: () => new MkvOutputFormat() },
  m4a: { make: () => new Mp4OutputFormat({ fastStart: false }), sound: true }, mp3: { make: () => new Mp3OutputFormat(), sound: true, bitrate: 192e3 }, wav: { make: () => new WavOutputFormat(), sound: true }
};

export class SaveError extends Error { constructor(code, detail = '') { super(detail || code); this.code = code; } }

const absolute = (url, base) => new URL(url, base).href;
function attributes(text) {
  const out = {};
  for (const m of text.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

// ---------- HLS ----------
/** Beste Fassung bis zur gewünschten Höhe. Bei gleicher Höhe zuerst H.264, das spielt überall. */
function choose(variants, height) {
  const fitting = variants.filter(v => !height || !v.height || v.height <= height);
  const rank = v => [v.height, /avc|^$/.test(v.codecs) ? 1 : 0, v.bandwidth];
  return (fitting.length ? fitting : variants).sort((a, b) => { const x = rank(a), y = rank(b); return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]; })[0];
}
function readMaster(text, base, height, audioName) {
  const lines = text.split(/\r?\n/).map(line => line.trim()), variants = [], audio = [];
  lines.forEach((line, i) => {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = attributes(line.slice(18)), uri = lines.slice(i + 1).find(next => next && !next.startsWith('#'));
      const [width, height] = (a.RESOLUTION || '').split('x').map(Number);
      if (uri) variants.push({ url: absolute(uri, base), width: width || 0, height: height || 0, bandwidth: Number(a.BANDWIDTH) || 0, codecs: a.CODECS || '', group: a.AUDIO });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = attributes(line.slice(13));
      if (a.TYPE === 'AUDIO') audio.push({ group: a['GROUP-ID'], name: a.NAME || a.LANGUAGE || '', url: a.URI && absolute(a.URI, base), main: a.DEFAULT === 'YES' });
    }
  });
  const video = choose(variants, height);
  const group = audio.filter(track => track.group === video?.group);
  return { video, audio: (audioName && group.find(track => track.name === audioName) || group.find(track => track.main) || group[0])?.url };
}
function readMedia(text, base) {
  if (!/^\uFEFF?\s*#EXTM3U/.test(text)) throw new SaveError('format', 'Keine Wiedergabeliste');
  const segments = [];
  let duration = 0, range, map, jump = false, ended = false, offset = 0;
  const bytes = (value, from) => { const [length, start] = value.split('@').map(Number); const first = Number.isFinite(start) ? start : from; return [first, first + length]; };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) || 0;
    else if (line.startsWith('#EXT-X-BYTERANGE:')) range = line.slice(17);
    else if (line.startsWith('#EXT-X-MAP:')) { const a = attributes(line.slice(11)); map = { url: absolute(a.URI, base), range: a.BYTERANGE && bytes(a.BYTERANGE, 0) }; }
    else if (line.startsWith('#EXT-X-KEY:')) { if (attributes(line.slice(11)).METHOD !== 'NONE') throw new SaveError('encrypted'); }
    else if (line === '#EXT-X-DISCONTINUITY') jump = true;
    else if (line === '#EXT-X-ENDLIST' || /^#EXT-X-PLAYLIST-TYPE:\s*VOD/.test(line)) ended = true;
    else if (line && !line.startsWith('#')) {
      const url = absolute(line, base), part = range && bytes(range, segments.at(-1)?.url === url ? offset : 0);
      if (part) offset = part[1];
      segments.push({ url, range: part, map, duration, jump });
      range = undefined; jump = false;
    }
  }
  if (!ended) throw new SaveError('live');
  if (!segments.length) throw new SaveError('format', 'Leere Wiedergabeliste');
  return segments;
}
async function planHls(text, base, height, list, audioName, sound) {
  if (!/#EXT-X-STREAM-INF:/.test(text)) return { video: readMedia(text, base) };
  // Für den Ton allein genügt eine kleine Fassung, falls er nicht ohnehin getrennt vorliegt.
  const { video, audio } = readMaster(text, base, sound ? 480 : height, audioName);
  if (!video) throw new SaveError('format', 'Keine Fassung gefunden');
  const read = async url => { const answer = await list(url); return readMedia(answer.text, answer.url); };
  if (sound && audio) return { video: await read(audio) };
  const [first, second] = await Promise.all([read(video.url), audio && audio !== video.url ? read(audio) : undefined]);
  return { ...video, video: first, audio: second };
}

// ---------- DASH ----------
/** Kleiner XML-Leser, weil es im Worker und in JavaScriptCore keinen DOMParser gibt. */
function readXml(text) {
  const root = { name: '', attributes: {}, children: [], text: '' }, stack = [root];
  const plain = value => value.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[name]);
  for (const m of text.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '').matchAll(/<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>([^<]*)/g)) {
    const [, end, name, attributes, empty, after] = m;
    if (end) { if (stack.length > 1) stack.pop(); continue; }
    const node = { name: name.split(':').at(-1), attributes: {}, children: [], text: plain(after.trim()) };
    for (const a of attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attributes[a[1]] = plain(a[2] ?? a[3]);
    stack.at(-1).children.push(node);
    if (!empty) stack.push(node);
  }
  return root;
}
const all = (node, name) => node.children.filter(child => child.name === name);
const one = (node, name) => all(node, name)[0];
function seconds(value) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(value || '');
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}
function readRepresentation(chain, base, length) {
  const at = chain.at(-1).attributes;
  for (const node of chain) { const own = one(node, 'BaseURL'); if (own) base = absolute(own.text, base); }
  // Angaben zu Segmenten vererben sich von außen nach innen.
  const inherit = name => { const found = chain.map(node => one(node, name)).filter(Boolean); return found.length ? { attributes: Object.assign({}, ...found.map(f => f.attributes)), children: found.flatMap(f => f.children) } : null; };
  const range = value => { const [from, to] = value.split('-').map(Number); return [from, to + 1]; };
  const template = inherit('SegmentTemplate'), list = inherit('SegmentList');
  const source = template || list;
  if (!source) return [{ url: base, duration: length, jump: false }];
  const a = source.attributes, scale = Number(a.timescale) || 1, first = Number(a.startNumber ?? 1), times = [];
  const line = source.children.findLast(child => child.name === 'SegmentTimeline');
  if (line) {
    let time = 0;
    const steps = all(line, 'S');
    steps.forEach((step, i) => {
      const s = step.attributes, d = Number(s.d);
      if (s.t !== undefined) time = Number(s.t);
      let repeat = Number(s.r || 0);
      if (repeat < 0) repeat = Math.ceil(((steps[i + 1] ? Number(steps[i + 1].attributes.t) : Number(a.presentationTimeOffset || 0) + length * scale) - time) / d) - 1;
      for (let n = 0; n <= repeat && times.length < 200000; n++) { times.push([time, d]); time += d; }
    });
  } else {
    const d = Number(a.duration), count = list ? all(source, 'SegmentURL').length : Math.ceil(length * scale / d);
    if (!(d > 0) || !Number.isFinite(count) || count > 200000) throw new SaveError('format', 'Segmentangaben fehlen');
    for (let n = 0; n < count; n++) times.push([n * d, Math.min(d, length * scale - n * d || d)]);
  }
  if (list) {
    const init = source.children.find(child => child.name === 'Initialization')?.attributes;
    const map = init && { url: init.sourceURL ? absolute(init.sourceURL, base) : base, range: init.range && range(init.range) };
    return all(source, 'SegmentURL').map((s, i) => ({ url: s.attributes.media ? absolute(s.attributes.media, base) : base, range: s.attributes.mediaRange && range(s.attributes.mediaRange), map, duration: (times[i]?.[1] ?? 0) / scale, jump: false }));
  }
  const fill = (pattern, number, time) => absolute(pattern.replace(/\$(?:(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?)?\$/g, (_, key, width) =>
    !key ? '$' : String({ RepresentationID: at.id, Number: number, Time: time, Bandwidth: at.bandwidth }[key]).padStart(Number(width) || 0, '0')), base);
  const map = a.initialization && { url: fill(a.initialization, 0, 0) };
  return times.map(([time, d], i) => ({ url: fill(a.media, first + i, time), map, duration: d / scale, jump: false }));
}
function planDash(text, base, height, audioName, sound) {
  const mpd = one(readXml(text), 'MPD');
  if (!mpd) throw new SaveError('format', 'Kein Manifest');
  if (mpd.attributes.type === 'dynamic') throw new SaveError('live');
  if (/<(?:\w+:)?ContentProtection\b/.test(text)) throw new SaveError('encrypted');
  const plan = { video: [], audio: [], height: 0, width: 0, bandwidth: 0, codecs: '' };
  const total = seconds(mpd.attributes.mediaPresentationDuration), periods = all(mpd, 'Period');
  periods.forEach((period, index) => {
    const start = seconds(period.attributes.start), next = periods[index + 1]?.attributes.start;
    const length = seconds(period.attributes.duration) || (next ? seconds(next) : total) - start;
    for (const kind of ['video', 'audio']) {
      const found = all(period, 'AdaptationSet').flatMap(set => all(set, 'Representation').map(r => {
        const a = { ...set.attributes, ...r.attributes };
        return { kind: (a.contentType || a.mimeType || '').split('/')[0], chain: [mpd, period, set, r], width: Number(a.width) || 0, height: Number(a.height) || 0, bandwidth: Number(a.bandwidth) || 0, codecs: a.codecs || '', language: a.lang || '' };
      })).filter(r => r.kind === kind);
      if (!found.length) continue;
      const spoken = kind === 'audio' && audioName ? found.filter(r => r.language === audioName) : [];
      const best = kind === 'video' ? choose(found, sound ? 480 : height) : (spoken.length ? spoken : found).sort((a, b) => (/mp4a/.test(b.codecs) ? 1 : 0) - (/mp4a/.test(a.codecs) ? 1 : 0) || b.bandwidth - a.bandwidth)[0];
      const segments = readRepresentation(best.chain, base, length);
      if (plan[kind].length) segments[0].jump = true;
      plan[kind].push(...segments);
      if (kind === 'video' && !plan.height) Object.assign(plan, { width: best.width, height: best.height, bandwidth: best.bandwidth });
      if (index === 0) plan.codecs += (plan.codecs && ',') + best.codecs;
    }
  });
  if (!plan.audio.length) delete plan.audio;
  if (!plan.video.length || sound && plan.audio) { plan.video = plan.audio; delete plan.audio; }
  if (!plan.video?.length) throw new SaveError('format', 'Keine Spuren');
  return plan;
}

// ---------- Speichern ----------
function playlist(segments) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:' + Math.ceil(Math.max(1, ...segments.slice(0, 1000).map(s => s.duration))), '#EXT-X-PLAYLIST-TYPE:VOD'];
  const range = part => part[1] - part[0] + '@' + part[0];
  let map;
  for (const s of segments) {
    if (s.jump) lines.push('#EXT-X-DISCONTINUITY');
    if (s.map && s.map !== map) lines.push(`#EXT-X-MAP:URI="${s.map.url}"` + (s.map.range ? `,BYTERANGE="${range(s.map.range)}"` : ''));
    map = s.map;
    lines.push(`#EXTINF:${s.duration.toFixed(6)},`);
    if (s.range) lines.push('#EXT-X-BYTERANGE:' + range(s.range));
    lines.push(s.url);
  }
  return [...lines, '#EXT-X-ENDLIST'].join('\n');
}
/** Manche Anbieter stellen den Segmenten ein Bild voran. Der Videostrom beginnt dann erst danach. */
function unwrap(bytes) {
  const sync = i => bytes[i] === 0x47 && bytes[i + 188] === 0x47 && bytes[i + 376] === 0x47;
  if (bytes.length < 600 || sync(0) || !(bytes[0] === 0x89 && bytes[1] === 0x50 || bytes[0] === 0xff && bytes[1] === 0xd8 || bytes[0] === 0x47 && bytes[1] === 0x49 || bytes[0] === 0x42 && bytes[1] === 0x4d)) return bytes;
  for (let i = 1; i < Math.min(bytes.length - 376, 1 << 20); i++) if (sync(i)) return bytes.subarray(i);
  return bytes;
}

/**
 * type: hls, dash oder file (eine Datei, die load in Teilen liefert).
 * format: mp4 (Vorgabe), mkv, m4a, mp3 oder wav. mp3 braucht einen angemeldeten Encoder, siehe save.worker.js.
 * audio: Name der Tonspur, wie ihn media.js meldet (NAME oder Sprache). Ohne Angabe die Standardspur.
 * title: Titel in den Angaben der Datei.
 * load(url, [von, bis]?, signal, keep) liefert { status, bytes, url, total }. keep: Videodaten, die sich zum Fortsetzen aufheben lassen.
 * write(daten, position) schreibt in die Zieldatei. progress(erledigt, gesamt) zählt Segmente.
 */
export async function save({ url, type, height = 0, format = 'mp4', audio = '', title = '', load, write, progress = () => {}, signal }) {
  const target = FORMATS[format];
  if (!target) throw new SaveError('format', 'Unbekanntes Format');
  async function fetchBytes(address, range, keep = false) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let status = 0;
      try {
        const answer = await load(address, range, signal, keep);
        status = answer.status;
        if (status >= 200 && status < 300) return answer;
      } catch (error) { if (signal?.aborted) throw error; }
      if (status === 413) throw new SaveError('format', 'Segment zu groß');
      const final = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (attempt >= (final ? 1 : 5)) throw new SaveError(status === 403 || status === 404 || status === 410 ? 'expired' : 'network', `Status ${status}`);
      await new Promise(done => setTimeout(done, final ? 400 : 500 * 2 ** attempt));
    }
  }
  // Mediabunny verpackt Fehler beim Lesen teils in eigene. Der eigentliche Grund bleibt deshalb hier stehen.
  let reason;
  const noted = error => { if (error instanceof SaveError) reason ??= error; throw error; };

  /** Eine große Datei: nur die benötigten Stücke holen, immer an denselben Grenzen, damit sie sich aufheben lassen. */
  function pieces(address, read = () => {}) {
    const blocks = new Map();
    let size;
    const block = n => {
      let entry = blocks.get(n);
      if (!entry) {
        const range = [n * BLOCK, size === undefined ? (n + 1) * BLOCK : Math.min((n + 1) * BLOCK, size)];
        entry = fetchBytes(address, range, true).then(answer => { size ??= answer.total; return answer.bytes; });
        entry.catch(() => blocks.delete(n));
      } else blocks.delete(n);
      blocks.set(n, entry); // zuletzt benutzt steht hinten
      if (blocks.size > 12) blocks.delete(blocks.keys().next().value);
      return entry;
    };
    return new CustomSource({
      getSize: async () => { if (size === undefined) await block(0).catch(noted); return size; },
      read: async (from, to) => {
        read(from, to, size);
        const first = Math.floor(from / BLOCK), last = Math.floor((to - 1) / BLOCK), out = new Uint8Array(to - from);
        const parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => block(first + i))).catch(noted);
        parts.forEach((part, i) => {
          const start = (first + i) * BLOCK, piece = part.subarray(Math.max(0, from - start), Math.min(part.length, to - start));
          out.set(piece, Math.max(0, start - from));
        });
        return out;
      },
      prefetchProfile: 'network', maxCacheSize: 32 << 20
    });
  }

  let input, plan = {};
  if (type === 'file') input = new Input({ source: pieces(url, (from, to, size) => progress(Math.min(to, size), size)), formats: ALL_FORMATS });
  else {
    const list = async address => { const answer = await fetchBytes(address); return { text: new TextDecoder().decode(answer.bytes), url: answer.url || address }; };
    const manifest = await list(url);
    plan = type === 'dash' ? planDash(manifest.text, manifest.url, height, audio, target.sound) : await planHls(manifest.text, manifest.url, height, list, audio, target.sound);

    const texts = new Map([[ROOT + 'v.m3u8', playlist(plan.video)]]);
    let root = ROOT + 'v.m3u8';
    if (plan.audio) {
      root = ROOT + 'main.m3u8';
      texts.set(ROOT + 'a.m3u8', playlist(plan.audio));
      texts.set(root, `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${ROOT}a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=${plan.bandwidth || 1000000}` +
        (plan.width && plan.height ? `,RESOLUTION=${plan.width}x${plan.height}` : '') + (plan.codecs ? `,CODECS="${plan.codecs}"` : '') + `,AUDIO="a"\n${ROOT}v.m3u8\n`);
    }

    // Ganze Segmente im Voraus laden, damit die Leitung nicht zwischen den Segmenten wartet.
    const places = new Map(), cache = new Map(), done = new Set();
    const total = plan.video.length + (plan.audio?.length ?? 0);
    for (const segments of [plan.video, plan.audio ?? []]) segments.forEach((segment, index) => { if (!places.has(segment.url)) places.set(segment.url, { segments, index }); });
    const count = segment => { if (!done.has(segment)) { done.add(segment); progress(done.size, total); } };
    const segmentBytes = address => {
      let entry = cache.get(address);
      if (!entry) { entry = fetchBytes(address, undefined, true).then(answer => unwrap(answer.bytes)); entry.catch(() => {}); cache.set(address, entry); }
      return entry.catch(noted);
    };
    const open = async address => {
      if (texts.has(address)) return new BufferSource(new TextEncoder().encode(texts.get(address)));
      const place = places.get(address);
      const single = place?.segments.length === 1;
      if (place && !single && !place.segments[place.index].range) {
        const { segments, index } = place;
        for (let i = index + 1; i <= index + AHEAD && i < segments.length; i++) if (!segments[i].range) segmentBytes(segments[i].url).catch(() => {});
        for (let i = index - 3; i >= 0 && cache.delete(segments[i].url); i--);
        const bytes = await segmentBytes(address);
        count(segments[index]);
        return new BufferSource(bytes);
      }
      if (!place && !plan.video.concat(plan.audio ?? []).some(s => s.map?.url === address && s.map.range)) return new BufferSource(await segmentBytes(address));
      return pieces(address, (from, to, size) => {
        if (single) progress(Math.min(to, size), size);
        else for (const segment of place?.segments ?? []) if (segment.url === address && segment.range?.[0] < to && segment.range[1] <= to) count(segment);
      });
    };
    input = new Input({ source: new CustomPathedSource(root, ({ path }) => open(path)), formats: HLS_FORMATS, formatOptions: { hls: { offsetTimestampsByDateTime: false } } });
  }

  try {
    if (target.sound && !await input.getPrimaryAudioTrack()) throw new SaveError('noaudio');
    const output = new Output({ format: target.make(), target: new StreamTarget(new WritableStream({ write: chunk => Promise.resolve(write(chunk.data, chunk.position)).catch(noted) }), { chunked: true, chunkSize: 4 << 20 }) });
    // Höchstens Stereo und 48 kHz, mehr kann MP3 nicht.
    const sound = async track => {
      const channels = await track.getNumberOfChannels(), rate = await track.getSampleRate();
      return { ...(target.bitrate && { bitrate: target.bitrate }), ...(format === 'mp3' && channels > 2 && { numberOfChannels: 2 }), ...(format === 'mp3' && rate > 48000 && { sampleRate: 48000 }) };
    };
    const conversion = await Conversion.init({
      input, output, showWarnings: false, ...(target.sound && { tracks: 'primary', video: { discard: true }, audio: sound }),
      copy: { mode: target.sound ? 'preferred' : 'forced', shiftTolerance: Infinity }, tags: tags => title ? { ...tags, title } : tags
    });
    const lost = conversion.discardedTracks.filter(entry => ['video', 'audio'].includes(entry.track.type) && entry.reason !== 'discarded_by_user');
    const kept = conversion.utilizedTracks.some(track => track.type === 'video');
    if (!conversion.isValid || !target.sound && !kept && lost.some(entry => entry.track.type === 'video')) throw new SaveError('format', lost.map(entry => entry.reason).join(', '));
    signal?.addEventListener('abort', () => conversion.cancel(), { once: true });
    await conversion.execute();
    signal?.throwIfAborted();
    progress(1, 1);
    return { height: plan.height || 0, silent: lost.length > 0 };
  } catch (error) { throw reason ?? error; } finally { input.dispose(); }
}
