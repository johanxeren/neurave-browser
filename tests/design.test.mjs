// Prüft die Regeln aus DESIGN.md: feste Maße im CSS, Kanten, Höhen, Kontrast und schmale Fenster in einem echten Chromium.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ORIGIN = 'https://browser.neurave.internal', types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let chrome;
before(async () => { chrome = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' }); });
after(() => chrome?.close());

test('Abstände, Radien und Schriftgrößen kommen nur aus den festen Werten', () => {
  const wrong = [];
  for (const name of ['base.css', 'app.css', 'player.css']) {
    const css = readFileSync('windows/ui/' + name, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, property, value] of css.matchAll(/(?:^|[{;\s])((?:padding|margin|gap|border-radius|font|font-size)(?:-(?:top|right|bottom|left))?):\s*([^;}]+)/g)) {
      const raw = value.replace(/\/\d+px/, '').match(/-?[\d.]+px/g) || [];
      // Erlaubt: Haarlinien, halbe Größen zum Zentrieren und die großen Flächen von Startseite und Player.
      if (raw.some(px => !['1px', '64px', '96px', '160px'].includes(px) && !(property.startsWith('margin') && px.startsWith('-')) && !/calc/.test(value))) wrong.push(`${name}: ${property}: ${value}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('iOS: Abstände und Radien liegen auf dem 4er-Raster', () => {
  const wrong = [];
  for (const file of readdirSync('ios/Sources')) for (const [text, value] of readFileSync('ios/Sources/' + file, 'utf8').matchAll(/(?:spacing: |padding\((?:\.\w+, )?)(\d+(?:\.\d+)?)\b/g)) if (value % 4 && value !== '2') wrong.push(file + ': ' + text);
  assert.deepEqual(wrong, []);
});

async function open(width, colorScheme) {
  const page = await chrome.newPage({ viewport: { width, height: 800 }, colorScheme, reducedMotion: 'reduce' }), sent = [];
  await page.exposeBinding('__post', (_, json) => { sent.push(JSON.parse(json)); });
  await page.addInitScript(() => {
    const target = new EventTarget();
    window.chrome = { webview: { postMessage: m => window.__post(JSON.stringify(m)), addEventListener: (...a) => target.addEventListener(...a) } };
    window.__receive = data => target.dispatchEvent(new MessageEvent('message', { data }));
  });
  await page.route(ORIGIN + '/**', route => {
    const file = join('windows/ui', new URL(route.request().url()).pathname);
    return existsSync(file) ? route.fulfill({ body: readFileSync(file), headers: { 'content-type': types[extname(file)] || 'application/octet-stream' } }) : route.fulfill({ status: 404 });
  });
  await page.goto(ORIGIN + '/index.html');
  const push = data => page.evaluate(d => window.__receive(d), data), item = name => ({ title: name, url: `https://${name.toLowerCase()}.example/`, icon: '' });
  await push({ type: 'settings', adblock: true, search: 'google', startPage: 'google', theme: 'system', engine: 'ready', version: '1.1.0' });
  await push({ type: 'home', bookmarks: ['Wikipedia', 'Tagesschau', 'Heise'].map(item), frequent: [] });
  await push({ type: 'state', active: 'a', ads: true, dns: 'secure', tabs: [{ id: 'a', url: 'https://filme.example/film', title: 'Ein sehr langer Titel für einen Film mit vielen Wörtern', icon: '', blocked: 14 }] });
  await push({ type: 'media', tab: 'a', report: { url: 'https://cdn.example/film.mp4', source: 'network', mime: 'video/mp4', body: '' } });
  await push({ type: 'downloads', items: [{ id: '1', name: 'Ein sehr langer Dateiname für einen gespeicherten Film mit vielen Wörtern.mp4', host: 'cdn.example', received: 734003200, total: 1, part: 1, video: true, state: 'done' }] });
  return { page, push, sent, item };
}

for (const [width, colorScheme] of [[1280, 'light'], [760, 'dark'], [560, 'light']]) test(`Oberfläche hält Kanten, Höhen und Kontrast ein: ${width} px, ${colorScheme}`, async () => {
  const { page, push, sent, item } = await open(width, colorScheme);
  for (const name of ['videos', 'downloads', 'shield', 'bookmarks', 'history', 'settings']) {
    await page.evaluate(n => togglePanel(n), name);
    if (name === 'history') await push({ type: 'history', items: ['Heise', 'Spiegel'].map((n, i) => ({ ...item(n), time: Date.now() - i * 1e8 })) });
    await page.waitForTimeout(80);
    const problems = await page.evaluate(() => {
      const out = [], panel = document.getElementById('panel'), box = panel.getBoundingClientRect(), body = panel.querySelector('.body');
      const say = (node, text) => out.push(`${text}: ${node.className || node.id || node.nodeName} "${node.textContent.slice(0, 30)}"`);
      if (body.scrollWidth > body.clientWidth) out.push('Inhalt ist breiter als die Seitenleiste');
      if (document.documentElement.scrollWidth > innerWidth) out.push('Fenster lässt sich seitlich scrollen');
      const start = box.left + parseFloat(getComputedStyle(panel).borderLeftWidth) + 16;
      // Textkante links: 16 px in jeder Ansicht.
      for (const node of panel.querySelectorAll('h2, .group, .day, .setting > span, .video .name, .empty, .row > :first-child:not(.trail)')) {
        const left = node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft);
        if (node.getClientRects().length && Math.abs(left - start) > .6) say(node, `linke Kante ${left - start}`);
      }
      const end = body.getBoundingClientRect().left + body.clientWidth - 16;
      for (const node of panel.querySelectorAll('.setting > :last-child:not(span), .row > .iconbutton:last-child')) if (Math.abs(node.getBoundingClientRect().right - end) > .6) say(node, 'rechte Kante');
      for (const node of document.querySelectorAll('button, select')) {
        const r = node.getBoundingClientRect();
        if (r.width && (r.height < 24 || r.width < 24)) say(node, `Klickfläche ${r.width}×${r.height}`);
      }
      for (const node of panel.querySelectorAll('.button, .iconbutton, select')) if (node.offsetHeight !== 32) say(node, `Höhe ${node.offsetHeight}`);
      if (panel.querySelectorAll('.button.primary').length > 1) out.push('mehr als ein hervorgehobener Knopf');
      return out;
    });
    assert.deepEqual(problems, [], name);
    await page.evaluate(n => togglePanel(n), name);
  }
  // Text braucht mindestens 4,5:1.
  const weak = await page.evaluate(() => {
    const read = name => { const c = document.createElement('canvas').getContext('2d'); c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const light = rgb => { const [r, g, b] = rgb.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
    const ratio = (a, b) => { const [x, y] = [light(read(a)), light(read(b))].sort((p, q) => q - p); return (x + .05) / (y + .05); };
    return [['--text', '--surface'], ['--muted', '--surface'], ['--muted', '--raised'], ['--muted', '--strip'], ['--accent', '--surface'], ['--on-accent', '--accent']].map(([a, b]) => [a, b, ratio(a, b)]).filter(([, , r]) => r < 4.5);
  });
  assert.deepEqual(weak, []);
  if (width < 600) {
    await page.evaluate(() => togglePanel('settings'));
    await page.waitForTimeout(100);
    assert.equal(sent.filter(m => m.cmd === 'place').at(-1).w, 0, 'Im schmalen Fenster gehört die Fläche der Seitenleiste');
    await push({ type: 'notice', text: 'Hinweis' });
    assert.equal(await page.evaluate(() => document.getElementById('over').offsetWidth), width);
    await page.evaluate(() => togglePanel('settings'));
    await page.waitForTimeout(100);
    assert.equal(sent.filter(m => m.cmd === 'place').at(-1).w, width);
  }
  await page.close();
});
