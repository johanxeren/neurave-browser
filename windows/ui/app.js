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

// ---------- Tableiste ----------
let dragged = null;
function renderTabs() {
  const nodes = state.tabs.map((tab, index) => {
    const name = tab.title || hostOf(tab.url) || 'Neuer Tab';
    const node = el('div', { className: 'tab' + (tab.asleep ? ' asleep' : ''), role: 'tab', title: name, tabIndex: tab.id === state.active ? 0 : -1, draggable: true, 'aria-selected': String(tab.id === state.active),
      onmousedown: e => { if (e.button === 0 && !e.target.closest('button')) send('activate', { tab: tab.id }); if (e.button === 1) e.preventDefault(); },
      onauxclick: e => { if (e.button === 1) send('close', { tab: tab.id }); },
      onkeydown: e => { if (e.key === 'Enter' && e.target === node) send('activate', { tab: tab.id }); },
      ondragstart: () => { dragged = tab.id; }, ondragover: e => { e.preventDefault(); node.classList.add('drop'); }, ondragleave: () => node.classList.remove('drop'),
      ondrop: () => { if (dragged && dragged !== tab.id) { const from = state.tabs.findIndex(t => t.id === dragged); send('move', { tab: dragged, index: from < index ? index - 1 : index }); } dragged = null; } },
      tab.loading ? el('span', { className: 'icon spin' }) : tab.player ? icon('play') : favicon(tab.icon, hostOf(tab.url)),
      el('span', { className: 'title ellipsis' }, name),
      (tab.audible || tab.muted) && el('button', { className: 'sound', title: tab.muted ? 'Ton an' : 'Stummschalten', onclick: () => send('mute', { tab: tab.id }) }, icon(tab.muted ? 'mute' : 'sound')),
      el('button', { className: 'close', title: 'Schließen (Strg+W)', 'aria-label': 'Tab schließen', onclick: () => send('close', { tab: tab.id }) }, icon('close')));
    return node;
  });
  $('tabs').replaceChildren(...nodes, el('button', { id: 'newtab', title: 'Neuer Tab (Strg+T)', 'aria-label': 'Neuer Tab', onclick: () => send('new') }, icon('plus')));
}

