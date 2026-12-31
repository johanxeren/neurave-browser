// Macht Bilder aller Ansichten in hell und dunkel, breit (1280), mittel (760) und schmal (560): node tests/ansichten.mjs [Ordner]
import { chromium } from 'playwright-core';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, extname } from 'node:path';
const out = process.argv[2] || 'dist/ansichten'; mkdirSync(out, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const O = 'https://browser.neurave.internal';
const b = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
const item = (title, url) => ({ title, url, icon: '' });
async function run(name, width, scheme) {
  const page = await b.newPage({ viewport: { width, height: 760 }, colorScheme: scheme });
  page.on('pageerror', e => console.log(name, e.message));
  await page.exposeBinding('__post', () => {});
  await page.addInitScript(() => { const t = new EventTarget(); window.chrome = { webview: { postMessage: m => window.__post(1), addEventListener: (...a) => t.addEventListener(...a) } }; window.__receive = data => t.dispatchEvent(new MessageEvent('message', { data })); });
  await page.route(O + '/**', r => { const f = join('windows/ui', new URL(r.request().url()).pathname); return existsSync(f) ? r.fulfill({ body: readFileSync(f), headers: { 'content-type': types[extname(f)] || 'application/octet-stream' } }) : r.fulfill({ status: 404 }); });
  await page.goto(O + '/index.html');
  const push = d => page.evaluate(x => window.__receive(x), d);
  await push({ type: 'settings', adblock: true, dns: 'cloudflare', dnsOwn: '', restoreSession: true, saveHistory: true, search: 'google', startPage: 'google', theme: 'system', engine: 'ready', engineUpdated: 0, version: '1.1.0', checkUpdates: true });
  const names = ['Wikipedia', 'Tagesschau', 'YouTube', 'GitHub', 'Netflix', 'Amazon', 'Reddit', 'Spiegel', 'Heise'];
  await push({ type: 'home', bookmarks: names.map(n => item(n, `https://${n.toLowerCase()}.example/`)), frequent: [] });
  await push({ type: 'state', active: 'a', ads: true, dns: 'secure', tabs: [{ id: 'a', url: 'https://filme.example/film', title: 'Naturdokumentation', icon: '', blocked: 14, back: true, zoom: 125 }, { id: 'b', url: 'https://github.com/', title: 'GitHub', icon: '', audible: true }, { id: 'c', url: 'https://x.example/', title: 'Nachrichten', icon: '' }] });
  await push({ type: 'media', tab: 'a', report: { url: 'https://cdn.example/m.m3u8', source: 'network', mime: '', body: '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",NAME="Deutsch",LANGUAGE="de"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",NAME="en",LANGUAGE="en"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1920x1080\nb.m3u8\n' } });
  await push({ type: 'media', tab: 'a', report: { url: 'https://cdn.example/trailer.mp4', source: 'network', mime: 'video/mp4', body: '' } });
  await push({ type: 'downloads', items: [{ id: '1', name: 'Naturdokumentation Teil 2.mp4', host: 'cdn.example', received: 183500800, total: 0, part: .42, video: true, state: 'running' }, { id: '2', name: 'Konzert.mp4', host: 'cdn.example', received: 734003200, total: 1, part: 1, video: true, state: 'done' }, { id: '3', name: 'Alt.mp4', host: 'x', received: 1, part: 0, video: true, state: 'failed', error: 'encrypted' }] });
  await page.waitForTimeout(1300);
  await page.screenshot({ path: `${out}/${name}-start.png` });
  for (const p of ['videos', 'downloads', 'shield', 'bookmarks', 'history', 'settings']) {
    await page.evaluate(p => { if (panel !== p) togglePanel(p); }, p);
    if (p === 'history') await push({ type: 'history', items: names.map((n, i) => ({ ...item(n, `https://${n.toLowerCase()}.example/`), time: Date.now() - i * 2e7 })) });
    await page.waitForTimeout(700);
    if (p === 'bookmarks') await page.hover('#panel .row:nth-of-type(2)');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${out}/${name}-${p}.png` });
  }
  await page.evaluate(() => { document.querySelector('#panel .body').scrollTop = 9999; }); await page.waitForTimeout(150);
  await page.screenshot({ path: `${out}/${name}-settings2.png` });
  await page.evaluate(() => togglePanel('settings')); await page.waitForTimeout(300);
  await page.fill('#input', 'git'); await push({ type: 'suggestions', query: 'git', items: [{ ...item('GitHub', 'https://github.com/'), bookmark: true }, item('Git', 'https://git-scm.com/')] });
  await page.waitForTimeout(500); await page.screenshot({ path: `${out}/${name}-suche.png` });
  await page.keyboard.press('Escape'); await page.locator('.tab').first().click({ button: 'right' }); await page.waitForTimeout(700);
  await page.screenshot({ path: `${out}/${name}-tabmenu.png` });
  await page.close();
}
await Promise.all([run('hell', 1280, 'light'), run('dunkel', 1280, 'dark'), run('mittel', 760, 'light'), run('schmal', 560, 'dark')]);
await b.close();
