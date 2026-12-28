'use strict';
const video = $('video');
// Alle Daten kommen über das Programm. Es setzt dieselben Kopfzeilen wie die ursprüngliche Seite.
const route = url => '/p?u=' + encodeURIComponent(url);
let source, dispose = () => {}, recoveries = 0;

function fail(text) { $('text').textContent = text; $('error').hidden = false; $('tools').hidden = $('wait').hidden = true; enter($('error').children, { y: 12, step: 60 }); }

// ---------- Auswahl für Qualität, Ton, Untertitel und Tempo ----------
let openMenu = null;
/** Verbindet einen Knopf mit seiner Auswahl. Mit weniger als zwei Einträgen bleibt er weg. */
function choice(id, entries, chosen, pick) {
  const node = $(id), label = () => (entries.find(([value]) => value === chosen) || entries[0])?.[1] || '';
  node.hidden = entries.length < 2;
  if (openMenu?.id === id) closeMenu();
  node.replaceChildren(el('span', { className: 'ellipsis' }, label()));
  node.onclick = () => {
    if (openMenu?.id === id) return closeMenu();
    closeMenu();
    const items = entries.map(([value, text]) => el('button', { role: 'menuitemradio', 'aria-checked': String(value === chosen), onclick: () => {
      chosen = value; pick(value); closeMenu(); node.focus({ preventScroll: true });
      if (node.textContent !== label()) { const span = el('span', { className: 'ellipsis' }, label()); node.replaceChildren(span); move(span, [{ opacity: 0, transform: 'translateY(9px)' }, { opacity: 1, transform: 'none' }]); }
    } }, icon('check'), text));
    const box = el('div', { className: 'menu', role: 'menu', 'aria-label': node.title }, items);
    trail(box, 'button');
    $('line').append(box);
    box.style.left = Math.max(0, Math.min(node.offsetLeft + node.offsetWidth / 2 - box.offsetWidth / 2, $('line').offsetWidth - box.offsetWidth)) + 'px';
    move(box, [{ opacity: 0, transform: 'translateY(10px) scale(.94)' }, { opacity: 1, transform: 'none' }], 420, SPRING);
    enter(items, { y: 8, step: 14 });
    node.setAttribute('aria-expanded', 'true');
    openMenu = { id, node, box };
    (items.find(item => item.getAttribute('aria-checked') === 'true') || items[0]).focus({ preventScroll: true });
    wake();
  };
}
function closeMenu() {
  if (!openMenu) return;
  openMenu.node.setAttribute('aria-expanded', 'false');
  leave(openMenu.box, { opacity: 0, transform: 'translateY(6px) scale(.97)' }, 130);
  openMenu = null;
}
const AUTO = [-1, 'Automatisch'];
function menus({ quality, audio, text, live = false } = {}) {
  choice('quality', quality?.entries.length > 1 ? [AUTO, ...quality.entries] : [], -1, quality?.set);
  choice('audio', audio?.entries || [], audio?.chosen, audio?.set);
  choice('subtitles', text?.entries.length ? [['', 'Untertitel aus'], ...text.entries] : [], '', value => text.set(value === '' ? -1 : value));
  $('live').hidden = !live; $('time').hidden = live;
  const fresh = $('tools').hidden;
  $('tools').hidden = false;
  if (fresh) enter($('line').children, { y: 14 });
  wake();
}

