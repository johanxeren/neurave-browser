// Bedienung der Oberfläche: Tippen im neuen Tab, viele Tabs, Vorschläge, Downloadliste und Tonspuren im Player.
// Benötigt ffmpeg und Chrome (Pfad über CHROME änderbar).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ORIGIN = 'https://browser.neurave.internal';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.mpd': 'application/dash+xml' };
let chrome;
const wait = async (check, text) => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 100)); } assert.fail('Zeit abgelaufen: ' + text); };
before(async () => { chrome = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--autoplay-policy=no-user-gesture-required'] }); });
after(() => chrome?.close());

async function open(path, { width = 1280, clips } = {}) {
  const page = await chrome.newPage({ viewport: { width, height: 800 } }), sent = [], problems = [];
  page.on('pageerror', e => problems.push(e.message));
  await page.exposeBinding('__post', (_, json) => { sent.push(JSON.parse(json)); });
  await page.addInitScript(() => {
    const target = new EventTarget();
    window.chrome = { webview: { postMessage: m => window.__post(JSON.stringify(m)), addEventListener: (...a) => target.addEventListener(...a) } };
    window.__receive = data => target.dispatchEvent(new MessageEvent('message', { data }));
  });
  await page.route(ORIGIN + '/**', route => {
    const url = new URL(route.request().url());
    const file = url.pathname === '/p' ? join(clips, new URL(url.searchParams.get('u')).pathname) : join('windows/ui', url.pathname);
    return existsSync(file) ? route.fulfill({ body: readFileSync(file), headers: { 'content-type': types[extname(file)] || 'application/octet-stream' } }) : route.fulfill({ status: 404 });
  });
  await page.goto(ORIGIN + path);
  return { page, sent, problems, push: data => page.evaluate(d => window.__receive(d), data) };
}
const tab = (id, url = `https://${id}.example/`) => ({ id, url, title: 'Tab ' + id, icon: '', loading: false, blocked: 0 });
const state = (tabs, active) => ({ type: 'state', tabs, active, dns: 'secure', ads: true, popups: false, bookmarked: false });

test('Neuer Tab: Getipptes bleibt stehen, auch wenn die Startseite lädt und kurz den Fokus nimmt', async () => {
  const { page, push, problems } = await open('/index.html');
  const google = tab('b', 'https://www.google.com/');
  await push(state([tab('a')], 'a'));
  await page.focus('#input');
  await page.keyboard.type('alter text');
  await push(state([tab('a'), google], 'b'));
  assert.equal(await page.inputValue('#input'), google.url, 'Der neue Tab zeigt nicht den Text des alten');
  await push({ type: 'focus' });
  await page.keyboard.type('wet');
  await push(state([tab('a'), { ...google, loading: true }], 'b'));
  // Die Startseite holt sich den Fokus, das Programm gibt ihn sofort zurück.
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); input.dispatchEvent(new FocusEvent('blur')); });
  await push(state([tab('a'), { ...google, title: 'Google' }], 'b'));
  await page.evaluate(() => input.dispatchEvent(new FocusEvent('focus')));
  await push({ type: 'focus', keep: true });
  await page.waitForTimeout(400);
  await page.keyboard.type('ter');
  assert.equal(await page.inputValue('#input'), 'wetter');
  assert.deepEqual(problems, []);
  await page.close();
});

