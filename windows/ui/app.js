'use strict';
const host = window.chrome.webview;
const send = (cmd, data = {}) => host.postMessage({ cmd, ...data });
function favicon(name, label) {
  const letter = () => el('span', { className: 'icon letter' }, (label || '•').replace(/^www\./, '').slice(0, 1));
  if (!name) return letter();
  const image = el('img', { className: 'icon', src: '/icon/' + encodeURIComponent(name), alt: '' });
  image.addEventListener('error', () => image.replaceWith(letter()), { once: true });
  return image;
}
const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const iconButton = (name, title, onclick) => el('button', { className: 'iconbutton', title, 'aria-label': title, onclick: e => { e.stopPropagation(); onclick(e); } }, icon(name));
const button = (label, name, onclick, primary) => el('button', { className: 'button' + (primary ? ' primary' : ''), onclick }, name && icon(name), label);
const bytes = n => n >= 1e9 ? (n / 1e9).toFixed(1).replace('.', ',') + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';

let state = { tabs: [], active: null }, settings = {}, home = { bookmarks: [], frequent: [] }, downloads = [], downloadFolder = '', historyItems = [];
let panel = null, editing = false, overlay = null;
/** Beim Tippen zeigt die Leiste die ganze Adresse, sonst nur das Wichtige. */
const edit = on => { editing = on; $('field').classList.toggle('editing', on); if (!on) quiet(false); };
/** Im neuen Tab kann man sofort tippen, die Adressleiste bleibt dabei aber leer und unauffällig. */
const quiet = on => $('address').classList.toggle('quiet', on);
const media = new Map();
const active = () => state.tabs.find(tab => tab.id === state.active);
const addressOf = tab => tab?.player ? tab.title : tab?.url || '';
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
  network: 'Die Verbindung ist abgebrochen.', format: 'Das geht in diesem Format nicht. Versuche MKV oder ein anderes.', disk: 'Die Datei konnte nicht geschrieben werden. Prüfe den freien Speicherplatz.', stopped: 'Abgebrochen',
  noaudio: 'Dieses Video hat keinen Ton.', blocked: 'Windows hat die Datei als gefährlich eingestuft und blockiert.'
};
let saveCode;
async function startSave({ id, url, kind, height, format, audio, title }) {
  jobs.set(id, null);
  saveCode ??= fetch('vendor/save.worker.js').then(r => r.text()).then(code => URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  const code = await saveCode;
  if (!jobs.has(id)) return; // inzwischen angehalten
  const job = new Worker(code);
  jobs.set(id, job);
  const end = result => { stopSave(id); send('saved', { id, ok: result.ok, error: result.error || '' }); };
  job.onmessage = ({ data }) => data.part === undefined ? end(data) : send('saving', { id, part: data.part });
  job.onerror = () => end({ ok: false, error: 'format' });
  job.postMessage({ id, url, type: kind, height, format, audio, title, origin: location.origin });
}
function stopSave(id) { jobs.get(id)?.terminate(); jobs.delete(id); }
const canSave = video => !video.drm && !video.info?.live && !video.info?.encrypted;

// ---------- Tableiste ----------
const strip = $('tabs'), glider = $('glider'), tabNodes = new Map();
let held = null;
function createTab(id) {
  const face = el('span', { className: 'face' }), title = el('span', { className: 'title' });
  const sound = el('button', { className: 'sound', onclick: () => send('mute', { tab: id }) });
  const close = el('button', { className: 'close', title: 'Schließen (Strg+W)', 'aria-label': 'Tab schließen', onclick: () => send('close', { tab: id }) }, icon('close'));
  const node = el('div', { className: 'tab', role: 'tab', onauxclick: e => { if (e.button === 1) send('close', { tab: id }); }, oncontextmenu: e => { e.preventDefault(); showTabMenu(id); }, onmousedown: e => { if (e.button === 1) e.preventDefault(); },
    onkeydown: e => { if (e.key === 'Enter' && e.target === node) send('activate', { tab: id }); }, onpointerdown: e => { if (e.button === 0 && !e.target.closest('button')) grab(e, id, node); } }, face, title, sound, close);
  return Object.assign(node, { parts: { face, title, sound }, glide: new Glide(node) });
}
function renderTabs() {
  const fresh = tabNodes.size > 0, spots = new Map();
  // Erst merken, wo alles gerade zu sehen ist. Das Layout springt dann sofort ans Ziel, und die Federn holen es ein.
  if (fresh && !held) for (const node of [...tabNodes.values(), $('newtab'), $('newprivate')]) spots.set(node, node.offsetLeft + node.glide.now()[0]);
  for (const [id, node] of tabNodes) if (!state.tabs.some(tab => tab.id === id)) {
    tabNodes.delete(id); spots.delete(node);
    Object.assign(node.style, { position: 'absolute', left: node.offsetLeft + 'px', top: '4px', bottom: '4px', width: node.offsetWidth + 'px', pointerEvents: 'none' });
    leave(node, { opacity: 0, scale: .9 }, 160);
  }
  let previous = glider;
  for (const tab of state.tabs) {
    let node = tabNodes.get(tab.id);
    const created = !node;
    if (created) tabNodes.set(tab.id, node = createTab(tab.id));
    if (!held && previous.nextElementSibling !== node) {
      while (previous.nextElementSibling?.extra) previous = previous.nextElementSibling;
      if (previous.nextElementSibling !== node) previous.after(node);
    }
    previous = node;
    if (created && fresh) move(node, [{ opacity: 0, scale: .86 }, { opacity: 1, scale: 1 }], 420, SPRING);
    const { face, title, sound } = node.parts, name = tab.title || hostOf(tab.url) || 'Neuer Tab', selected = tab.id === state.active;
    node.classList.toggle('asleep', !!tab.asleep);
    decorateTab(node, tab);
    if (title.textContent !== name) { const old = title.textContent; title.textContent = name; node.title = name; if (old) move(title, [{ opacity: 0, transform: 'translateX(-6px)' }, { opacity: 1, transform: 'none' }]); }
    if (node.getAttribute('aria-selected') !== String(selected)) { node.setAttribute('aria-selected', String(selected)); node.tabIndex = selected ? 0 : -1; }
    const look = tab.loading ? 'spin' : tab.player ? 'play' : 'icon:' + tab.icon + hostOf(tab.url);
    if (face.dataset.look !== look) {
      const old = face.dataset.look; face.dataset.look = look;
      const content = tab.loading ? spinner() : tab.player ? icon('play') : favicon(tab.icon, hostOf(tab.url));
      face.replaceChildren(content);
      if (old && !tab.loading) move(content, [{ opacity: 0, transform: 'scale(.4)' }, { opacity: 1, transform: 'none' }], 480, SPRING);
    }
    sound.hidden = !tab.audible && !tab.muted;
    if (!sound.hidden) { swap(sound, tab.muted ? 'mute' : 'sound'); sound.title = tab.muted ? 'Ton an' : 'Stummschalten'; }
  }
  for (const [node, spot] of spots) if (Math.abs(spot - node.offsetLeft) > .5) node.glide.to(0, { from: spot - node.offsetLeft });
  if (!held) chase(!fresh);
}
/** Die Fläche hinter dem aktiven Tab gleitet mit derselben Feder wie die Tabs. */
glider.glide = new Glide(glider); for (const id of ['newtab', 'newprivate']) $(id).glide = new Glide($(id));
function chase(instant) {
  const node = tabNodes.get(state.active);
  glider.style.opacity = node ? 1 : 0;
  if (!node) return;
  // Abgeschnitten wird nur, wenn die Tabs nicht mehr passen. Sonst fehlte beim Schließen kurz ein Stück.
  const last = tabNodes.get(state.tabs.at(-1).id);
  strip.classList.toggle('full', last.offsetLeft + last.offsetWidth > strip.clientWidth + 1);
  const width = node.offsetWidth + 'px';
  if (glider.style.width !== width) glider.style.width = width;
  glider.glide.to(node.offsetLeft, { instant: instant || glider.glide.target === 0 && !glider.dataset.set });
  glider.dataset.set = '1';
  if (!held) reveal(node);
}
addEventListener('resize', () => chase(true));
// Bei sehr vielen Tabs rollt die Leiste. Der aktive Tab bleibt dabei sichtbar.
function reveal(node) {
  if (node.offsetLeft < strip.scrollLeft) strip.scrollLeft = node.offsetLeft - 1;
  else if (node.offsetLeft + node.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = node.offsetLeft + node.offsetWidth - strip.clientWidth + 1;
}
strip.addEventListener('wheel', e => { strip.scrollLeft += e.deltaY || e.deltaX; }, { passive: true });

// Tabs mit der Maus sortieren: Der gehaltene Tab folgt der Hand, die anderen machen Platz.
function grab(start, id, node) {
  send('activate', { tab: id });
  const from = state.tabs.findIndex(tab => tab.id === id), order = state.tabs.map(tab => tabNodes.get(tab.id)), centers = order.map(n => n.offsetLeft + n.offsetWidth / 2);
  let to = from;
  const drag = e => {
    const shift = e.clientX - start.clientX;
    if (!held && Math.abs(shift) < 6) return;
    if (!held) { held = id; node.setPointerCapture(e.pointerId); for (const other of order) other.glide.to(0, { instant: true }); strip.classList.add('sorting'); node.classList.add('held'); }
    const min = order[0].offsetLeft - node.offsetLeft, max = order.at(-1).offsetLeft + order.at(-1).offsetWidth - node.offsetLeft - node.offsetWidth;
    const x = Math.max(min, Math.min(max, shift));
    node.style.translate = `${x}px 0`;
    // Platz machen, sobald die Kante des gehaltenen Tabs die Mitte eines anderen erreicht.
    const center = centers[from] + x, half = node.offsetWidth / 2;
    to = from + centers.filter((c, i) => i > from && c < center + half).length - centers.filter((c, i) => i < from && c > center - half).length;
    order.forEach((other, i) => { if (i !== from) other.style.translate = `${(i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0) * node.offsetWidth}px 0`; });
  };
  const drop = () => {
    removeEventListener('pointermove', drag); removeEventListener('pointerup', drop); removeEventListener('pointercancel', drop);
    if (!held) return;
    const left = node.getBoundingClientRect().left;
    held = null; strip.classList.remove('sorting'); node.classList.remove('held');
    order.forEach(other => { other.style.translate = ''; });
    const at = state.tabs.findIndex(tab => tab.id === id);
    if (to !== from && at >= 0) { const [tab] = state.tabs.splice(at, 1); state.tabs.splice(to, 0, tab); send('move', { tab: id, index: to }); }
    renderTabs();
    // Der losgelassene Tab und die Fläche dahinter gleiten gemeinsam an ihren Platz.
    const spot = left - strip.getBoundingClientRect().left + strip.scrollLeft;
    node.glide.to(0, { from: spot - node.offsetLeft }); glider.glide.to(node.offsetLeft, { from: spot });
  };
  addEventListener('pointermove', drag); addEventListener('pointerup', drop); addEventListener('pointercancel', drop);
}
$('newtab').append(icon('plus')); $('newtab').onclick = () => send('new');
for (const [id, name] of [['minimize', 'minimize'], ['quit', 'close']]) $(id).append(icon(name));
$('minimize').onclick = () => send('window', { action: 'minimize' }); $('maximize').onclick = () => send('window', { action: 'maximize' }); $('quit').onclick = () => send('window', { action: 'close' });

// Die freie Fläche neben den Tabs bewegt das Fenster. Bewusst ohne app-region: Dafür legt WebView2 über jede freie Stelle ein eigenes Fenster
// und setzt sie alle bei jedem Bild neu. Auf schnellen Monitoren kam das Programm damit nicht mehr nach und blieb stehen.
let pulled = null;
const free = e => !e.target.closest('button, .tab');
$('strip').addEventListener('pointerdown', e => { pulled = e.button === 0 && free(e) ? e : null; if (pulled) $('strip').setPointerCapture(e.pointerId); });
$('strip').addEventListener('pointermove', e => { if (pulled && Math.hypot(e.screenX - pulled.screenX, e.screenY - pulled.screenY) >= 4) { pulled = null; send('window', { action: 'move' }); } });
for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) $('strip').addEventListener(end, () => { pulled = null; });
$('strip').addEventListener('dblclick', e => { if (free(e)) send('window', { action: 'maximize' }); });
$('strip').addEventListener('contextmenu', e => { if (free(e)) send('window', { action: 'menu' }); });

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
  if (!editing) $('input').value = addressOf(tab);
  renderAddress(tab, same);
  const blocked = tab?.blocked ? String(tab.blocked) : '';
  if (same) roll($('blocked'), blocked); else $('blocked').textContent = blocked;
  $('shield').className = protectedNow() ? 'on' : '';
  const star = $('star'), marked = !!state.bookmarked;
  if (same && marked && !star.classList.contains('on')) { move(star.firstChild, [{ transform: 'scale(.4) rotate(-72deg)' }, { transform: 'none' }], 620, SPRING); burst(star); }
  star.classList.toggle('on', marked); star.hidden = !page;
  renderZoom(tab, same); renderPrivate(tab);
  const count = tab ? videosOf(tab.id).length : 0, videos = $('videos');
  if (count !== counted) {
    const label = count === 1 ? '1 Video' : count + ' Videos', grown = count && !counted;
    if (count) { if (counted && same) roll($('count'), label); else $('count').textContent = label; }
    videos.classList.toggle('found', count > 0);
    counted = count;
    // Der Knopf wächst aus dem Symbol heraus. Breite und Adresszeile stehen dabei schon fest.
    if (grown && same) {
      const rest = videos.offsetWidth - 36;
      move(videos.querySelector('.fill'), [{ clipPath: `inset(0 0 0 ${rest}px round 8px)` }, { clipPath: 'inset(0 0 0 0px round 8px)' }], 560, SPRING);
      move(videos.querySelector('.glyph'), [{ transform: `translateX(${rest}px)` }, { transform: 'none' }], 560, SPRING);
      move($('count'), [{ opacity: 0, transform: 'translateX(14px)' }, { opacity: 1, transform: 'none' }], 460, OUT, 90);
      setTimeout(() => { const wave = el('i', { className: 'ring' }); videos.append(wave); leave(wave, { opacity: 0, transform: 'scale(1.3, 1.7)' }, 800); }, 240);
    }
  }
  renderRing();
  for (const [id, names] of [['videos', ['videos']], ['downloads', ['downloads']], ['menu', ['bookmarks', 'history', 'settings']]]) $(id).setAttribute('aria-pressed', String(names.includes(panel)));
  swap($('maximize'), state.maximized ? 'restore' : 'maximize'); $('maximize').title = state.maximized ? 'Verkleinern' : 'Maximieren';
}
/** Fortschritt aller laufenden Downloads als Ring um das Symbol. Am Ende wird kurz ein Haken gezeichnet. */
const ring = shape('svg', { viewBox: '0 0 30 30', class: 'ring', 'aria-hidden': 'true' });
ring.append(shape('circle', { cx: 15, cy: 15, r: 13, pathLength: 1 }), shape('circle', { cx: 15, cy: 15, r: 13, pathLength: 1 }));
let busy = [];
function renderRing() {
  const node = $('downloads'), running = downloads.filter(d => d.state === 'running' || d.state === 'waiting'), known = running.filter(d => d.total > 0 || d.video);
  if (!busy.length && running.length) ring.lastChild.style.strokeDashoffset = 1;
  if (running.length) requestAnimationFrame(() => { ring.lastChild.style.strokeDashoffset = known.length ? 1 - known.reduce((sum, d) => sum + d.part, 0) / known.length : .72; });
  node.classList.toggle('busy', running.length > 0); node.classList.toggle('open', running.length > 0 && !known.length);
  if (!running.length && downloads.some(d => d.state === 'done' && busy.includes(d.id))) { ring.lastChild.style.strokeDashoffset = 0; confirm(node, 'download'); }
  busy = running.map(d => d.id);
}
/** Ein Punkt fliegt vom Knopf zu den Downloads, damit klar ist, wo das Video landet. */
function fly(from) {
  if (calm.matches) return;
  const a = from.getBoundingClientRect(), b = $('downloads').getBoundingClientRect(), dot = el('i', { className: 'fly' });
  dot.style.left = a.x + a.width / 2 + 'px'; dot.style.top = a.y + a.height / 2 + 'px';
  document.body.append(dot);
  const x = b.x + b.width / 2 - a.x - a.width / 2, y = b.y + b.height / 2 - a.y - a.height / 2;
  // Waagerecht und senkrecht mit verschiedenen Kurven ergibt einen Bogen.
  dot.animate([{ translate: '0 0' }, { translate: `${x}px 0` }], { duration: 620, easing: 'cubic-bezier(.3, 0, .3, 1)', fill: 'both' });
  dot.animate([{ translate: '0 0' }, { translate: `0 ${y}px` }], { duration: 620, easing: 'cubic-bezier(.5, -.25, .4, 1)', fill: 'both', composite: 'add' });
  dot.animate([{ opacity: 0, scale: .4 }, { opacity: 1, scale: 1, offset: .2 }, { opacity: 1, scale: 1, offset: .8 }, { opacity: 0, scale: .5 }], { duration: 640, fill: 'both' })
    .finished.then(() => { dot.remove(); move($('downloads'), [{ scale: .8 }, { scale: 1 }], 560, SPRING); });
}
function burst(node) { const wave = el('i', { className: 'wave' }); node.append(wave); leave(wave, { opacity: 0, transform: 'scale(2.4)' }, 520); }
/** In Ruhe zeigt die Leiste, worauf es ankommt: die Domain. Beim Anklicken erscheint die ganze Adresse. */
let address = null;
function renderAddress(tab, same) {
  const url = tab?.url || '', key = addressOf(tab);
  if (key === address) return;
  let parts = [key], host = key;
  if (!tab?.player && /^https?:/.test(url)) {
    const u = new URL(url);
    let rest = u.pathname + u.search + u.hash;
    try { rest = decodeURI(rest); } catch { /* bleibt kodiert */ }
    host = u.host;
    parts = [u.protocol === 'http:' && el('span', { className: 'plain' }, 'Nicht sicher'), el('b', {}, u.host.replace(/^www\./, '')), rest !== '/' && el('span', {}, rest)];
  }
  const shown = $('shown'), changed = shown.dataset.host !== host;
  address = key; shown.dataset.host = host;
  shown.replaceChildren(...parts.filter(Boolean));
  if (changed) move(shown, [{ opacity: 0, transform: same ? 'translateY(7px)' : 'none' }, { opacity: 1, transform: 'none' }], same ? 380 : 200);
}
for (const [id, name] of [['back', 'back'], ['forward', 'forward'], ['downloads', 'download'], ['menu', 'menu'], ['star', 'star']]) swap($(id), name);
$('downloads').append(ring); $('shield').prepend(icon('shield'));
$('videos').querySelector('.glyph').append(icon('video'));
trail($('bar'), '#bar > button:not(:disabled):not(.found)', 'X');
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
// Nimmt eine ladende Seite kurz den Fokus, gibt das Programm ihn sofort zurück. Getipptes darf dabei nicht verschwinden.
let away = 0, pressed = false;
addEventListener('pointerdown', e => { pressed = true; if ($('address').contains(e.target)) quiet(false); }, true);
for (const event of ['pointerup', 'pointercancel']) addEventListener(event, () => { pressed = false; }, true);
const quitInput = () => { clearTimeout(away); away = 0; edit(false); picked = -1; if (overlay === 'suggestions') closeOverlay(); renderBar(); };
/** Ein unberührter neuer Tab gibt den Fokus ganz ab. Sonst wäre die Leiste bei der Rückkehr ins Fenster doch markiert. */
const leaveInput = () => { const untouched = $('address').classList.contains('quiet'); quitInput(); if (untouched) input.blur(); };
input.onfocus = () => {
  if (away) { clearTimeout(away); away = 0; return; }
  edit(true); picked = -1;
  if (pressed) setTimeout(() => input.select()); else input.select();
};
input.onblur = () => { if (document.activeElement === input) { clearTimeout(away); away = setTimeout(leaveInput, 250); } else quitInput(); };
input.oninput = () => { edit(true); quiet(false); picked = -1; const query = input.value.trim(); if (query) send('suggest', { query }); else closeOverlay(); };
input.onkeydown = e => {
  if (e.key === 'Escape') { edit(false); input.blur(); }
  else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && overlay === 'suggestions') {
    e.preventDefault(); picked = (picked + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length + 1) % (suggestions.length + 1);
    if (picked === suggestions.length) picked = -1;
    showSuggestions();
  }
};
$('address').onsubmit = e => { e.preventDefault(); const value = picked >= 0 ? suggestions[picked].url : input.value; edit(false); input.blur(); send('navigate', { input: value }); };
const pick = trail($('over'), '.row');
function showSuggestions() {
  openOverlay('suggestions', suggestions.map(item => el('button', { className: 'row', 'data-key': item.url, onmousedown: e => { e.preventDefault(); edit(false); input.blur(); send('navigate', { input: item.url }); } },
    favicon(item.icon, hostOf(item.url)), el('span', { className: 'ellipsis' }, item.title || item.url), el('span', { className: 'muted ellipsis' }, item.url), item.bookmark && icon('bookmark'))));
  pick([...$('over').children].filter(node => !node.extra)[picked] || null);
}