class RoutedLoader extends Hls.DefaultConfig.loader {
  load(context, config, callbacks) {
    const original = context.url;
    const success = callbacks.onSuccess;
    context.url = route(original);
    super.load(context, config, { ...callbacks, onSuccess: (response, stats, ctx, details) => {
      // Relative Adressen im Manifest beziehen sich auf die echte Adresse, auch nach Weiterleitungen.
      response.url = details?.getResponseHeader?.('X-Final-Url') || original;
      context.url = original;
      success(response, stats, ctx, details);
    } });
  }
}
function playHls(url) {
  const hls = new Hls({ loader: RoutedLoader, enableWorker: false, maxBufferLength: 60, backBufferLength: 60 });
  const show = () => menus({
    quality: { entries: hls.levels.map((level, i) => [i, level.height ? level.height + 'p' : Math.round(level.bitrate / 1000) + ' kbit/s']).reverse(), set: i => { hls.currentLevel = i; } },
    audio: { entries: hls.audioTracks.map((track, i) => [i, track.name || track.lang || 'Spur ' + (i + 1)]), chosen: hls.audioTrack, set: i => { hls.audioTrack = i; } },
    text: { entries: hls.subtitleTracks.map((track, i) => [i, track.name || track.lang || 'Spur ' + (i + 1)]), set: i => { hls.subtitleTrack = i; hls.subtitleDisplay = i >= 0; } }, live
  });
  let live = false, parsed = false;
  hls.on(Hls.Events.MANIFEST_PARSED, () => { parsed = true; show(); });
  for (const event of [Hls.Events.AUDIO_TRACKS_UPDATED, Hls.Events.SUBTITLE_TRACKS_UPDATED]) hls.on(event, () => { if (parsed) show(); });
  hls.on(Hls.Events.LEVEL_LOADED, (_, data) => { if (data.details.live !== live) { live = data.details.live; if (parsed) show(); } });
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries++ < 3) hls.recoverMediaError();
    else fail(data.response?.code === 403 || data.response?.code === 410 ? 'Der Link ist abgelaufen. Lade die ursprüngliche Seite neu und öffne das Video noch einmal.' : 'Das Video konnte nicht geladen werden.');
  });
  hls.loadSource(url); hls.attachMedia(video);
  dispose = () => hls.destroy();
}
async function playDash(url) {
  shaka.polyfill.installAll();
  const player = new shaka.Player();
  dispose = () => player.destroy();
  const net = player.getNetworkingEngine();
  net.registerRequestFilter((_, request) => { request.uris = request.uris.map(uri => uri.startsWith('http') && !uri.startsWith(location.origin) ? location.origin + route(uri) : uri); });
  net.registerResponseFilter((_, response) => { response.uri = response.headers['x-final-url'] || new URL(response.uri).searchParams.get('u') || response.uri; });
  player.addEventListener('error', e => { console.warn('Player', e.detail?.code, e.detail?.data); fail('Das Video konnte nicht geladen werden.'); });
  await player.attach(video);
  await player.load(url);
  const tracks = [...new Map(player.getVideoTracks().filter(t => t.height).map(t => [t.height, t])).values()].sort((a, b) => b.height - a.height);
  const sounds = [...new Map(player.getAudioTracks().map(t => [t.language + '|' + (t.label || ''), t])).values()];
  const texts = player.getTextTracks();
  menus({
    quality: { entries: tracks.map((t, i) => [i, t.height + 'p']), set: i => { player.configure({ abr: { enabled: i < 0 } }); if (i >= 0) player.selectVideoTrack(tracks[i], true); } },
    audio: { entries: sounds.map((t, i) => [i, t.label || t.language]), chosen: Math.max(0, sounds.findIndex(t => t.active)), set: i => player.selectAudioTrack(sounds[i]) },
    text: { entries: texts.map((t, i) => [i, t.label || t.language || 'Spur ' + (i + 1)]), set: i => player.selectTextTrack(i < 0 ? null : texts[i]) }, live: player.isLive()
  });
}
function playFile(url) { video.src = route(url); menus(); dispose = () => video.removeAttribute('src'); }

/** Ohne Klick in dieser Seite sperrt der Browserkern Video mit Ton. Geklickt wurde in der Videoliste, das bestätigt dann das Programm. */
const play = () => video.play().catch(error => { if (error.name === 'NotAllowedError') window.chrome.webview.postMessage('play'); });
async function start() {
  dispose(); recoveries = 0; $('error').hidden = true; $('wait').hidden = false;
  try { await ({ hls: playHls, dash: playDash }[source.type] || playFile)(source.url); play(); }
  catch (error) { console.warn('Player', error.code, String(error.data || error)); fail('Das Video konnte nicht geladen werden.'); }
}
video.addEventListener('error', () => { if (source?.type === 'file') fail('Dieses Videoformat kann nicht abgespielt werden, oder der Link ist abgelaufen.'); });
$('retry').onclick = start;

// ---------- Bedienung ----------
const body = document.body;
const range = () => { const { seekable, duration } = video; return seekable.length && !Number.isFinite(duration) ? [seekable.start(0), seekable.end(seekable.length - 1)] : [0, Number.isFinite(duration) ? duration : 0]; };
const share = time => { const [from, to] = range(); return to > from ? Math.min(1, Math.max(0, (time - from) / (to - from))) : 0; };

/** Beim Zusehen verschwindet die Bedienung samt Mauszeiger. */
let resting;
function wake() {
  body.classList.remove('idle');
  clearTimeout(resting);
  resting = setTimeout(() => { if (video.paused || openMenu || dragging || document.querySelector('#line :hover, #seek:hover, #line :focus-visible')) wake(); else body.classList.add('idle'); }, 2600);
}
for (const event of ['pointermove', 'pointerdown', 'keydown']) addEventListener(event, wake);
document.documentElement.addEventListener('pointerleave', () => { if (!video.paused && !openMenu) body.classList.add('idle'); });