test('Neuer Tab: Adressleiste ist leer und nicht markiert, bis man tippt', async () => {
  const { page, push, problems } = await open('/index.html');
  const google = tab('b', 'https://www.google.com/');
  const look = () => page.evaluate(() => ({ text: input.value, marked: input.selectionEnd - input.selectionStart, focus: document.activeElement === input, ring: getComputedStyle($('address')).boxShadow }));
  await push(state([tab('a')], 'a'));
  await page.waitForTimeout(250);
  const calm = (await look()).ring;
  await push(state([tab('a'), google], 'b'));
  await push({ type: 'focus', fresh: true });
  await push(state([tab('a'), { ...google, title: 'Google' }], 'b'));
  await page.waitForTimeout(250);
  assert.deepEqual(await look(), { text: '', marked: 0, focus: true, ring: calm });
  await page.keyboard.type('wetter');
  await page.waitForTimeout(250);
  const typed = await look();
  assert.equal(typed.text, 'wetter');
  assert.notEqual(typed.ring, calm, 'Beim Tippen zeigt der Rahmen, wo der Text landet');

  // Strg+L markiert weiterhin die ganze Adresse.
  await push(state([tab('a')], 'a'));
  await push(state([tab('a'), google], 'b'));
  await push({ type: 'focus', fresh: true });
  await push({ type: 'focus', keep: false });
  assert.deepEqual([(await look()).text, (await look()).marked], [google.url, google.url.length]);

  // Fenster verlassen und zurückkommen: Die Leiste bleibt unauffällig und zeigt die Adresse.
  await push(state([tab('a')], 'a'));
  await push(state([tab('a'), google], 'b'));
  await push({ type: 'focus', fresh: true });
  await page.evaluate(() => input.dispatchEvent(new FocusEvent('blur')));
  await page.waitForTimeout(500);
  const back = await look();
  assert.deepEqual([back.text, back.focus, back.ring], [google.url, false, calm]);
  assert.deepEqual(problems, []);
  await page.close();
});

test('Viele Tabs verdecken weder den Plus-Knopf noch die Fensterknöpfe, der aktive ist sichtbar', async () => {
  const { page, push } = await open('/index.html', { width: 700 });
  const many = Array.from({ length: 40 }, (_, i) => tab('t' + i));
  await push(state(many, 't39'));
  await page.waitForTimeout(700);
  const look = () => page.evaluate(() => {
    const hit = id => { const r = document.getElementById(id).getBoundingClientRect(); return document.getElementById(id).contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); };
    const t = document.querySelector('.tab[aria-selected=true]').getBoundingClientRect();
    return { newtab: hit('newtab'), quit: hit('quit'), minimize: hit('minimize'), shown: document.elementFromPoint(t.x + t.width / 2, t.y + 15)?.closest('.tab')?.getAttribute('aria-selected') === 'true' };
  });
  const all = { newtab: true, quit: true, minimize: true, shown: true };
  assert.deepEqual(await look(), all);
  await push(state(many, 't0'));
  await page.waitForTimeout(700);
  assert.deepEqual(await look(), all);
  await page.close();
});

test('Ein alter Vorschlag wird nach Escape nicht mehr geöffnet', async () => {
  const { page, push, sent } = await open('/index.html');
  await push(state([tab('a')], 'a'));
  await page.fill('#input', 'git');
  await push({ type: 'suggestions', query: 'git', items: [{ title: 'GitHub', url: 'https://github.com/', icon: '' }] });
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape');
  await push({ type: 'focus' });
  await page.keyboard.press('Enter');
  await wait(() => sent.some(m => m.cmd === 'navigate'), 'Eingabe');
  assert.equal(sent.find(m => m.cmd === 'navigate').input, 'https://a.example/');
  await page.close();
});

test('Abbrechen klappt, obwohl sich die Downloadliste während des Klicks erneuert', async () => {
  const { page, push, sent } = await open('/index.html');
  const item = received => ({ type: 'downloads', items: [{ id: 'd', name: 'film.mp4', host: 'x.example', received, total: 100, part: received / 100, video: false, error: '', state: 'running' }] });
  await push(state([tab('a')], 'a'));
  await push(item(1));
  await page.evaluate(() => togglePanel('downloads'));
  await page.waitForTimeout(500);
  await page.hover('#panel .row');
  const box = await page.locator('#panel .row').getByLabel('Abbrechen').boundingBox();
  await page.mouse.move(box.x + 15, box.y + 15); await page.mouse.down();
  await push(item(2));
  await page.mouse.up();
  await wait(() => sent.some(m => m.cmd === 'download' && m.action === 'cancel'), 'Abbrechen');
  await push(item(50));
  assert.match(await page.textContent('#panel .row .muted'), /von/);
  await page.close();
});