// ---------- Streifen über der Seite (Vorschläge, Hinweise) ----------
let overlayTimer;
let closing = null;
function openOverlay(kind, content) {
  clearTimeout(overlayTimer);
  closing?.cancel(); closing = null;
  const box = $('over'), fresh = overlay !== kind;
  overlay = kind; box.hidden = false;
  if (fresh || kind === 'notice') { pick(null); box.replaceChildren(...content); enter(content, { y: -10, step: 16 }); } else patch(box, content);
  place();
}
function closeOverlay() {
  clearTimeout(overlayTimer);
  if (!overlay) return;
  overlay = null;
  const exit = closing = move($('over'), [{}, { opacity: 0, transform: 'translateY(-10px)' }], 150, 'ease-in');
  exit.finished.then(() => { if (closing === exit) { closing = null; $('over').hidden = true; place(); } }, () => {});
}
function notice(text, actions = [], time = 4000) {
  if (overlay === 'suggestions') return;
  openOverlay('notice', [el('div', { className: 'notice', role: 'status' }, el('span', { className: 'ellipsis' }, text), ...actions, iconButton('close', 'Schließen', closeOverlay))]);
  overlayTimer = setTimeout(closeOverlay, time);
}
let placed = '';
function place(force) {
  const r = $('page').getBoundingClientRect();
  // In schmalen Fenstern füllt die Seitenleiste alles, dann gehört der Streifen über sie.
  $('over').style.width = (r.width || innerWidth) + 'px';
  const cover = !$('over').hidden ? Math.max(0, $('over').getBoundingClientRect().bottom - r.top) : 0;
  const message = { x: r.x, y: r.y, w: r.width, h: r.height, cover, dpr: devicePixelRatio };
  const key = JSON.stringify(message);
  if (force || key !== placed) { placed = key; send('place', message); }
}
new ResizeObserver(() => place()).observe($('page'));
addEventListener('resize', () => place());