// ---------- Werkzeugleiste ----------
const protectedNow = () => settings.adblock && state.ads && settings.engine === 'ready';
function renderBar() {
  const tab = active();
  const page = !!tab?.url;
  $('back').disabled = !tab?.back; $('forward').disabled = !tab?.forward; $('reload').disabled = !page;
  $('reload').replaceChildren(icon(tab?.loading ? 'stop' : 'reload')); $('reload').title = tab?.loading ? 'Laden abbrechen' : 'Neu laden (F5)';
  $('progress').className = tab?.loading ? 'on' : '';
  if (!editing) $('input').value = tab?.player ? tab.title : tab?.url || '';
  $('shield').replaceChildren(icon('shield'), tab?.blocked ? String(tab.blocked) : ''); $('shield').className = protectedNow() ? 'on' : '';
  $('star').replaceChildren(icon('star')); $('star').className = state.bookmarked ? 'on' : ''; $('star').hidden = !page;
  const count = tab ? videosOf(tab.id).length : 0;
  $('videos').replaceChildren(icon('video'), count ? String(count) : ''); $('videos').classList.toggle('found', count > 0);
  const running = downloads.filter(d => d.state === 'running').length;
  $('downloads').replaceChildren(icon('download'), running ? String(running) : '');
  for (const name of ['videos', 'bookmarks', 'history', 'downloads', 'settings']) $(name).setAttribute('aria-pressed', String(panel === name));
  document.title = tab?.title || 'Neurave Browser';
}
for (const [id, name] of [['back', 'back'], ['forward', 'forward'], ['bookmarks', 'bookmark'], ['history', 'history'], ['settings', 'settings']]) $(id).replaceChildren(icon(name));
$('back').onclick = () => send('back'); $('forward').onclick = () => send('forward');
$('reload').onclick = () => send(active()?.loading ? 'stop' : 'reload');
$('star').onclick = () => send('bookmark');
$('shield').onclick = () => togglePanel('shield');
for (const name of ['videos', 'bookmarks', 'history', 'downloads', 'settings']) $(name).onclick = () => togglePanel(name);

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
function openOverlay(kind, content) { clearTimeout(overlayTimer); overlay = kind; $('over').replaceChildren(...content); $('over').hidden = false; place(); }
function closeOverlay() { clearTimeout(overlayTimer); overlay = null; $('over').hidden = true; place(); }
function notice(text, actions = [], time = 4000) {
  if (overlay === 'suggestions') return;
  openOverlay('notice', [el('div', { className: 'notice', role: 'status' }, el('span', { className: 'ellipsis' }, text), ...actions, iconButton('close', 'Schließen', closeOverlay))]);
  overlayTimer = setTimeout(closeOverlay, time);
}
let placed = '';
function place(force) {
  const r = $('page').getBoundingClientRect();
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
  const tile = item => el('button', { className: 'tile', title: item.url, onclick: () => send('navigate', { input: item.url }), onauxclick: e => { if (e.button === 1) send('open', { url: item.url, background: true }); } }, favicon(item.icon, item.title || hostOf(item.url)), el('span', { className: 'ellipsis' }, item.title || hostOf(item.url)));
  $('home').replaceChildren(
    el('h1', {}, 'Wohin möchtest du?'),
    el('button', { id: 'search', onclick: () => input.focus() }, icon('search'), 'Suchen oder Adresse eingeben'),
    ...(home.bookmarks.length ? [el('h2', {}, 'Lesezeichen'), el('div', { className: 'tiles' }, home.bookmarks.map(tile))] : []),
    ...(home.frequent.length ? [el('h2', {}, 'Oft besucht'), el('div', { className: 'tiles' }, home.frequent.map(tile))] : []),
    !home.bookmarks.length && !home.frequent.length ? el('p', { className: 'muted' }, 'Hier erscheinen deine Lesezeichen und oft besuchte Seiten.') : '');
}

// ---------- Seitenleiste ----------
function togglePanel(name) { panel = panel === name ? null : name; if (panel === 'history') send('history', { query: '' }); if (panel === 'bookmarks') send('home'); panelKey = ''; renderPanel(); renderBar(); place(); }
const TITLES = { videos: 'Videos', bookmarks: 'Lesezeichen', history: 'Verlauf', downloads: 'Downloads', settings: 'Einstellungen', shield: 'Schutz' };
const empty = (...lines) => el('div', { className: 'empty' }, lines.map(line => el('p', {}, line)));
const link = (item, action) => el('div', { className: 'row' }, favicon(item.icon, hostOf(item.url)),
  el('button', { className: 'text', title: item.url, onclick: () => send('navigate', { input: item.url }), onauxclick: e => { if (e.button === 1) send('open', { url: item.url, background: true }); } }, el('span', { className: 'ellipsis' }, item.title || item.url), el('span', { className: 'ellipsis muted' }, hostOf(item.url))), action);
const toggle = (label, hint, checked, onchange) => el('label', { className: 'setting' }, el('span', {}, label, hint && el('small', {}, hint)), el('input', { type: 'checkbox', checked, onchange }));

