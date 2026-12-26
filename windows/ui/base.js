'use strict';
// Bausteine für Oberfläche und Player: Elemente, Symbole und Bewegung.
const $ = id => document.getElementById(id);
/** Baut Elemente. Texte aus Webseiten landen nur als Text im Dokument, nie als HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    // Handler liegen am Element, damit blend() sie austauschen kann.
    if (key.startsWith('on')) { (node.handlers ??= {})[key] = value; node.addEventListener(key.slice(2), e => node.handlers[key](e)); }
    else if (key in node && key !== 'list') node[key] = value; else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter(child => child != null && child !== false));
  return node;
}
const PATHS = {
  back: 'M10 3 5 8l5 5', forward: 'm6 3 5 5-5 5', reload: 'M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3', stop: 'm4 4 8 8m0-8-8 8', close: 'm4 4 8 8m0-8-8 8', plus: 'M8 3v10M3 8h10', check: 'm3.500 8.500 3 3 6-7',
  shield: 'M8 2 3 4v4c0 3 2 5 5 6 3-1 5-3 5-6V4z', star: 'm8 2 1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z',
  video: 'M2.5 3.5h11v9h-11zM7 6l3 2-3 2z', bookmark: 'M4 2.5h8v11L8 10.500l-4 3z', history: 'M8 4.500V8l2.500 1.500M2.500 8A5.500 5.500 0 1 0 4.500 3.800M2.500 2.500v2.500H5',
  download: 'M8 2.500v7M5 7l3 3 3-3M3 13h10', settings: 'M2.500 5h6M11.500 5h2M2.500 11h2M7.500 11h6M10 3.500v3M6 9.500v3', play: 'M5 3.500v9l7-4.500z', pause: 'M5.500 3.500v9M10.500 3.500v9', copy: 'M6 6h7.500v7.500H6zM10 6V2.500H2.500V10H6',
  menu: 'M2.500 5h11M2.500 11h11', minimize: 'M3.500 8h9', maximize: 'M4 4h8v8H4z', restore: 'M3.500 5.500h7v7h-7zM6 5.500v-2h6.500V10h-2',
  sound: 'M3 6.500v3h2l3 2.500V4L5 6.500zM10.500 6a3 3 0 0 1 0 4M12 4.200a5.500 5.500 0 0 1 0 7.600', mute: 'M3 6.500v3h2l3 2.500V4L5 6.500zM10.500 6.500l3 3m0-3-3 3', search: 'M7 2.500a4.500 4.500 0 1 0 0 9 4.500 4.500 0 0 0 0-9M10.300 10.300 13.500 13.500', open: 'M9 3h4v4M13 3 7.500 8.500M11 9v4H3V5h4',
  hidden: 'M1.800 8S4 4 8 4s6.200 4 6.200 4S12 12 8 12 1.800 8 1.800 8zM3 13 13 3', pin: 'M5.500 2.500h5M6.500 2.500v4L4.500 9.500h7l-2-3v-4M8 9.500v4',
  full: 'M3 6.500V3h3.500M9.500 3H13v3.500M13 9.500V13H9.500M6.500 13H3V9.500', small: 'M6.500 3v3.500H3M13 6.500H9.500V3M9.500 13V9.500H13M3 9.500h3.500V13', pip: 'M2.500 3.500h11v9h-11zM8.500 8.500h3v2h-3z'
};
function shape(name, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}
function icon(name) {
  const svg = shape('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  svg.append(shape('path', { d: PATHS[name] }));
  return svg;
}
function spinner() {
  const svg = shape('svg', { viewBox: '0 0 16 16', class: 'spin', 'aria-hidden': 'true' });
  svg.append(shape('circle', { cx: 8, cy: 8, r: 6.5, pathLength: 1 }));
  return svg;
}
const clock = s => { s = Math.max(0, Math.round(s)); const p = n => String(n).padStart(2, '0'); return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`; };

// ---------- Bewegung ----------
// Bewegt wird nur, was die Grafikkarte allein kann: Verschieben, Skalieren, Deckkraft. So läuft alles mit der vollen Bildrate des Monitors,
// auch wenn gerade eine Seite lädt. Wenn Windows Animationen reduziert, steht alles still.
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const token = name => getComputedStyle(document.documentElement).getPropertyValue(name);
const OUT = token('--out'), SPRING = token('--spring');
const still = { finished: Promise.resolve(), cancel() {}, currentTime: 0 };
const move = (node, frames, duration = 320, easing = OUT, delay = 0) => calm.matches ? still : node.animate(frames, { duration, easing, delay, fill: 'backwards' });
/** Lässt Elemente nacheinander hereingleiten. */
const enter = (nodes, { x = 0, y = 8, step = 20 } = {}) => [...nodes].filter(node => !node.extra).slice(0, 14).forEach((node, i) => move(node, [{ opacity: 0, transform: `translate(${x}px, ${y}px)` }, { opacity: 1, transform: 'none' }], 380, OUT, i * step));
/** Bewegung, nach der ein Element verschwindet. */
const leave = (node, frames, duration = 180) => { node.extra = true; node.inert = true; const done = () => node.remove(); move(node, [{}, frames], duration, 'ease-out').finished.then(done, done); };

