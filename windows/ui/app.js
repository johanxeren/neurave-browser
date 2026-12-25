'use strict';
const host = window.chrome.webview;
const send = (cmd, data = {}) => host.postMessage({ cmd, ...data });
const $ = id => document.getElementById(id);
/** Baut Elemente. Texte aus Webseiten landen nur als Text im Dokument, nie als HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list') node[key] = value; else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter(child => child != null && child !== false));
  return node;
}
const PATHS = {
  back: 'M10 3 5 8l5 5', forward: 'm6 3 5 5-5 5', reload: 'M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3', stop: 'm4 4 8 8m0-8-8 8', close: 'm4 4 8 8m0-8-8 8', plus: 'M8 3v10M3 8h10',
  shield: 'M8 2 3 4v4c0 3 2 5 5 6 3-1 5-3 5-6V4z', star: 'm8 2 1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z',
  video: 'M2.5 3.5h11v9h-11zM7 6l3 2-3 2z', bookmark: 'M4 2.5h8v11L8 10.500l-4 3z', history: 'M8 4.500V8l2.500 1.500M2.500 8A5.500 5.500 0 1 0 4.500 3.800M2.500 2.500v2.500H5',
  download: 'M8 2.500v7M5 7l3 3 3-3M3 13h10', settings: 'M2.500 5h6M11.500 5h2M2.500 11h2M7.500 11h6M10 3.500v3M6 9.500v3', play: 'M5 3.500v9l7-4.500z', copy: 'M6 6h7.500v7.500H6zM10 6V2.500H2.500V10H6',
  menu: 'M2.500 5h11M2.500 11h11', minimize: 'M3.500 8h9', maximize: 'M4 4h8v8H4z', restore: 'M3.500 5.500h7v7h-7zM6 5.500v-2h6.500V10h-2',
  sound: 'M3 6.500v3h2l3 2.500V4L5 6.500zM10.500 6a3 3 0 0 1 0 4M12 4.200a5.500 5.500 0 0 1 0 7.600', mute: 'M3 6.500v3h2l3 2.500V4L5 6.500zM10.500 6.500l3 3m0-3-3 3', search: 'M7 2.500a4.500 4.500 0 1 0 0 9 4.500 4.500 0 0 0 0-9M10.300 10.300 13.500 13.500', open: 'M9 3h4v4M13 3 7.500 8.500M11 9v4H3V5h4'
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', PATHS[name]); svg.append(path);
  return svg;
}
function favicon(name, label) {
  const letter = () => el('span', { className: 'icon letter' }, (label || '•').replace(/^www\./, '').slice(0, 1));
  if (!name) return letter();
  const image = el('img', { className: 'icon', src: '/icon/' + encodeURIComponent(name), alt: '' });
  image.addEventListener('error', () => image.replaceWith(letter()), { once: true });
  return image;
}
/** Bewegung: kurz, unterbrechbar und abgeschaltet, wenn Windows Animationen reduziert. */
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const OUT = 'cubic-bezier(.2,.8,.2,1)', SPRING = getComputedStyle(document.documentElement).getPropertyValue('--spring');
const move = (node, frames, duration = 220, easing = OUT, delay = 0) => calm.matches ? { finished: Promise.resolve(), cancel() {} } : node.animate(frames, { duration, easing, delay, fill: 'backwards' });
const enter = (nodes, y = 8) => [...nodes].slice(0, 12).forEach((node, i) => move(node, [{ opacity: 0, transform: `translateY(${y}px)` }, {}], 260, OUT, i * 22));
/** Tauscht ein Symbol mit kurzer Drehung aus, aber nur wenn es sich wirklich ändert. */
function swap(node, name) {
  if (node.dataset.icon === name) return;
  const first = !node.dataset.icon;
  node.dataset.icon = name;
  const next = icon(name);
  node.replaceChildren(next);
  if (!first) move(next, [{ opacity: 0, transform: 'rotate(-70deg) scale(.6)' }, {}], 240);
}
const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const iconButton = (name, title, onclick) => el('button', { className: 'iconbutton', title, 'aria-label': title, onclick: e => { e.stopPropagation(); onclick(e); } }, icon(name));
const button = (label, name, onclick, primary) => el('button', { className: 'button' + (primary ? ' primary' : ''), onclick }, name && icon(name), label);
const bytes = n => n >= 1e9 ? (n / 1e9).toFixed(1).replace('.', ',') + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const clock = s => { s = Math.round(s); const p = n => String(n).padStart(2, '0'); return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`; };

let state = { tabs: [], active: null }, settings = {}, home = { bookmarks: [], frequent: [] }, downloads = [], historyItems = [];
let panel = null, editing = false, overlay = null;
const media = new Map();
const active = () => state.tabs.find(tab => tab.id === state.active);
const videosOf = id => media.get(id)?.list() || [];

// ---------- Werbeschutz-Worker ----------
let worker;
async function startEngine() {
  const [code, bundled] = await Promise.all([fetch('vendor/adblock.worker.js').then(r => r.text()), fetch('vendor/adblock.bin').then(r => r.ok ? r.arrayBuffer() : null)]);
  worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  worker.onmessage = ({ data }) => data.status ? send('engine.status', data) : send('engine.answer', data);
  worker.onerror = () => send('engine.status', { status: 'failed' });
  worker.postMessage({ start: true, bundled });
}

// ---------- Videos speichern ----------
const jobs = new Map(), SAVE_ERRORS = {
  encrypted: 'Dieses Video ist verschlüsselt und lässt sich nicht speichern.', live: 'Livestreams lassen sich nicht speichern.', expired: 'Der Link ist abgelaufen. Lade die Seite neu und versuche es noch einmal.',
  network: 'Die Verbindung ist abgebrochen.', format: 'Dieses Videoformat lässt sich nicht speichern.', disk: 'Die Datei konnte nicht geschrieben werden. Prüfe den freien Speicherplatz.', stopped: 'Abgebrochen'
};
let saveCode;
async function startSave({ id, url, kind, height }) {
  saveCode ??= fetch('vendor/save.worker.js').then(r => r.text()).then(code => URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  const job = new Worker(await saveCode);
  jobs.set(id, job);
  const end = result => { stopSave(id); send('saved', { id, ok: result.ok, error: result.error || '' }); };
  job.onmessage = ({ data }) => data.part === undefined ? end(data) : send('saving', { id, part: data.part });
  job.onerror = () => end({ ok: false, error: 'format' });
  job.postMessage({ id, url, type: kind, height, origin: location.origin });
}
function stopSave(id) { jobs.get(id)?.terminate(); jobs.delete(id); }
const canSave = video => !video.drm && !video.info?.live && !video.info?.encrypted;

// ---------- Tableiste ----------
const strip = $('tabs'), glider = $('glider'), tabNodes = new Map();
let held = null;
function createTab(id) {
  const face = el('span', { className: 'face' }), title = el('span', { className: 'title ellipsis' });
  const sound = el('button', { className: 'sound', onclick: () => send('mute', { tab: id }) });
  const close = el('button', { className: 'close', title: 'Schließen (Strg+W)', 'aria-label': 'Tab schließen', onclick: () => send('close', { tab: id }) }, icon('close'));
  const node = el('div', { className: 'tab', role: 'tab', onauxclick: e => { if (e.button === 1) send('close', { tab: id }); }, onmousedown: e => { if (e.button === 1) e.preventDefault(); },
    onkeydown: e => { if (e.key === 'Enter' && e.target === node) send('activate', { tab: id }); }, onpointerdown: e => { if (e.button === 0 && !e.target.closest('button')) grab(e, id, node); } }, face, title, sound, close);
  return Object.assign(node, { parts: { face, title, sound } });
}
function renderTabs() {
  const fresh = tabNodes.size > 0;
  for (const [id, node] of tabNodes) if (!state.tabs.some(tab => tab.id === id)) {
    tabNodes.delete(id);
    node.style.pointerEvents = 'none';
    const width = node.offsetWidth + 'px';
    move(node, [{ width, minWidth: 0, opacity: 1 }, { width: 0, minWidth: 0, paddingInline: 0, opacity: 0 }], 200).finished.then(() => node.remove(), () => node.remove());
    chase();
  }
  let previous = glider;
  for (const tab of state.tabs) {
    let node = tabNodes.get(tab.id);
    const created = !node;
    if (created) tabNodes.set(tab.id, node = createTab(tab.id));
    if (!held && previous.nextElementSibling !== node) {
      while (previous.nextElementSibling && ![...tabNodes.values()].includes(previous.nextElementSibling)) previous = previous.nextElementSibling;
      if (previous.nextElementSibling !== node) previous.after(node);
    }
    previous = node;
    if (created && fresh) { move(node, [{ width: 0, minWidth: 0, paddingInline: 0, opacity: 0 }, {}], 260); chase(); }
    const { face, title, sound } = node.parts, name = tab.title || hostOf(tab.url) || 'Neuer Tab', selected = tab.id === state.active;
    node.classList.toggle('asleep', !!tab.asleep);
    if (title.textContent !== name) { title.textContent = name; node.title = name; }
    if (node.getAttribute('aria-selected') !== String(selected)) { node.setAttribute('aria-selected', String(selected)); node.tabIndex = selected ? 0 : -1; chase(); }
    const look = tab.loading ? 'spin' : tab.player ? 'play' : 'icon:' + tab.icon + hostOf(tab.url);
    if (face.dataset.look !== look) {
      const old = face.dataset.look; face.dataset.look = look;
      const content = tab.loading ? el('span', { className: 'spin' }) : tab.player ? icon('play') : favicon(tab.icon, hostOf(tab.url));
      face.replaceChildren(content);
      if (old && !tab.loading) move(content, [{ opacity: 0, transform: 'scale(.4)' }, {}], 320, SPRING);
    }
    sound.hidden = !tab.audible && !tab.muted;
    if (!sound.hidden) { swap(sound, tab.muted ? 'mute' : 'sound'); sound.title = tab.muted ? 'Ton an' : 'Stummschalten'; }
  }
}
// Die Fläche hinter dem aktiven Tab folgt ihm mit einer Feder, auch während Tabs auf- und zugehen.
const spring = { x: 0, w: 0, vx: 0, vw: 0, frame: 0, until: 0, last: 0 };
function chase() { spring.until = performance.now() + 450; if (!spring.frame) { spring.last = performance.now(); spring.frame = requestAnimationFrame(follow); } }
function follow(now) {
  const node = tabNodes.get(state.active);
  if (!node) { spring.frame = 0; glider.style.width = 0; return; }
  const x = node.offsetLeft, w = node.offsetWidth;
  if (calm.matches || !spring.w) Object.assign(spring, { x, w, vx: 0, vw: 0 });
  for (let left = Math.min(48, now - spring.last); left > 0; left -= 4) {
    const dt = Math.min(4, left) / 1000;
    spring.vx += ((x - spring.x) * 620 - spring.vx * 44) * dt; spring.x += spring.vx * dt;
    spring.vw += ((w - spring.w) * 620 - spring.vw * 44) * dt; spring.w += spring.vw * dt;
  }
  spring.last = now;
  const rest = now > spring.until && Math.abs(x - spring.x) + Math.abs(w - spring.w) < .3;
  if (rest) Object.assign(spring, { x, w, vx: 0, vw: 0 });
  glider.style.transform = `translateX(${spring.x}px)`; glider.style.width = Math.max(0, spring.w) + 'px';
  spring.frame = rest ? 0 : requestAnimationFrame(follow);
}
addEventListener('resize', chase);

// Tabs mit der Maus sortieren: Der gehaltene Tab folgt der Hand, die anderen machen Platz.
function grab(start, id, node) {
  send('activate', { tab: id });
  const from = state.tabs.findIndex(tab => tab.id === id), order = state.tabs.map(tab => tabNodes.get(tab.id)), centers = order.map(n => n.offsetLeft + n.offsetWidth / 2);
  let to = from;
  const drag = e => {
    const shift = e.clientX - start.clientX;
    if (!held && Math.abs(shift) < 6) return;
    if (!held) { held = id; node.setPointerCapture(e.pointerId); strip.classList.add('sorting'); node.classList.add('held'); }
    const min = order[0].offsetLeft - node.offsetLeft, max = order.at(-1).offsetLeft + order.at(-1).offsetWidth - node.offsetLeft - node.offsetWidth;
    const x = Math.max(min, Math.min(max, shift));
    node.style.transform = `translateX(${x}px)`;
    // Platz machen, sobald die Kante des gehaltenen Tabs die Mitte eines anderen erreicht.
    const center = centers[from] + x, half = node.offsetWidth / 2;
    to = from + centers.filter((c, i) => i > from && c < center + half).length - centers.filter((c, i) => i < from && c > center - half).length;
    order.forEach((other, i) => { if (i !== from) other.style.transform = `translateX(${(i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0) * node.offsetWidth}px)`; });
  };
  const drop = () => {
    removeEventListener('pointermove', drag); removeEventListener('pointerup', drop); removeEventListener('pointercancel', drop);
    if (!held) return;
    const left = node.getBoundingClientRect().left;
    held = null; strip.classList.remove('sorting'); node.classList.remove('held');
    order.forEach(other => { other.style.transform = ''; });
    if (to !== from) { const [tab] = state.tabs.splice(from, 1); state.tabs.splice(to, 0, tab); send('move', { tab: id, index: to }); }
    renderTabs();
    move(node, [{ transform: `translateX(${left - node.getBoundingClientRect().left}px)` }, {}], 220);
    chase();
  };
  addEventListener('pointermove', drag); addEventListener('pointerup', drop); addEventListener('pointercancel', drop);
}
$('newtab').append(icon('plus')); $('newtab').onclick = () => send('new');
for (const [id, name] of [['minimize', 'minimize'], ['quit', 'close']]) $(id).append(icon(name));
$('minimize').onclick = () => send('window', { action: 'minimize' }); $('maximize').onclick = () => send('window', { action: 'maximize' }); $('quit').onclick = () => send('window', { action: 'close' });

// ---------- Werkzeugleiste ----------
const protectedNow = () => settings.adblock && state.ads && settings.engine === 'ready';
let counted = 0, shownTab = null, progress = null;
function renderProgress(loading) {
  if (loading === !!progress) return;
  const bar = $('progress');
  if (loading) progress = calm.matches ? { cancel() {} } : bar.animate([{ transform: 'scaleX(0)', opacity: 1, easing: 'cubic-bezier(.1,.7,.3,1)' }, { transform: 'scaleX(.72)', opacity: 1, offset: .25, easing: 'ease-out' }, { transform: 'scaleX(.94)', opacity: 1 }], { duration: 9000, fill: 'forwards' });
  else {
    const at = getComputedStyle(bar).transform;
    progress.cancel(); progress = null;
    move(bar, [{ transform: at === 'none' ? 'scaleX(0)' : at, opacity: 1 }, { transform: 'scaleX(1)', opacity: 1, offset: .55 }, { transform: 'scaleX(1)', opacity: 0 }], 420);
  }
}
function renderBar() {
  const tab = active();
  const page = !!tab?.url, same = shownTab === state.active;
  shownTab = state.active;
  $('back').disabled = !tab?.back; $('forward').disabled = !tab?.forward; $('reload').disabled = !page;
  swap($('reload'), tab?.loading ? 'stop' : 'reload'); $('reload').title = tab?.loading ? 'Laden abbrechen' : 'Neu laden (F5)'; $('reload').setAttribute('aria-label', $('reload').title);
  renderProgress(!!tab?.loading);
  if (!editing) $('input').value = tab?.player ? tab.title : tab?.url || '';
  const blocked = tab?.blocked ? String(tab.blocked) : '';
  if ($('shield').dataset.count !== blocked || !$('shield').firstChild) { $('shield').dataset.count = blocked; $('shield').replaceChildren(icon('shield'), blocked); }
  $('shield').className = protectedNow() ? 'on' : '';
  const star = $('star'), marked = !!state.bookmarked;
  if (!star.firstChild) star.append(icon('star'));
  if (same && marked && !star.classList.contains('on')) move(star.firstChild, [{ transform: 'scale(.5)' }, {}], 500, SPRING);
  star.classList.toggle('on', marked); star.hidden = !page;
  const count = tab ? videosOf(tab.id).length : 0, videos = $('videos');
  if (count !== counted) {
    if (count) $('count').textContent = count === 1 ? '1 Video' : count + ' Videos';
    if (count && counted && same) move($('count'), [{ transform: 'translateY(70%)', opacity: 0 }, {}], 240);
    if (count && !counted && same) { videos.classList.remove('fresh'); void videos.offsetWidth; videos.classList.add('fresh'); }
    videos.classList.toggle('found', count > 0);
    counted = count;
  }
  $('downloads').style.color = downloads.some(d => d.state === 'running') ? 'var(--accent)' : '';
  for (const [id, names] of [['videos', ['videos']], ['downloads', ['downloads']], ['menu', ['bookmarks', 'history', 'settings']]]) $(id).setAttribute('aria-pressed', String(names.includes(panel)));
  swap($('maximize'), state.maximized ? 'restore' : 'maximize'); $('maximize').title = state.maximized ? 'Verkleinern' : 'Maximieren';
}
for (const [id, name] of [['back', 'back'], ['forward', 'forward'], ['downloads', 'download'], ['menu', 'menu']]) $(id).append(icon(name));
$('videos').querySelector('.glyph').append(icon('video'));
$('back').onclick = () => send('back'); $('forward').onclick = () => send('forward');
$('reload').onclick = () => send(active()?.loading ? 'stop' : 'reload');
$('star').onclick = () => send('bookmark');
$('shield').onclick = () => togglePanel('shield');
$('videos').onclick = () => togglePanel('videos'); $('downloads').onclick = () => togglePanel('downloads');
let lastMenu = 'bookmarks';
$('menu').onclick = () => togglePanel(MENU[panel] ? panel : lastMenu);

// ---------- Adressleiste und Vorschläge ----------
const input = $('input');
let suggestions = [], picked = -1;
input.onfocus = () => { editing = true; setTimeout(() => input.select()); };
input.onblur = () => { editing = false; if (overlay === 'suggestions') closeOverlay(); renderBar(); };
input.oninput = () => { picked = -1; const query = input.value.trim(); if (query) send('suggest', { query }); else closeOverlay(); };
input.onkeydown = e => {
  if (e.key === 'Escape') { editing = false; input.blur(); }
  else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && overlay === 'suggestions') {
    e.preventDefault(); picked = (picked + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length + 1) % (suggestions.length + 1);
    if (picked === suggestions.length) picked = -1;
    showSuggestions();
  }
};
$('address').onsubmit = e => { e.preventDefault(); const value = picked >= 0 ? suggestions[picked].url : input.value; editing = false; input.blur(); send('navigate', { input: value }); };
function showSuggestions() {
  openOverlay('suggestions', suggestions.map((item, index) => el('button', { className: 'row' + (index === picked ? ' active' : ''), onmousedown: e => { e.preventDefault(); editing = false; input.blur(); send('navigate', { input: item.url }); } },
    favicon(item.icon, hostOf(item.url)), el('span', { className: 'ellipsis' }, item.title || item.url), el('span', { className: 'muted ellipsis' }, item.url), item.bookmark && icon('bookmark'))));
}

// ---------- Streifen über der Seite (Vorschläge, Hinweise) ----------
let overlayTimer;
function openOverlay(kind, content) {
  clearTimeout(overlayTimer);
  const fresh = overlay !== kind;
  overlay = kind; $('over').replaceChildren(...content); $('over').hidden = false; place();
  if (fresh) for (const [i, node] of content.entries()) move(node, [{ opacity: 0, transform: 'translateY(-6px)' }, {}], 200, OUT, i * 18);
}
function closeOverlay() { clearTimeout(overlayTimer); overlay = null; $('over').hidden = true; place(); }
function notice(text, actions = [], time = 4000) {
  if (overlay === 'suggestions') return;
  openOverlay('notice', [el('div', { className: 'notice', role: 'status' }, el('span', { className: 'ellipsis' }, text), ...actions, iconButton('close', 'Schließen', closeOverlay))]);
  overlayTimer = setTimeout(closeOverlay, time);
}
let placed = '';
function place(force) {
  const r = $('page').getBoundingClientRect();
  $('over').style.width = r.width + 'px';
  const cover = overlay ? Math.max(0, $('over').getBoundingClientRect().bottom - r.top) : 0;
  const message = { x: r.x, y: r.y, w: r.width, h: r.height, cover, dpr: devicePixelRatio };
  const key = JSON.stringify(message);
  if (force || key !== placed) { placed = key; send('place', message); }
}
new ResizeObserver(() => place()).observe($('page'));
addEventListener('resize', () => place());

// ---------- Startseite ----------
let homeKey = '';
function renderHome() {
  const key = JSON.stringify(home);
  if (key === homeKey) return;
  homeKey = key;
  const seen = new Set(), items = [...home.bookmarks, ...home.frequent].filter(item => !seen.has(item.url) && seen.add(item.url)).slice(0, 18);
  const tiles = items.map(item => el('button', { className: 'tile', title: item.url, onclick: () => send('navigate', { input: item.url }), onauxclick: e => { if (e.button === 1) send('open', { url: item.url, background: true }); } },
    el('span', { className: 'face' }, favicon(item.icon, item.title || hostOf(item.url))), el('span', { className: 'ellipsis' }, item.title || hostOf(item.url))));
  $('home').replaceChildren(tiles.length ? el('div', { className: 'tiles' }, tiles) : el('p', { className: 'muted' }, 'Hier erscheinen deine Lesezeichen und oft besuchte Seiten.'));
  enter(tiles, 14);
}

// ---------- Seitenleiste ----------
const MENU = { bookmarks: 'Lesezeichen', history: 'Verlauf', settings: 'Einstellungen' };
let leaving = null;
/** Die Seite wird nur einmal verkleinert, dann gleitet der Inhalt herein. So ruckelt keine Webseite mit. */
function togglePanel(name) {
  const before = panel, box = $('panel');
  panel = panel === name ? null : name;
  if (MENU[panel]) lastMenu = panel;
  if (panel === 'history') send('history', { query: '' });
  if (panel === 'bookmarks') send('home');
  leaving?.cancel(); leaving = null;
  if (!panel) {
    const exit = leaving = move(box, [{}, { transform: 'translateX(28px)', opacity: 0 }], 150, 'ease-in');
    exit.finished.then(() => { if (leaving === exit) { leaving = null; box.hidden = true; box.dataset.name = ''; place(); } }, () => {});
  } else {
    panelKey = ''; renderPanel(); place();
    if (!before) move(box, [{ transform: 'translateX(36px)', opacity: 0 }, {}], 320);
    enter(box.querySelector('.body').children, 6);
  }
  renderBar();
}
const TITLES = { videos: 'Videos', downloads: 'Downloads', shield: 'Schutz' };
const empty = (...lines) => el('div', { className: 'empty' }, lines.map(line => el('p', {}, line)));
const link = (item, action) => el('div', { className: 'row' }, favicon(item.icon, hostOf(item.url)),
  el('button', { className: 'text', title: item.url, onclick: () => send('navigate', { input: item.url }), onauxclick: e => { if (e.button === 1) send('open', { url: item.url, background: true }); } }, el('span', { className: 'ellipsis' }, item.title || item.url), el('span', { className: 'ellipsis muted' }, hostOf(item.url))), action);
const toggle = (label, hint, checked, onchange) => el('label', { className: 'setting' }, el('span', {}, label, hint && el('small', {}, hint)), el('input', { type: 'checkbox', checked, onchange }));

const decodeName = url => { const name = url.split(/[?#]/)[0].split('/').pop() || ''; try { return decodeURIComponent(name).slice(0, 90); } catch { return name.slice(0, 90); } };
/** Knopf mit Auswahl der Qualität, wenn es mehrere gibt. */
function saveButton(video, action) {
  const sizes = [...new Set((video.info?.variants || []).map(v => v.height).filter(Boolean))].sort((a, b) => b - a);
  const main = button('Speichern', 'download', action);
  if (sizes.length < 2) return main;
  const chosen = heights.get(video.url) || sizes[0];
  return el('span', { className: 'split' }, main, el('select', { title: 'Qualität zum Speichern', 'aria-label': 'Qualität zum Speichern', onchange: e => heights.set(video.url, Number(e.target.value)) },
    sizes.map(size => el('option', { value: String(size), selected: size === chosen }, size + 'p'))));
}
function videoFacts(video) {
  const info = video.info, facts = [];
  if (info?.live) facts.push(el('b', {}, 'Live'));
  if (info?.variants[0]?.height) facts.push((info.variants.length > 1 ? 'bis ' : '') + info.variants[0].height + 'p');
  facts.push({ hls: 'HLS', dash: 'DASH', file: (video.url.split(/[?#]/)[0].match(/\.(\w{3,4})$/)?.[1] || 'Datei').toUpperCase() }[video.type]);
  if (info?.duration && !info.live) facts.push(clock(info.duration));
  if (video.size && video.type === 'file') facts.push(bytes(video.size));
  if (info?.audio.length > 1) facts.push(info.audio.length + ' Tonspuren');
  if (info?.subtitles.length) facts.push('Untertitel');
  if (video.drm) facts.push('DRM-geschützt');
  return facts.flatMap((fact, i) => i ? [' · ', fact] : [fact]);
}
const heights = new Map(); // gewählte Qualität je Video
const PANELS = {
  videos() {
    const tab = active(), list = tab ? videosOf(tab.id) : [];
    if (!list.length) return [media.get(tab?.id)?.drm ? empty('Das Video auf dieser Seite ist mit DRM geschützt. Es läuft nur auf der Seite selbst.') : empty('Auf dieser Seite wurde noch kein Video erkannt.', 'Starte das Video auf der Seite. Viele Seiten laden es erst dann.')];
    const nameOf = (video, index) => list.length > 1 && index ? decodeName(video.url) || hostOf(video.url) : tab.title || hostOf(tab.url);
    return list.map((video, index) => el('div', { className: 'video' },
      el('div', { className: 'name' }, nameOf(video, index)),
      el('div', { className: 'facts' }, videoFacts(video), ' · ', hostOf(video.url)),
      el('div', { className: 'actions' },
        !video.drm && button('Im Player öffnen', 'play', () => send('play', { tab: tab.id, video: { url: video.url, type: video.type, title: tab.title || hostOf(tab.url) } }), !index),
        canSave(video) && saveButton(video, () => send('save', { tab: tab.id, video: { url: video.url, type: video.type, title: nameOf(video, index), height: heights.get(video.url) || 0 } })),
        iconButton('copy', 'Link kopieren', () => send('copy', { text: video.url })))));
  },
  bookmarks() { return home.bookmarks.length ? home.bookmarks.map(item => link(item, iconButton('close', 'Lesezeichen entfernen', () => send('bookmark', { url: item.url })))) : [empty('Noch keine Lesezeichen.', 'Der Stern in der Adressleiste speichert die aktuelle Seite.')]; },
  history() {
    const out = [];
    let last = '';
    for (const item of historyItems) {
      const date = new Date(item.time), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(item.time).setHours(0, 0, 0, 0)) / 864e5);
      const day = days === 0 ? 'Heute' : days === 1 ? 'Gestern' : date.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
      if (day !== last) out.push(el('div', { className: 'day' }, last = day));
      out.push(link(item, iconButton('close', 'Aus dem Verlauf entfernen', () => send('forget', { url: item.url }))));
    }
    return out.length ? out : [empty('Keine Einträge gefunden.')];
  },
  downloads() {
    const folder = button('Download-Ordner öffnen', 'open', () => send('download', { id: '', action: 'folder' }));
    if (!downloads.length) return [empty('Noch keine Downloads.', 'Erkannte Videos speicherst du in der Videoliste.'), el('div', { className: 'foot' }, folder)];
    return [...downloads.map(d => el('div', { className: 'row' }, el('span', { className: 'text' }, el('span', { className: 'ellipsis', title: d.name }, d.name),
      el('span', { className: 'muted ellipsis', title: SAVE_ERRORS[d.error] || '' }, d.state === 'done' ? `${bytes(d.received)} von ${d.host}` : d.state === 'failed' ? SAVE_ERRORS[d.error] || 'Abgebrochen' : d.video && !d.total ? `${Math.floor(d.part * 100)} %, ${bytes(d.received)}` : `${bytes(d.received)}${d.total ? ' von ' + bytes(d.total) : ''}${d.state === 'paused' ? ', angehalten' : ''}`),
      d.state === 'running' && (d.total > 0 || d.video) && el('span', { className: 'meter' }, el('i', { style: `transform:scaleX(${d.part})` }))),
      d.state === 'done' && iconButton('open', 'Im Ordner zeigen', () => send('download', { id: d.id, action: 'show' })),
      d.state === 'failed' && d.video && iconButton('reload', 'Noch einmal versuchen', () => send('download', { id: d.id, action: 'resume' })),
      d.state === 'paused' && iconButton('play', 'Fortsetzen', () => send('download', { id: d.id, action: 'resume' })),
      iconButton('close', d.state === 'running' ? 'Abbrechen' : 'Aus der Liste entfernen', () => send('download', { id: d.id, action: d.state === 'running' ? 'cancel' : 'remove' })))), el('div', { className: 'foot' }, folder)];
  },
  shield() {
    const tab = active();
    const dns = { secure: 'Namen werden verschlüsselt über 1.1.1.1 aufgelöst.', fallback: '1.1.1.1 ist nicht erreichbar. Gerade wird das DNS deines Netzes genutzt.', system: 'Es wird das DNS deines Netzes genutzt.' }[state.dns];
    if (!tab?.url) return [empty('Öffne eine Seite, um ihren Schutz zu sehen.', dns)];
    return [el('div', { className: 'big' }, String(tab.blocked)), el('div', { className: 'empty' }, `blockierte Anfragen auf ${hostOf(tab.url)}`),
      settings.engine === 'failed' && empty('Die Werbefilter konnten nicht geladen werden. Der Schutz ist gerade aus.'),
      toggle('Werbung blockieren', 'Gilt für diese Seite', !!state.ads, () => send('site', { name: 'ads' })),
      toggle('Popups erlauben', 'Gilt für diese Seite', !!state.popups, () => send('site', { name: 'popups' })),
      tab.popup && el('div', { className: 'setting' }, 'Ein Fenster oder eine Weiterleitung wurde blockiert.', button('Öffnen', 'open', () => send('popup'))), empty(dns)].filter(Boolean);
  },
  settings() {
    const flag = (name, label, hint) => toggle(label, hint, settings[name], e => send('setting', { name, value: e.target.checked }));
    const choice = (name, label, options) => el('label', { className: 'setting' }, label, el('select', { onchange: e => send('setting', { name, value: e.target.value }) }, Object.entries(options).map(([value, text]) => el('option', { value, selected: settings[name] === value }, text))));
    const updated = settings.engineUpdated ? 'Filter vom ' + new Date(settings.engineUpdated).toLocaleDateString('de-DE') : 'Mitgelieferte Filter';
    return [choice('search', 'Suchmaschine', { google: 'Google', duckduckgo: 'DuckDuckGo', startpage: 'Startpage', ecosia: 'Ecosia', bing: 'Bing' }),
      choice('startPage', 'Startseite', { google: 'Google', own: 'Meine Lesezeichen' }),
      choice('theme', 'Aussehen', { system: 'Wie Windows', light: 'Hell', dark: 'Dunkel' }),
      flag('restoreSession', 'Tabs beim Start wiederherstellen'),
      flag('adblock', 'Werbung und Tracker blockieren', settings.engine === 'failed' ? 'Filter nicht verfügbar' : settings.engine === 'loading' ? 'Filter werden geladen' : updated),
      flag('secureDns', 'Verschlüsseltes DNS', 'Über Cloudflare 1.1.1.1'),
      flag('saveHistory', 'Verlauf speichern', 'Nur auf diesem PC'),
      flag('savePasswords', 'Passwörter speichern anbieten'),
      flag('allowLocal', 'Lokale Adressen erlauben', 'Für localhost beim Entwickeln. Dann erreichen auch Webseiten Dienste auf diesem PC.'),
      el('div', { className: 'setting' }, el('span', {}, 'Browserdaten', el('small', {}, 'Du wirst überall abgemeldet.')), button('Cookies löschen', null, () => send('clear'))),
      el('div', { className: 'setting' }, 'Verlauf', button('Verlauf löschen', null, () => send('forget'))),
      empty('Version ' + settings.version)];
  }
};
let panelKey = '';
function renderPanel() {
  if (!panel) return;
  $('panel').hidden = false;
  const tab = active();
  // Nur neu aufbauen, wenn sich etwas geändert hat. Sonst springen Fokus und Scrollposition.
  const key = JSON.stringify({ videos: [tab?.id, tab?.title, tab && videosOf(tab.id), media.get(tab?.id)?.drm], bookmarks: home, history: historyItems, downloads, settings, shield: [tab?.url, tab?.blocked, tab?.popup, state.ads, state.popups, state.dns, settings.engine] }[panel]) + panel;
  if (key === panelKey) return;
  panelKey = key;
  const same = $('panel').dataset.name === panel;
  if (!same) {
    $('panel').dataset.name = panel;
    let timer;
    const nav = $('panel').querySelector('nav');
    const head = !MENU[panel] ? el('header', {}, el('h2', {}, TITLES[panel]), iconButton('close', 'Schließen', () => togglePanel(panel)))
      : nav || el('nav', {}, el('i'), Object.entries(MENU).map(([name, label]) => el('button', { name, onclick: () => { if (panel !== name) togglePanel(name); } }, label)));
    if (MENU[panel]) for (const button of head.querySelectorAll('button')) button.setAttribute('aria-current', String(button.name === panel));
    if (!nav || !MENU[panel]) $('panel').replaceChildren(head); else while (nav.nextSibling) nav.nextSibling.remove();
    if (MENU[panel]) { const button = head.querySelector('[aria-current=true]'), mark = head.querySelector('i'); mark.style.left = button.offsetLeft + 'px'; mark.style.width = button.offsetWidth + 'px'; }
    $('panel').append(
      panel === 'history' ? el('input', { className: 'field', type: 'search', placeholder: 'Verlauf durchsuchen', 'aria-label': 'Verlauf durchsuchen', oninput: e => { clearTimeout(timer); timer = setTimeout(() => send('history', { query: e.target.value }), 120); } }) : '', el('div', { className: 'body' }));
  }
  const body = $('panel').querySelector('.body'), top = same ? body.scrollTop : 0;
  body.replaceChildren(...PANELS[panel]());
  body.scrollTop = top;
}
function render() { renderTabs(); renderBar(); renderHome(); renderPanel(); }

// ---------- Nachrichten vom Programm ----------
let mediaTimer;
const receive = {
  state(m) { state = m; for (const id of media.keys()) if (!m.tabs.some(t => t.id === id)) media.delete(id); render(); },
  settings(m) { settings = m; render(); },
  home(m) { home = m; renderHome(); renderPanel(); },
  history(m) { historyItems = m.items; renderPanel(); },
  downloads(m) {
    const before = new Map(downloads.map(d => [d.id, d.state]));
    downloads = m.items; renderBar(); renderPanel();
    for (const d of downloads) if (before.get(d.id) === 'running' && panel !== 'downloads') {
      if (d.state === 'done') notice('Gespeichert: ' + d.name, [button('Im Ordner zeigen', 'open', () => { closeOverlay(); send('download', { id: d.id, action: 'show' }); })], 6000);
      else if (d.state === 'failed' && d.error && d.error !== 'stopped') notice(SAVE_ERRORS[d.error] || 'Der Download ist fehlgeschlagen.', [], 6000);
    }
  },
  save(m) { startSave(m); },
  'save.stop'(m) { stopSave(m.id); },
  suggestions(m) { if (!editing || m.query !== input.value.trim()) return; suggestions = m.items; if (suggestions.length) showSuggestions(); else closeOverlay(); },
  focus() { input.focus(); input.select(); },
  panel(m) { togglePanel(m.name); },
  notice(m) { notice(m.text); },
  popup(m) {
    if (m.tab !== state.active) return;
    notice(m.redirect ? `Weiterleitung zu ${m.host} blockiert.` : `Popup${m.host ? ' von ' + m.host : ''} blockiert.`, m.canOpen ? [button('Öffnen', 'open', () => { closeOverlay(); send('popup', { tab: m.tab }); })] : [], 6000);
  },
  'media.clear'(m) { media.delete(m.tab); renderBar(); renderPanel(); },
  'tab.closed'(m) { media.delete(m.tab); },
  drm(m) { collector(m.tab).drm = true; renderPanel(); },
  media(m) {
    const list = collector(m.tab);
    if (!list.add(m.report)) return;
    if (list.needsManifest(m.report.url)) setTimeout(() => { if (media.get(m.tab) === list && list.needsManifest(m.report.url)) send('manifest', { tab: m.tab, url: m.report.url.split('#')[0] }); }, 1500);
    clearTimeout(mediaTimer);
    mediaTimer = setTimeout(() => { renderBar(); renderPanel(); }, 80);
  },
  engine(m) { worker?.postMessage({ id: m.id, op: m.op, url: m.url, source: m.source, type: m.kind, dom: m.dom }); }
};
function collector(id) { if (!media.has(id)) media.set(id, new NeuraveMedia.Collector()); return media.get(id); }
host.addEventListener('message', ({ data }) => receive[data.type]?.(data));

render();
startEngine().catch(() => send('engine.status', { status: 'failed' }));
send('hello');
place(true);