/** Kurze Rückmeldung in der Bildmitte oder am Rand. Mehrere Sprünge hintereinander werden zusammengezählt. */
let jump = { sum: 0, until: 0 };
function bezel(content, className = '') {
  for (const old of $('bezel').children) if (!old.extra) leave(old, { opacity: 0 }, 90);
  const node = el('i', { className }, content);
  $('bezel').append(node);
  move(node, [{ opacity: 0, transform: 'scale(.7)' }, { opacity: 1, transform: 'none' }], 420, SPRING);
  setTimeout(() => { if (node.isConnected && !node.extra) leave(node, { opacity: 0, transform: 'scale(1.25)' }, 320); }, 420);
}
function skip(seconds) {
  const now = performance.now(), [from, to] = range();
  jump = { sum: now < jump.until && Math.sign(jump.sum) === Math.sign(seconds) ? jump.sum + seconds : seconds, until: now + 900 };
  video.currentTime = Math.min(to, Math.max(from, video.currentTime + seconds));
  bezel([icon(seconds > 0 ? 'forward' : 'back'), `${Math.abs(jump.sum)} s`], seconds > 0 ? 'right' : 'left');
}
function toggle() { if (video.paused) video.play().catch(() => {}); else video.pause(); bezel(icon(video.paused ? 'pause' : 'play'), 'solid'); }