// ---------- Startseite ----------
let homeKey = '';
function renderHome() {
  if (active()?.private) { if (homeKey !== 'private') { homeKey = 'private'; showPrivateHome(); } return; }
  const key = JSON.stringify(home);
  if (key === homeKey) return;
  homeKey = key;
  const seen = new Set(), items = [...home.bookmarks, ...home.frequent].filter(item => !seen.has(item.url) && seen.add(item.url)).slice(0, 18);
  const tiles = items.map(item => el('button', { className: 'tile', title: item.url, onclick: () => send('navigate', { input: item.url }), onauxclick: e => { if (e.button === 1) send('open', { url: item.url, background: true }); } },
    el('span', { className: 'face' }, favicon(item.icon, item.title || hostOf(item.url))), el('span', { className: 'ellipsis' }, item.title || hostOf(item.url))));
  $('home').replaceChildren(tiles.length ? el('div', { className: 'tiles' }, tiles) : el('p', { className: 'muted' }, 'Hier erscheinen deine Lesezeichen und oft besuchte Seiten.'));
  tiles.forEach((tile, i) => { move(tile, [{ opacity: 0 }, { opacity: 1 }], 300, 'ease-out', i * 28); move(tile.firstChild, [{ transform: 'translateY(18px) scale(.7)' }, { transform: 'none' }], 640, SPRING, i * 28); });
}