/** Feder für eine Achse. Die Bahn wird vorab berechnet und läuft auf der Grafikkarte. Ein neues Ziel übernimmt Ort und Geschwindigkeit, darum gibt es nie einen Ruck. */
class Glide {
  constructor(node, axis = 'X') { Object.assign(this, { node, axis, target: 0, gap: 0, speed: 0, since: 0, run: null }); }
  /** Abstand zum Ziel und Geschwindigkeit nach t Sekunden, kritisch gedämpft. */
  path(t) { const w = 24, b = this.speed + w * this.gap, e = Math.exp(-w * t); return [(this.gap + b * t) * e, (b - w * (this.gap + b * t)) * e]; }
  now() { const [gap, speed] = this.run ? this.path((performance.now() - this.since) / 1000) : [0, 0]; return [this.target + gap, speed]; }
  /** from: sichtbarer Startpunkt, wenn das Layout gerade gesprungen ist. */
  to(target, { from, instant } = {}) {
    const [at, speed] = this.now();
    if (from === undefined && target === this.target && !instant) return;
    this.run?.cancel(); this.run = null;
    this.target = target; this.gap = (from ?? at) - target; this.speed = speed; this.since = performance.now();
    // Als eigene Eigenschaft, damit sich Verschieben und Skalieren nicht gegenseitig verzerren.
    const css = v => this.axis === 'X' ? `${v}px 0` : `0 ${v}px`;
    this.node.style.translate = target ? css(target) : '';
    if (instant || calm.matches || Math.abs(this.gap) + Math.abs(speed) / 24 < .5) return;
    const frames = [];
    let t = 0;
    for (; t < .6; t += 1 / 120) { const [gap] = this.path(t); frames.push({ translate: css(target + gap) }); if (t > .1 && Math.abs(gap) < .08) break; }
    frames.push({ translate: css(target) });
    const run = this.run = this.node.animate(frames, { duration: (t + 1 / 120) * 1000, easing: 'linear' });
    run.finished.then(() => { if (this.run === run) this.run = null; }, () => {});
  }
}
/** Hebt den Eintrag unter der Maus mit einer Fläche hervor, die von einem zum nächsten gleitet. Gibt eine Funktion zum Setzen von Hand zurück. */
function trail(box, selector, axis = 'Y') {
  const mark = el('i', { className: 'trail' }), glide = new Glide(mark, axis);
  mark.extra = true;
  let on = null;
  const show = node => {
    if (node === on && (!node || mark.isConnected)) return;
    const first = !on?.isConnected || !mark.isConnected;
    on = node;
    if (!node) { mark.style.opacity = 0; return; }
    if (!mark.isConnected) box.prepend(mark);
    mark.style.width = node.offsetWidth + 'px'; mark.style.height = node.offsetHeight + 'px';
    if (axis === 'Y') mark.style.left = node.offsetLeft + 'px'; else mark.style.top = node.offsetTop + 'px';
    glide.to(axis === 'Y' ? node.offsetTop : node.offsetLeft, { instant: first });
    mark.style.opacity = 1;
  };
  box.addEventListener('pointerover', e => { const node = e.target.closest(selector); show(node && box.contains(node) ? node : null); });
  box.addEventListener('pointerleave', () => show(null));
  box.trail = () => { if (on && !on.isConnected) show(null); };
  return show;
}
/** Tauscht ein Symbol mit kurzer Drehung aus, aber nur wenn es sich wirklich ändert. Der Haken wird gezeichnet. */
function swap(node, name) {
  if (node.dataset.icon === name) return;
  const first = !node.dataset.icon, old = node.querySelector(':scope > svg:not(.ring)');
  node.dataset.icon = name;
  const next = icon(name);
  if (old) old.replaceWith(next); else node.prepend(next);
  if (first) return;
  if (name === 'check') draw(next); else move(next, [{ opacity: 0, transform: 'rotate(-60deg) scale(.5)' }, { opacity: 1, transform: 'none' }], 360, SPRING);
}
function draw(svg) {
  const path = svg.firstChild;
  path.setAttribute('pathLength', 1); path.style.strokeDasharray = 1;
  move(path, [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 380);
}
/** Zeigt kurz einen Haken, wo sonst nichts bestätigt, dass der Klick ankam. */
function confirm(node, name) { swap(node, 'check'); clearTimeout(node.back); node.back = setTimeout(() => swap(node, name), 1400); }
/** Text, dessen Zeichen einzeln weiterrollen, wenn sie sich ändern. */
function roll(node, text) {
  const old = node.textContent;
  if (old === text) return;
  const up = parseFloat(text) >= parseFloat(old) ? 1 : -1, rolled = old && node.isConnected;
  node.classList.add('roll');
  const before = [...old], after = [...text];
  node.replaceChildren(...after.map((char, i) => {
    const cell = el('span', {}, char), last = before[i + before.length - after.length] ?? '';
    if (rolled && last !== char) {
      move(cell, [{ transform: `translateY(${up * 80}%)`, opacity: 0 }, { transform: 'none', opacity: 1 }], 380);
      if (last && !calm.matches) { const ghost = el('i', { 'data-char': last }); cell.append(ghost); leave(ghost, { transform: `translateY(${up * -160}%)`, opacity: 0 }, 260); }
    }
    return cell;
  }));
}

/** Bringt vorhandene Elemente auf den neuen Stand, statt sie auszutauschen. Fokus, Scrollposition und laufende Bewegungen bleiben. */
const alike = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName && a.dataset?.key === b.dataset?.key && a.type === b.type;
function blend(node, next) {
  if (node.nodeType !== 1) { if (node.data !== next.data) node.data = next.data; return; }
  if (next.handlers) Object.assign(node.handlers ??= {}, next.handlers);
  for (const { name } of [...node.attributes]) if (!next.hasAttribute(name) && name !== 'data-icon') node.removeAttribute(name);
  for (const { name, value } of next.attributes) if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  if (node.dataset.roll) { roll(node, next.textContent); return; }
  patch(node, [...next.childNodes]);
  if ('checked' in next) node.checked = next.checked;
  if (node.nodeName === 'SELECT' && node !== document.activeElement) node.value = next.value;
}
function patch(box, next, lively = false) {
  const old = [...box.childNodes].filter(node => !node.extra), left = new Set(old), top = lively && new Map(old.map(node => [node, node.offsetTop]));
  const keyed = new Map(old.filter(node => node.dataset?.key).map(node => [node.dataset.key, node]));
  const now = next.map(node => {
    const same = node.dataset?.key ? keyed.get(node.dataset.key) : old.find(other => left.has(other) && alike(other, node));
    if (!same || !left.has(same) || !alike(same, node)) return node;
    left.delete(same); blend(same, node);
    return same;
  });
  for (const node of left) {
    if (!lively || node.nodeType !== 1 || calm.matches) { node.remove(); continue; }
    Object.assign(node.style, { position: 'absolute', top: top.get(node) + 'px', left: node.offsetLeft + 'px', width: node.offsetWidth + 'px', pointerEvents: 'none' });
    leave(node, { opacity: 0, transform: 'scale(.97)' });
  }
  let cursor = box.firstChild;
  for (const node of now) {
    while (cursor?.extra) cursor = cursor.nextSibling;
    if (cursor === node) cursor = cursor.nextSibling; else box.insertBefore(node, cursor);
  }
  if (lively && !calm.matches) {
    let fresh = 0;
    const spots = now.map(node => node.offsetTop);
    now.forEach((node, i) => {
      if (!top.has(node)) move(node, [{ opacity: 0, transform: 'translateY(-10px)' }, { opacity: 1, transform: 'none' }], 380, OUT, Math.min(fresh++, 10) * 24);
      else if (top.get(node) !== spots[i]) move(node, [{ transform: `translateY(${top.get(node) - spots[i]}px)` }, { transform: 'none' }], 420);
    });
  }
  box.trail?.();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  const root = document.documentElement;
  root.classList.add('dimming');
  setTimeout(() => root.classList.remove('dimming'), 450);
});