// Wiedergabeknopf: zwei Hälften, die sich zwischen Dreieck und Balken verformen.
PATHS.pause = 'M4.500 3.500h2v9h-2zM9.500 3.500h2v9h-2z';
const HALVES = { play: ['M5 3.500 8.750 5.750 8.750 10.250 5 12.500z', 'M8.750 5.750 12.500 8 12.500 8 8.750 10.250z'], pause: ['M4.500 3.500 6.500 3.500 6.500 12.500 4.500 12.500z', 'M9.500 3.500 11.500 3.500 11.500 12.500 9.500 12.500z'] };
const halves = shape('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
halves.append(shape('path', {}), shape('path', {})); $('play').append(halves);
function renderPlay() {
  const name = video.paused ? 'play' : 'pause';
  [...halves.children].forEach((path, i) => { path.style.d = `path("${HALVES[name][i]}")`; });
  $('play').title = video.paused ? 'Abspielen (Leertaste)' : 'Pause (Leertaste)'; $('play').setAttribute('aria-label', $('play').title);
}
$('play').onclick = toggle;
video.onclick = () => { if (openMenu) closeMenu(); else toggle(); };
video.ondblclick = () => fullscreen();
function fullscreen() { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}); }
function renderFull() { const on = !!document.fullscreenElement; swap($('full'), on ? 'small' : 'full'); $('full').title = on ? 'Vollbild beenden (F)' : 'Vollbild (F)'; $('full').setAttribute('aria-label', $('full').title); }
$('full').onclick = fullscreen; document.addEventListener('fullscreenchange', renderFull);
$('pip').append(icon('pip')); $('pip').onclick = () => (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(() => {});

function renderVolume() {
  const silent = video.muted || !video.volume;
  swap($('mute'), silent ? 'mute' : 'sound'); $('mute').title = silent ? 'Ton an (M)' : 'Ton aus (M)'; $('mute').setAttribute('aria-label', $('mute').title);
  $('level').style.transform = `scaleX(${silent ? 0 : video.volume})`; $('volume').value = silent ? 0 : video.volume;
}
function loudness(value) { video.muted = false; video.volume = Math.min(1, Math.max(0, Math.round(value * 20) / 20)); }
$('mute').onclick = () => { if (!video.volume) loudness(.5); else video.muted = !video.muted; };
$('volume').oninput = () => loudness(Number($('volume').value));
try { video.volume = Number(localStorage.volume ?? 1); } catch { /* Standardlautstärke */ }
video.addEventListener('volumechange', () => { renderVolume(); try { localStorage.volume = video.volume; } catch { /* nicht gemerkt */ } });

// Auch als Vorgabe setzen, sonst springt das Tempo nach „Erneut versuchen“ auf 1× zurück.
choice('speed', [.5, .75, 1, 1.25, 1.5, 2].map(rate => [rate, String(rate).replace('.', ',') + '×']), 1, rate => { video.defaultPlaybackRate = video.playbackRate = rate; });

// ---------- Zeitleiste ----------
let dragging = false, frame = 0;
const seek = $('seek');
function paint() {
  const at = dragging ? Number($('position').value) / 1000 : share(video.currentTime);
  $('played').style.transform = `scaleX(${at})`;
  $('knob').style.translate = at * seek.clientWidth + 'px 0';
  if (!dragging) $('position').value = at * 1000;
  const [from, to] = range(), time = `${clock(dragging ? from + at * (to - from) : video.currentTime)}|${clock(to)}`;
  if ($('time').dataset.now !== time) { $('time').dataset.now = time; const [now, all] = time.split('|'); $('time').replaceChildren(el('b', {}, now), ' / ' + all); $('position').setAttribute('aria-valuetext', now); }
}
/** Bei jedem Bild des Monitors weiterrücken, aber nur, solange die Leiste zu sehen ist. */
function run() { frame = 0; if (!body.classList.contains('idle')) paint(); if (!video.paused) frame = requestAnimationFrame(run); }
const follow = () => { if (!frame) frame = requestAnimationFrame(run); };
for (const event of ['play', 'pause', 'seeked', 'timeupdate', 'durationchange', 'loadedmetadata']) video.addEventListener(event, follow);
addEventListener('resize', follow);
video.addEventListener('progress', () => { const { buffered, currentTime } = video; for (let i = 0; i < buffered.length; i++) if (buffered.start(i) <= currentTime + .1 && buffered.end(i) >= currentTime) $('loaded').style.transform = `scaleX(${share(buffered.end(i))})`; });
const jumpTo = () => { const [from, to] = range(); video.currentTime = from + Number($('position').value) / 1000 * (to - from); };
$('position').addEventListener('pointerdown', () => { dragging = true; seek.classList.add('drag'); });
$('position').oninput = () => { paint(); if (!dragging) jumpTo(); };
for (const event of ['pointerup', 'pointercancel']) addEventListener(event, () => { if (!dragging) return; if (event === 'pointerup') jumpTo(); dragging = false; seek.classList.remove('drag'); });
seek.addEventListener('pointermove', e => {
  const box = seek.getBoundingClientRect(), x = Math.min(box.width, Math.max(0, e.clientX - box.x)), [from, to] = range(), tip = $('tip');
  tip.textContent = clock(from + x / box.width * (to - from));
  tip.style.translate = Math.min(box.width - tip.offsetWidth, Math.max(0, x - tip.offsetWidth / 2)) + 'px 0';
});
$('live').onclick = () => { video.currentTime = range()[1]; video.play().catch(() => {}); };

for (const event of ['play', 'pause', 'ended']) video.addEventListener(event, () => { renderPlay(); wake(); });
let slow;
$('wait').append(spinner());
video.addEventListener('waiting', () => { clearTimeout(slow); slow = setTimeout(() => { if ($('wait').hidden && $('error').hidden) { $('wait').hidden = false; move($('wait'), [{ opacity: 0 }, { opacity: 1 }], 300, 'ease-out'); } }, 250); });
for (const event of ['playing', 'canplay', 'seeked', 'error']) video.addEventListener(event, () => { clearTimeout(slow); $('wait').hidden = true; });
// Das erste Bild blendet weich ein.
video.addEventListener('loadeddata', () => move(video, [{ opacity: 0, transform: 'scale(1.015)' }, { opacity: 1, transform: 'none' }], 700));
trail($('line'), '#line > button', 'X');
renderPlay(); renderVolume(); renderFull();

addEventListener('pointerdown', e => { if (openMenu && !openMenu.box.contains(e.target) && !openMenu.node.contains(e.target) && e.target !== video) closeMenu(); }, true);
addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey || !$('error').hidden) return;
  if (openMenu) {
    const items = [...openMenu.box.querySelectorAll('button')], at = items.indexOf(document.activeElement), step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); items[(at + step + items.length) % items.length].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); const { node } = openMenu; closeMenu(); node.focus(); }
    return;
  }
  const typed = e.target instanceof HTMLButtonElement && (e.key === ' ' || e.key === 'Enter'), key = e.key.toLowerCase();
  if (typed) return;
  const actions = { ' ': toggle, k: toggle, f: fullscreen, m: () => $('mute').click(), arrowleft: () => skip(-10), arrowright: () => skip(10), arrowup: () => loudness(video.volume + .05), arrowdown: () => loudness(video.volume - .05), home: () => { video.currentTime = range()[0]; }, end: () => { video.currentTime = range()[1]; } };
  const action = actions[key] || (/^\d$/.test(key) && (() => { const [from, to] = range(); video.currentTime = from + (to - from) * Number(key) / 10; }));
  if (action) { e.preventDefault(); action(); if (key.startsWith('arrow') && 'ud'.includes(key[5])) bezel([icon(video.volume ? 'sound' : 'mute'), Math.round(video.volume * 100) + ' %']); }
});
window.chrome.webview.addEventListener('message', ({ data }) => { source = data; document.title = $('name').textContent = data.title || 'Player'; start(); });
window.chrome.webview.postMessage('ready');