test('Löschen eines Eintrags behält die Suche im Verlauf', async () => {
  const { page, push, sent } = await open('/index.html');
  await push(state([tab('a')], 'a'));
  await page.evaluate(() => togglePanel('history'));
  await push({ type: 'history', items: [{ url: 'https://x.example/', title: 'X', time: Date.now(), icon: '' }] });
  await page.fill('#panel .field', 'x');
  await page.hover('#panel .row'); await page.click('#panel .row .iconbutton');
  await wait(() => sent.some(m => m.cmd === 'forget'), 'Löschen');
  assert.equal(sent.find(m => m.cmd === 'forget').query, 'x');
  await page.close();
});

test('DASH mit zwei Sprachen: Ton umschalten, Qualität ändert die Sprache nicht', async () => {
  const clips = mkdtempSync(join(tmpdir(), 'ton-'));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=25:d=6', '-f', 'lavfi', '-i', 'sine=300:d=6', '-f', 'lavfi', '-i', 'sine=900:d=6', '-filter_complex', '[0:v]split[a][b];[b]scale=320:180[c]',
    '-map', '[a]', '-map', '[c]', '-map', '1:a', '-map', '2:a', '-metadata:s:a:0', 'language=deu', '-metadata:s:a:1', 'language=eng', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-adaptation_sets', 'id=0,streams=0,1 id=1,streams=2 id=2,streams=3', '-f', 'dash', 'film.mpd'], { cwd: clips });
  const { page, push, sent, problems } = await open('/player.html', { clips });
  // Zugriff auf den Player nur für den Test.
  await page.evaluate(() => { const attach = shaka.Player.prototype.attach; shaka.Player.prototype.attach = function (...a) { window.probe = this; return attach.apply(this, a); }; });
  await wait(() => sent.includes('ready'), 'bereit');
  await push({ type: 'dash', url: 'https://cdn.example/film.mpd', title: 'Test' });
  await wait(() => page.evaluate('video.currentTime > 0.2'), 'Wiedergabe');
  const now = () => page.evaluate(() => { const t = probe.getVariantTracks().find(t => t.active); return [t.language, t.height]; });
  const other = (await now())[0] === 'de' ? 'en' : 'de';
  await page.click('#audio');
  assert.equal(await page.locator('.menu:not([inert]) button').count(), 2);
  await page.locator('.menu button[aria-checked=false]').click();
  await wait(async () => (await now())[0] === other, 'Sprache gewechselt');
  for (const height of [180, 360]) {
    await page.click('#quality');
    await page.locator('.menu:not([inert]) button', { hasText: height + 'p' }).click();
    assert.equal(await page.textContent('#quality'), height + 'p');
    await wait(async () => (await now())[1] === height, height + 'p');
    assert.equal((await now())[0], other);
  }
  assert.deepEqual(problems, []);
  await page.close();
});

test('Freie Fläche neben den Tabs: Ziehen bewegt das Fenster, Doppelklick maximiert, Rechtsklick öffnet das Fenstermenü', async () => {
  const { page, push, sent, problems } = await open('/index.html');
  await push(state([tab('a'), tab('b')], 'a'));
  await page.waitForTimeout(600);
  const actions = () => sent.filter(m => m.cmd === 'window').map(m => m.action);
  const drag = async (x, y) => { await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 2, y); await page.mouse.move(x + 60, y + 40, { steps: 5 }); await page.mouse.up(); await page.waitForTimeout(100); };
  await page.mouse.click(800, 20);
  await page.waitForTimeout(100);
  assert.deepEqual(actions(), [], 'Ein Klick allein bewegt nichts');
  await drag(800, 20);
  assert.deepEqual(actions(), ['move'], 'Ziehen meldet sich genau einmal');
  await drag(800, 2);
  assert.deepEqual(actions(), ['move', 'move'], 'Auch der schmale Rand über den Tabs zieht');
  const { x, y } = await page.evaluate(() => { const r = document.querySelector('.tab').getBoundingClientRect(); return { x: r.left + 60, y: r.top + 16 }; });
  await drag(x, y);
  assert.deepEqual(actions(), ['move', 'move'], 'Ein Tab wird sortiert und zieht nicht das Fenster');
  await page.mouse.dblclick(800, 20);
  await page.mouse.click(800, 20, { button: 'right' });
  await page.waitForTimeout(100);
  assert.deepEqual(actions(), ['move', 'move', 'maximize', 'menu']);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('*')].filter(n => getComputedStyle(n).getPropertyValue('app-region') === 'drag').length), 0, 'Kein app-region: Das ließ das Programm stehen bleiben');
  assert.deepEqual(problems, []);
  await page.close();
});