// ---------- Seitenleiste ----------
const MENU = { bookmarks: 'Lesezeichen', history: 'Verlauf', settings: 'Einstellungen' };
let leaving = null;
/** Die Seite wird nur einmal verkleinert, dann gleitet der Inhalt herein. So ruckelt keine Webseite mit. */
function togglePanel(name) {
  const before = panel, box = $('panel'), order = Object.keys(MENU);
  panel = panel === name ? null : name;
  if (MENU[panel]) lastMenu = panel;
  if (panel === 'history') send('history', { query: '' });
  if (panel === 'bookmarks') send('home');
  leaving?.cancel(); leaving = null;
  if (!panel) {
    const exit = leaving = move(box, [{}, { transform: 'translateX(40px)', opacity: 0 }], 160, 'ease-in');
    exit.finished.then(() => { if (leaving === exit) { leaving = null; box.hidden = true; box.dataset.name = ''; place(); } }, () => {});
  } else {
    panelKey = ''; renderPanel(); place();
    if (!before) move(box, [{ transform: 'translateX(56px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 460);
    // Zwischen den drei Bereichen des Menüs gleitet der Inhalt in die Richtung, in die man wechselt.
    const side = MENU[before] && MENU[panel] ? Math.sign(order.indexOf(panel) - order.indexOf(before)) : 0;
    enter(box.querySelector('.body').children, side ? { x: side * 26, y: 0, step: 14 } : { y: 14, step: 26 });
  }
  renderBar();
}
const TITLES = { videos: 'Videos', downloads: 'Downloads', shield: 'Schutz' };
const empty = (...lines) => el('div', { className: 'empty' }, lines.map(line => el('p', {}, line)));
const link = (item, action) => el('div', { className: 'row', 'data-key': item.url + (item.time || '') }, favicon(item.icon, hostOf(item.url)),
  el('button', { className: 'text', title: item.url, onclick: () => send('navigate', { input: item.url }), onauxclick: e => { if (e.button === 1) send('open', { url: item.url, background: true }); } }, el('span', { className: 'ellipsis' }, item.title || item.url), el('span', { className: 'ellipsis muted' }, hostOf(item.url))), action);
const toggle = (label, hint, checked, onchange) => el('label', { className: 'setting' }, el('span', {}, label, hint && el('small', {}, hint)), el('input', { type: 'checkbox', checked, onchange }));

const decodeName = url => { const name = url.split(/[?#]/)[0].split('/').pop() || ''; try { return decodeURIComponent(name).slice(0, 90); } catch { return name.slice(0, 90); } };
const FORMAT_NAMES = { mp4: 'MP4', mkv: 'MKV', m4a: 'Nur Ton: M4A', mp3: 'Nur Ton: MP3', wav: 'Nur Ton: WAV' }, SOUND = ['m4a', 'mp3', 'wav'];
const wishes = new Map(); // gewählte Qualität, Format und Tonspur je Video
/** Speichern-Knopf und darunter die Auswahl von Qualität, Format und Tonspur. Was es nur einmal gibt, steht nicht zur Wahl. */
function saveControls(video, action) {
  const wish = wishes.get(video.url) || {}, choose = change => { wishes.set(video.url, { ...wish, ...change }); renderPanel(); };
  const own = video.type === 'file' ? (video.url.split(/[?#]/)[0].match(/\.(webm|mkv|mov|m4v)$/i)?.[1] || 'mp4').toLowerCase() : '';
  const formats = own && !FORMAT_NAMES[own] ? { [own]: own.toUpperCase(), ...FORMAT_NAMES } : FORMAT_NAMES, format = wish.format || own || 'mp4';
  const sizes = SOUND.includes(format) ? [] : [...new Set((video.info?.variants || []).map(v => v.height).filter(Boolean))].sort((a, b) => b - a);
  const tracks = [...new Set((video.info?.audio || []).map(track => track.name).filter(Boolean))];
  const pick = (label, options, chosen, change) => el('select', { title: label, 'aria-label': label, onchange: e => change(e.target.value) }, options.map(([value, text]) => el('option', { value: String(value), selected: value === chosen }, text)));
  return [button('Speichern', 'download', e => { fly(e.currentTarget); action({ height: wish.height || 0, format: format === own ? '' : format, audio: wish.audio || '' }); }),
    el('div', { className: 'choices' }, sizes.length > 1 && pick('Qualität zum Speichern', sizes.map(size => [size, size + 'p']), wish.height || sizes[0], value => choose({ height: Number(value) })),
    pick('Format zum Speichern', Object.entries(formats), format, value => choose({ format: value })),
      tracks.length > 1 && pick('Tonspur zum Speichern', [['', 'Standardton'], ...tracks.map(name => [name, 'Ton: ' + (LANGUAGES.of(name) || name)])], wish.audio || '', value => choose({ audio: value })))];
}
/** Aus „de“ wird „Deutsch“, Namen bleiben, wie sie sind. */
const LANGUAGES = { of(name) { try { return /^[a-z]{2,3}(-\w+)*$/i.test(name) && new Intl.DisplayNames('de', { type: 'language' }).of(name); } catch { return ''; } } };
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
/** Was unter dem Namen eines Downloads steht. */
function downloadFacts(d) {
  const size = bytes(d.received) + (d.total ? ' von ' + bytes(d.total) : ''), percent = Math.floor(d.part * 100) + ' %';
  if (d.state === 'done') return `${bytes(d.received)} von ${d.host}`;
  if (d.state === 'failed') return SAVE_ERRORS[d.error] || 'Abgebrochen';
  if (d.state === 'paused') return d.error ? SAVE_ERRORS[d.error] : 'Angehalten, ' + (d.total || !d.part ? size : percent);
  if (d.state === 'queued') return 'Wartet auf einen freien Platz';
  if (d.state === 'waiting') return 'Keine Verbindung. Geht von selbst weiter.';
  if (d.converting) return 'Wird umgewandelt, ' + percent;
  const left = d.left > 0 && d.left < 86400 ? d.left < 60 ? 'noch unter 1 Min.' : `noch ${d.left < 3600 ? Math.round(d.left / 60) + ' Min.' : Math.floor(d.left / 3600) + ' Std. ' + Math.floor(d.left % 3600 / 60) + ' Min.'}` : '';
  return [d.video && !d.total ? `${percent}, ${bytes(d.received)}` : size, d.speed > 0 && (d.speed / 1e6).toFixed(1).replace('.', ',') + ' MB/s', left].filter(Boolean).map(text => text.replaceAll(' ', '\u00a0')).join(' · ');
}
/** Dieselben Anbieter stehen mit ihren Adressen in windows/DnsProxy.cs und in DnsProxy.kt. */
const DNS = {
  system: ['Standard (dein Netz)', 'DNS deines Internetanbieters oder Routers'], cloudflare: ['Cloudflare (1.1.1.1)', 'Verschlüsselt, schnell, ohne Filter'], google: ['Google (8.8.8.8)', 'Verschlüsselt, ohne Filter'],
  quad9: ['Quad9 (9.9.9.9)', 'Verschlüsselt, sperrt gefährliche Seiten'], opendns: ['OpenDNS', 'Verschlüsselt, sperrt Betrugsseiten'], dns4eu: ['DNS4EU', 'Verschlüsselt, aus der EU, sperrt gefährliche Seiten'],
  adguard: ['AdGuard', 'Verschlüsselt, sperrt Werbung und Tracker'], cleanbrowsing: ['CleanBrowsing', 'Verschlüsselt, Familienfilter ohne Inhalte ab 18'], custom: ['Eigener Anbieter', 'Verschlüsselt über deine Adresse']
};
const DNS_ERRORS = { checking: 'Wird geprüft …', address: 'Das ist keine gültige Adresse. Sie beginnt mit https://.', silent: 'Dort antwortet kein DNS-Server. Prüfe die Adresse.' };
let dnsOwn = null; // offenes Feld für den eigenen Anbieter: null, '' oder ein Schlüssel aus DNS_ERRORS
const dnsName = () => settings.dns === 'custom' ? hostOf(settings.dnsOwn) : DNS[settings.dns]?.[0] || 'der DNS-Anbieter';
function dnsRows() {
  const own = dnsOwn !== null || settings.dns === 'custom', chosen = own ? 'custom' : settings.dns in DNS ? settings.dns : 'system';
  const pick = value => { dnsOwn = value === 'custom' ? '' : null; if (value !== 'custom') send('setting', { name: 'dns', value }); else if (settings.dnsOwn) { dnsOwn = null; send('setting', { name: 'dns', value }); } renderPanel(); };
  const check = e => { e.preventDefault(); const value = e.target.elements.dns.value.trim(); if (!value || dnsOwn === 'checking') return; dnsOwn = 'checking'; send('setting', { name: 'dnsOwn', value }); renderPanel(); };
  const hint = state.dns === 'fallback' && dnsOwn === null ? 'Gerade nicht erreichbar, es gilt das DNS deines Netzes.' : own && settings.dns !== 'custom' ? 'Gilt, sobald die Adresse geprüft ist' : DNS[chosen][1];
  return [el('label', { className: 'setting', 'data-key': 'dns' }, el('span', {}, 'DNS-Anbieter', el('small', {}, hint)), el('select', { onchange: e => pick(e.target.value) }, Object.entries(DNS).map(([value, [text]]) => el('option', { value, selected: value === chosen }, text)))),
    own && el('form', { className: 'own', 'data-key': 'dns ' + (settings.dnsOwn || ''), onsubmit: check },
      el('div', {}, el('input', { className: 'field', name: 'dns', type: 'text', inputMode: 'url', autocomplete: 'off', spellcheck: false, placeholder: 'https://dns.example/dns-query', 'aria-label': 'Adresse des DNS-Anbieters', value: settings.dnsOwn || '' }), el('button', { className: 'button', type: 'submit' }, 'Prüfen')),
      el('small', { role: 'status' }, DNS_ERRORS[dnsOwn] || 'Adresse für DNS über HTTPS, die dein Anbieter nennt'))].filter(Boolean);
}
const PANELS = {
  videos() {
    const tab = active(), list = tab ? videosOf(tab.id) : [];
    if (!list.length) return [media.get(tab?.id)?.drm ? empty('Das Video auf dieser Seite ist mit DRM geschützt. Es läuft nur auf der Seite selbst.') : empty('Auf dieser Seite wurde noch kein Video erkannt.', 'Starte das Video auf der Seite. Viele Seiten laden es erst dann.')];
    const nameOf = (video, index) => list.length > 1 && index ? decodeName(video.url) || hostOf(video.url) : tab.title || hostOf(tab.url);
    return list.map((video, index) => {
      const [save, choices] = canSave(video) ? saveControls(video, wish => send('save', { tab: tab.id, video: { url: video.url, type: video.type, title: nameOf(video, index), ...wish } })) : [];
      return el('div', { className: 'video', 'data-key': video.url },
      el('div', { className: 'name' }, nameOf(video, index)),
      el('div', { className: 'facts' }, videoFacts(video), ' · ', hostOf(video.url)),
      el('div', { className: 'actions' },
        !video.drm && button('Abspielen', 'play', () => send('play', { tab: tab.id, video: { url: video.url, type: video.type, title: tab.title || hostOf(tab.url) } }), !index),
        save,
        iconButton('copy', 'Link kopieren', e => { confirm(e.currentTarget, 'copy'); send('copy', { text: video.url }); })), choices);
    });
  },
  bookmarks() { return home.bookmarks.length ? home.bookmarks.map(item => link(item, iconButton('close', 'Lesezeichen entfernen', () => send('bookmark', { url: item.url })))) : [empty('Noch keine Lesezeichen.', 'Der Stern in der Adressleiste speichert die aktuelle Seite.')]; },
  history() {
    const out = [];
    let last = '';
    for (const item of historyItems) {
      const date = new Date(item.time), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(item.time).setHours(0, 0, 0, 0)) / 864e5);
      const day = days === 0 ? 'Heute' : days === 1 ? 'Gestern' : date.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
      if (day !== last) out.push(el('div', { className: 'day', 'data-key': day }, last = day));
      out.push(link(item, iconButton('close', 'Aus dem Verlauf entfernen', () => send('forget', { url: item.url, query: $('panel').querySelector('.field')?.value || '' }))));
    }
    return out.length ? out : [empty('Keine Einträge gefunden.')];
  },
  downloads() {
    const act = (d, action) => () => send('download', { id: d.id, action });
    const foot = el('div', { className: 'foot' }, el('div', { className: 'actions' }, button('Ordner öffnen', 'open', act({ id: '' }, 'folder')), button('Ordner ändern', null, act({ id: '' }, 'choose')),
      downloads.some(d => d.state === 'done' || d.state === 'failed') && button('Liste leeren', null, act({ id: '' }, 'clear'))), downloadFolder && el('p', { className: 'ellipsis muted', title: downloadFolder }, downloadFolder));
    if (!downloads.length) return [empty('Noch keine Downloads.', 'Erkannte Videos speicherst du in der Videoliste.'), foot];
    return [...downloads.map(d => {
      const busy = ['running', 'queued', 'waiting'].includes(d.state);
      return el('div', { className: 'row', 'data-key': d.id }, el('span', { className: 'text' }, el('span', { className: 'ellipsis', title: d.name }, d.name), el('span', { className: 'muted' }, downloadFacts(d)),
        (d.state === 'running' && (d.total > 0 || d.video) || (d.state === 'paused' || d.state === 'waiting') && d.part > 0) && el('span', { className: 'meter' }, el('i', { style: `transform:scaleX(${d.part})` }))),
      d.open && iconButton('play', 'Öffnen', act(d, 'open')),
      d.state === 'done' && iconButton('open', 'Im Ordner zeigen', act(d, 'show')),
      d.retry && iconButton('reload', 'Noch einmal versuchen', act(d, 'resume')),
      d.state === 'waiting' && iconButton('reload', 'Jetzt versuchen', act(d, 'resume')),
      d.state === 'paused' && iconButton('play', 'Fortsetzen', act(d, 'resume')),
      busy && iconButton('pause', 'Anhalten', act(d, 'pause')),
      iconButton('close', busy ? 'Abbrechen' : d.state === 'paused' ? 'Verwerfen' : 'Aus der Liste entfernen', act(d, busy ? 'cancel' : 'remove')));
    }), foot];
  },
  shield() {
    const tab = active();
    const dns = { secure: `Adressen werden verschlüsselt über ${dnsName()} gesucht.`, fallback: `${dnsName()} ist nicht erreichbar. Gerade gilt das DNS deines Netzes.`, system: 'Es gilt das DNS deines Netzes.' }[state.dns];
    if (!tab?.url) return [empty('Öffne eine Seite, um ihren Schutz zu sehen.', dns)];
    return [el('div', { className: 'big roll', 'data-roll': '1' }, String(tab.blocked)), el('div', { className: 'empty' }, `blockierte Anfragen auf ${hostOf(tab.url)}`),
      settings.engine === 'failed' && empty('Die Werbefilter konnten nicht geladen werden. Der Schutz ist gerade aus.'),
      toggle('Werbung blockieren', 'Gilt für diese Seite', !!state.ads, () => send('site', { name: 'ads' })),
      toggle('Popups erlauben', 'Gilt für diese Seite', !!state.popups, () => send('site', { name: 'popups' })),
      tab.popup && el('div', { className: 'setting' }, 'Ein Fenster oder eine Weiterleitung wurde blockiert.', button('Öffnen', 'open', () => send('popup'))), empty(dns)].filter(Boolean);
  },
  settings() {
    const flag = (name, label, hint) => toggle(label, hint, settings[name], e => send('setting', { name, value: e.target.checked }));
    const choice = (name, label, options) => el('label', { className: 'setting' }, label, el('select', { onchange: e => send('setting', { name, value: e.target.value }) }, Object.entries(options).map(([value, text]) => el('option', { value, selected: settings[name] === value }, text))));
    const updated = settings.engineUpdated ? 'Filter vom ' + new Date(settings.engineUpdated).toLocaleDateString('de-DE') : 'Mitgelieferte Filter';
    const group = title => el('div', { className: 'group', role: 'heading', 'aria-level': '2', 'data-key': title }, title);
    return [group('Allgemein'),
      choice('search', 'Suchmaschine', { google: 'Google', duckduckgo: 'DuckDuckGo', startpage: 'Startpage', ecosia: 'Ecosia', bing: 'Bing' }),
      choice('startPage', 'Startseite', { google: 'Google', own: 'Meine Lesezeichen' }),
      choice('theme', 'Aussehen', { system: 'Wie Windows', light: 'Hell', dark: 'Dunkel' }),
      flag('restoreSession', 'Tabs beim Start wiederherstellen'),
      group('Schutz und Privatsphäre'),
      flag('adblock', 'Werbung und Tracker blockieren', settings.engine === 'failed' ? 'Filter nicht verfügbar' : settings.engine === 'loading' ? 'Filter werden geladen' : updated),
      ...dnsRows(),
      flag('saveHistory', 'Verlauf speichern', 'Nur auf diesem PC'),
      flag('savePasswords', 'Passwörter speichern anbieten'),
      flag('allowLocal', 'Lokale Adressen erlauben', 'Für localhost beim Entwickeln. Dann erreichen auch Webseiten Dienste auf diesem PC.'),
      group('Daten'),
      el('div', { className: 'setting' }, el('span', {}, 'Lesezeichen übernehmen', el('small', {}, 'Aus Chrome, Edge und Brave auf diesem PC')), button('Übernehmen', 'bookmark', () => send('import'))),
      el('div', { className: 'setting' }, el('span', {}, 'Browserdaten', el('small', {}, 'Du wirst überall abgemeldet.')), button('Cookies löschen', null, () => send('clear'))),
      el('div', { className: 'setting' }, 'Verlauf', button('Verlauf löschen', null, () => send('forget'))),
      group('Updates'),
      flag('checkUpdates', 'Nach Updates suchen', 'Installiert wird erst, wenn du zustimmst.'),
      updateRow()];
  }
};
let panelKey = '';
function renderPanel() {
  if (!panel) return;
  $('panel').hidden = false;
  const tab = active();
  // Nur neu aufbauen, wenn sich etwas geändert hat. Sonst springen Fokus und Scrollposition.
  const key = JSON.stringify({ videos: [tab?.id, tab?.title, tab && videosOf(tab.id), media.get(tab?.id)?.drm, [...wishes]], bookmarks: home, history: historyItems, downloads: [downloads, downloadFolder], settings: [settings, update, state.dns, dnsOwn], shield: [tab?.url, tab?.blocked, tab?.popup, state.ads, state.popups, state.dns, settings.engine] }[panel]) + panel;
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
    if (MENU[panel]) { const button = head.querySelector('[aria-current=true]'), mark = head.querySelector('i'), before = mark.getBoundingClientRect();
      mark.style.left = button.offsetLeft + 'px'; mark.style.width = button.offsetWidth + 'px';
      if (before.width) move(mark, [{ transform: `translateX(${before.x - mark.getBoundingClientRect().x}px) scaleX(${before.width / button.offsetWidth})` }, { transform: 'none' }], 460); }
    $('panel').append(
      panel === 'history' ? el('input', { className: 'field', type: 'search', placeholder: 'Verlauf durchsuchen', 'aria-label': 'Verlauf durchsuchen', oninput: e => { clearTimeout(timer); timer = setTimeout(() => send('history', { query: e.target.value }), 120); } }) : '', el('div', { className: 'body' }));
  }
  const body = $('panel').querySelector('.body'), content = PANELS[panel]();
  if (same) patch(body, content, true); else { body.append(...content); trail(body, '.row'); }
}
function render() { renderTabs(); renderBar(); renderHome(); renderPanel(); }

// ---------- Nachrichten vom Programm ----------
let mediaTimer;
const receive = {
  state(m) { if (m.active !== state.active) edit(false); state = m; for (const id of media.keys()) if (!m.tabs.some(t => t.id === id)) media.delete(id); render(); },
  settings(m) { settings = m; render(); },
  home(m) { home = m; renderHome(); renderPanel(); },
  history(m) { historyItems = m.items; renderPanel(); },
  downloads(m) {
    const before = new Map(downloads.map(d => [d.id, d.state]));
    downloads = m.items; downloadFolder = m.folder || ''; renderBar(); renderPanel();
    for (const d of downloads) if (['running', 'waiting'].includes(before.get(d.id)) && panel !== 'downloads') {
      if (d.state === 'done') notice('Gespeichert: ' + d.name, [button('Im Ordner zeigen', 'open', () => { closeOverlay(); send('download', { id: d.id, action: 'show' }); })], 6000);
      else if ((d.state === 'failed' || d.state === 'paused') && d.error && d.error !== 'stopped') notice(SAVE_ERRORS[d.error] || 'Der Download ist fehlgeschlagen.', [], 6000);
    }
  },
  save(m) { startSave(m); },
  'save.stop'(m) { stopSave(m.id); },
  suggestions(m) { if (!editing || m.query !== input.value.trim()) return; suggestions = m.items; if (suggestions.length) showSuggestions(); else closeOverlay(); },
  focus(m) {
    input.focus();
    if (m.keep && editing) return;
    if (m.fresh) input.value = ''; else if ($('address').classList.contains('quiet')) input.value = addressOf(active());
    edit(true); quiet(!!m.fresh);
    input.select();
  },
  panel(m) { togglePanel(m.name); },
  notice(m) { notice(m.text); },
  'dns.check'(m) { if (dnsOwn !== 'checking') return; dnsOwn = m.error || null; if (!m.error) notice('Dein DNS-Anbieter ist aktiv.'); renderPanel(); },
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

// ---------- Private Tabs, Anheften, Zoom ----------
function decorateTab(node, tab) {
  node.classList.toggle('private', !!tab.private);
  node.classList.toggle('pinned', !!tab.pinned);
}
function renderPrivate(tab) { document.body.classList.toggle('private', !!tab?.private); }
function showPrivateHome() {
  const mark = el('div', { className: 'mark' }, icon('hidden'));
  const parts = [mark, el('h1', {}, 'Privater Tab'), el('p', {}, 'Verlauf, Cookies und Anmeldungen verschwinden, sobald du alle privaten Tabs schließt.'),
    el('p', { className: 'muted' }, 'Downloads und Lesezeichen bleiben. Webseiten und dein Internetanbieter können deinen Besuch weiterhin sehen.')];
  $('home').replaceChildren(el('div', { className: 'incognito' }, parts));
  parts.forEach((part, i) => move(part, [{ opacity: 0, transform: `translateY(${i ? 16 : 0}px) scale(${i ? 1 : .7})` }, { opacity: 1, transform: 'none' }], i ? 420 : 620, i ? OUT : SPRING, i * 60));
  // Der Strich zieht sich einmal durch das Auge.
  const path = mark.querySelector('path');
  path.setAttribute('pathLength', '1');
  move(path, [{ strokeDasharray: '1 1', strokeDashoffset: 1 }, { strokeDasharray: '1 1', strokeDashoffset: 0 }], 900, 'cubic-bezier(.6,0,.2,1)', 80);
}
let zoomed = 100;
function renderZoom(tab, same) {
  const node = $('zoom'), zoom = tab?.url && tab.zoom || 100;
  if (zoom === zoomed) return;
  const shown = !node.hidden;
  zoomed = zoom;
  node.hidden = zoom === 100;
  if (node.hidden) return;
  if (!node.firstChild) node.append(el('span'));
  if (shown && same) roll(node.firstChild, zoom + ' %'); else node.firstChild.textContent = zoom + ' %';
  if (!shown && same) move(node, [{ transform: 'scale(.7)', opacity: 0 }, { transform: 'none', opacity: 1 }], 460, SPRING);
}
function showTabMenu(id) {
  const tab = state.tabs.find(t => t.id === id);
  if (!tab) return;
  input.blur();
  const act = (label, name, cmd) => button(label, name, () => { closeOverlay(); send(cmd, { tab: id }); });
  const others = state.tabs.some(t => t.id !== id && !t.pinned);
  openOverlay('tabmenu', [el('div', { className: 'tabmenu', role: 'group', 'aria-label': 'Tab' }, el('span', { className: 'ellipsis' }, tab.title || hostOf(tab.url) || 'Neuer Tab'),
    !tab.player && !tab.private && act(tab.pinned ? 'Lösen' : 'Anheften', 'pin', 'pin'),
    !tab.player && act('Duplizieren', 'copy', 'duplicate'),
    (tab.audible || tab.muted) && act(tab.muted ? 'Ton an' : 'Stummschalten', tab.muted ? 'sound' : 'mute', 'mute'),
    others && act('Andere schließen', 'close', 'others'))]);
  const buttons = $('over').querySelectorAll('button');
  buttons.forEach((node, i) => move(node, [{ opacity: 0, transform: 'translateY(-8px) scale(.94)' }, { opacity: 1, transform: 'none' }], 460, SPRING, 30 + i * 28));
  buttons[0]?.focus({ focusVisible: false });
}
const closeTabMenu = () => { if (overlay === 'tabmenu') closeOverlay(); };
addEventListener('blur', closeTabMenu); // Klick in die Webseite
addEventListener('pointerdown', e => { if (!$('over').contains(e.target)) closeTabMenu(); }, true);
addEventListener('keydown', e => { if (e.key === 'Escape') closeTabMenu(); });
$('newprivate').append(icon('hidden')); $('newprivate').onclick = () => send('private');
$('zoom').onclick = () => send('zoom', { by: 0 });

// ---------- Updates ----------
let update = { state: 'idle', version: '', part: 0 }, announced = '';
const installUpdate = () => send('update', { action: 'install' });
function updateRow() {
  const text = { checking: 'Es wird gesucht …', current: 'Du hast die neueste Version.', available: `Version ${update.version} ist da. Der Browser startet zum Installieren kurz neu.`, loading: `Version ${update.version} wird geladen, ${Math.floor(update.part * 100)} %`,
    ready: 'Das Update ist geprüft und wird installiert.', none: 'Es ist noch keine Version zum Herunterladen veröffentlicht.', offline: 'GitHub ist gerade nicht erreichbar. Versuche es später noch einmal.', invalid: 'Die geladene Datei war beschädigt und wurde gelöscht.' }[update.state];
  const busy = ['checking', 'loading', 'ready'].includes(update.state);
  return el('div', { className: 'setting update' }, el('span', {}, 'Version ' + settings.version, text && el('small', {}, text), update.state === 'loading' && el('span', { className: 'meter' }, el('i', { style: `transform:scaleX(${update.part})` }))),
    update.state === 'available' ? button('Aktualisieren', 'download', installUpdate, true) : !busy && button('Nach Updates suchen', 'reload', () => send('update')));
}
receive.update = m => {
  const before = update.state;
  update = m;
  $('menu').classList.toggle('news', m.state === 'available');
  renderPanel();
  if (m.state === 'available' && before !== 'available' && announced !== m.version && panel !== 'settings') {
    announced = m.version;
    notice(`Version ${m.version} ist da.`, [button('Aktualisieren', 'download', () => { closeOverlay(); togglePanel('settings'); installUpdate(); }, true)], 12000);
  }
};

// Beim Start setzt sich die Leiste in einem Zug zusammen.
enter([...$('bar').children], { y: -8, step: 16 });
render();
startEngine().catch(() => send('engine.status', { status: 'failed' }));
send('hello');
place(true);