function videoFacts(video) {
  const info = video.info, facts = [];
  if (info?.live) facts.push(el('b', {}, 'Live'));
  if (info?.variants[0]?.height) facts.push((info.variants.length > 1 ? 'bis ' : '') + info.variants[0].height + 'p');
  facts.push({ hls: 'HLS', dash: 'DASH', file: (video.url.split(/[?#]/)[0].match(/\.(\w{3,4})$/)?.[1] || 'Datei').toUpperCase() }[video.type]);
  if (info?.duration && !info.live) facts.push(clock(info.duration));
  if (video.size) facts.push(bytes(video.size));
  if (info?.audio.length > 1) facts.push(info.audio.length + ' Tonspuren');
  if (info?.subtitles.length) facts.push('Untertitel');
  if (video.drm) facts.push('DRM-geschützt');
  return facts.flatMap((fact, i) => i ? [' · ', fact] : [fact]);
}
const PANELS = {
  videos() {
    const tab = active(), list = tab ? videosOf(tab.id) : [];
    if (!list.length) return [media.get(tab?.id)?.drm ? empty('Das Video auf dieser Seite ist mit DRM geschützt. Es läuft nur auf der Seite selbst.') : empty('Auf dieser Seite wurde noch kein Video erkannt.', 'Starte das Video auf der Seite. Viele Seiten laden es erst dann.')];
    return list.map((video, index) => el('div', { className: 'video' },
      el('div', { className: 'name' }, list.length > 1 && index ? decodeURIComponent(video.url.split(/[?#]/)[0].split('/').pop() || '').slice(0, 90) || hostOf(video.url) : tab.title || hostOf(tab.url)),
      el('div', { className: 'facts' }, videoFacts(video), ' · ', hostOf(video.url)),
      el('div', { className: 'actions' },
        !video.drm && button('Im Player öffnen', 'play', () => send('play', { tab: tab.id, video: { url: video.url, type: video.type, title: tab.title || hostOf(tab.url) } }), !index),
        button('Link kopieren', 'copy', () => send('copy', { text: video.url })))));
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
    if (!downloads.length) return [empty('Noch keine Downloads in dieser Sitzung.')];
    return downloads.map(d => el('div', { className: 'row' }, el('span', { className: 'text' }, el('span', { className: 'ellipsis', title: d.name }, d.name),
      el('span', { className: 'muted ellipsis' }, d.state === 'done' ? `${bytes(d.received)} von ${d.host}` : d.state === 'failed' ? 'Abgebrochen' : `${bytes(d.received)}${d.total ? ' von ' + bytes(d.total) : ''}${d.state === 'paused' ? ', angehalten' : ''}`),
      d.state === 'running' && d.total > 0 && el('span', { className: 'meter' }, el('i', { style: `width:${Math.min(100, d.received / d.total * 100)}%` }))),
      d.state === 'done' && iconButton('open', 'Im Ordner zeigen', () => send('download', { id: d.id, action: 'show' })),
      d.state === 'paused' && iconButton('play', 'Fortsetzen', () => send('download', { id: d.id, action: 'resume' })),
      iconButton('close', d.state === 'running' ? 'Abbrechen' : 'Aus der Liste entfernen', () => send('download', { id: d.id, action: d.state === 'running' ? 'cancel' : 'remove' }))));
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
    return [choice('search', 'Suchmaschine', { duckduckgo: 'DuckDuckGo', google: 'Google', startpage: 'Startpage', ecosia: 'Ecosia', bing: 'Bing' }),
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
  $('panel').hidden = !panel;
  if (!panel) return;
  const tab = active();
  // Nur neu aufbauen, wenn sich etwas geändert hat. Sonst springen Fokus und Scrollposition.
  const key = JSON.stringify({ videos: [tab?.id, tab?.title, tab && videosOf(tab.id), media.get(tab?.id)?.drm], bookmarks: home, history: historyItems, downloads, settings, shield: [tab?.url, tab?.blocked, tab?.popup, state.ads, state.popups, state.dns, settings.engine] }[panel]) + panel;
  if (key === panelKey) return;
  panelKey = key;
  const same = $('panel').dataset.name === panel;
  if (!same) {
    $('panel').dataset.name = panel;
    let timer;
    $('panel').replaceChildren(el('header', {}, el('h2', {}, TITLES[panel]), iconButton('close', 'Schließen', () => togglePanel(panel))),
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
  downloads(m) { downloads = m.items; renderBar(); renderPanel(); },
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