test('DNS-Anbieter: wechseln, eigene Adresse prüfen lassen, Ausfall anzeigen', async () => {
  const { page, sent, push, problems } = await open('/index.html');
  const settings = { type: 'settings', adblock: true, dns: 'cloudflare', dnsOwn: '', search: 'google', startPage: 'google', theme: 'system', engine: 'ready', version: '1.0.0' };
  const asked = name => sent.filter(m => m.cmd === 'setting' && m.name === name).map(m => m.value);
  const text = () => page.textContent('#panel .setting[data-key=dns] small'), field = '#panel .own input', status = () => page.textContent('#panel .own small');
  await push(settings); await push(state([tab('a')], 'a'));
  await page.evaluate(() => togglePanel('settings'));
  const select = page.locator('#panel .setting[data-key=dns] select');
  assert.equal(await select.inputValue(), 'cloudflare');
  assert.equal(await page.locator(field).count(), 0);
  await select.selectOption('quad9');
  await wait(() => asked('dns').at(-1) === 'quad9', 'Wechsel zu Quad9');
  await push({ ...settings, dns: 'quad9' });
  assert.match(await text(), /gefährliche Seiten/);

  // Ohne Adresse ändert „Eigener Anbieter“ noch nichts am DNS.
  await select.selectOption('custom');
  await page.waitForSelector(field);
  assert.deepEqual(asked('dns'), ['quad9']);
  await page.fill(field, 'http://falsch.example');
  await page.click('#panel .own button');
  await wait(() => asked('dnsOwn').at(-1) === 'http://falsch.example', 'Prüfung');
  assert.match(await status(), /geprüft/);
  await push({ type: 'dns.check', error: 'address' });
  assert.match(await status(), /keine gültige Adresse/);
  assert.equal(await page.inputValue(field), 'http://falsch.example', 'Eingabe bleibt zum Verbessern stehen');
  await page.fill(field, 'dns.example'); await page.press(field, 'Enter');
  await wait(() => asked('dnsOwn').at(-1) === 'dns.example', 'zweite Prüfung');
  await push({ type: 'dns.check', error: '' });
  await push({ ...settings, dns: 'custom', dnsOwn: 'https://dns.example/dns-query' });
  await wait(async () => await page.inputValue(field) === 'https://dns.example/dns-query', 'geprüfte Adresse im Feld');
  await page.locator(field).scrollIntoViewIfNeeded();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/dns-eigener.png` });

  await push({ ...state([tab('a')], 'a'), dns: 'fallback' });
  assert.match(await text(), /nicht erreichbar/);
  await page.evaluate(() => togglePanel('shield'));
  assert.match(await page.textContent('#panel'), /dns\.example ist nicht erreichbar/);
  // Zurück zum Standard und wieder zum gemerkten eigenen Anbieter, ohne neu zu tippen.
  await page.evaluate(() => togglePanel('settings'));
  await select.selectOption('system'); await push({ ...settings, dns: 'system', dnsOwn: 'https://dns.example/dns-query' });
  await wait(async () => !await page.locator(field).count(), 'Feld ausgeblendet');
  await select.selectOption('custom');
  await wait(() => asked('dns').at(-1) === 'custom', 'gemerkter Anbieter');
  assert.deepEqual(problems, []);
  await page.close();
});
