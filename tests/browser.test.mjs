// Prüft Erkennung, Oberfläche, Werbeschutz und Player in einem echten Chromium. Das Windows-Programm wird dabei nachgestellt.
// Benötigt ffmpeg und Chrome (Pfad über CHROME änderbar).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { chromium } from 'playwright-core';
await import('../shared/media.js');

const ORIGIN = 'https://browser.neurave.internal';
const SHOTS = process.env.SHOTS;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.mp4': 'video/mp4', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment' };
const policy = /const string Policy = "([^"]+)"/.exec(readFileSync('windows/Shell.cs', 'utf8'))[1];
let chrome, clips;
const wait = async (check, text) => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 100)); } assert.fail('Zeit abgelaufen: ' + text); };
const errors = page => { const list = []; page.on('pageerror', e => list.push(e.message)); page.on('console', m => { if (process.env.DEBUG) console.log(m.text()); if (m.type() === 'error' && !/404/.test(m.text())) list.push(m.text()); }); return list; };

before(async () => {
  clips = mkdtempSync(join(tmpdir(), 'clips-'));
  const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { cwd: clips });
  ff('-f', 'lavfi', '-i', 'testsrc=s=640x360:r=25:d=8', '-f', 'lavfi', '-i', 'sine=d=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', 'film.mp4');
  ff('-i', 'film.mp4', '-c', 'copy', '-hls_time', '4', '-hls_list_size', '0', 'low.m3u8');
  ff('-i', 'film.mp4', '-c', 'copy', '-f', 'dash', 'film.mpd');
  writeFileSync(join(clips, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720\nlow.m3u8?hd\n');
  chrome = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--autoplay-policy=user-gesture-required'] });
});
after(() => chrome?.close());

/** Seite mit nachgestellter Brücke zum Programm. */
async function bridged(options = {}) {
  const page = await chrome.newPage({ viewport: { width: 1280, height: 800 }, ...options }), direct = await page.context().newCDPSession(page);
  const sent = [];
  await page.exposeBinding('__post', async ({ frame }, json) => { const m = JSON.parse(json); sent.push(typeof m === 'object' ? { ...m, frame: frame.url() } : m);
    // Wie SetupPlayer in Tabs.cs: Der Klick auf „Abspielen“ kam aus der Videoliste.
    if (m === 'play') await direct.send('Runtime.evaluate', { expression: 'video.play().catch(()=>{})', userGesture: true });
  });
  await page.addInitScript(() => {
    const target = new EventTarget();
    window.chrome = { webview: { postMessage: m => window.__post(JSON.stringify(m)), addEventListener: (...a) => target.addEventListener(...a) } };
    window.__receive = data => target.dispatchEvent(new MessageEvent('message', { data }));
  });
  // Nicht über page.evaluate: Das gälte als Klick in der Seite, und Video mit Ton dürfte immer starten.
  return { page, sent, push: data => direct.send('Runtime.evaluate', { expression: `window.__receive(${JSON.stringify(data)})` }) };
}
async function serveUi(page, files = new Map()) {
  await page.route(ORIGIN + '/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/write') {
      const id = url.searchParams.get('id'), at = Number(url.searchParams.get('at')), data = route.request().postDataBuffer();
      const old = files.get(id) ?? Buffer.alloc(0), next = Buffer.alloc(Math.max(old.length, at + data.length));
      old.copy(next); data.copy(next, at); files.set(id, next);
      return route.fulfill({ status: 200 });
    }
    if (url.pathname === '/p' || url.pathname === '/load') {
      const original = new URL(url.searchParams.get('u'));
      if (original.pathname === '/moved.m3u8') return reply(route, 'master.m3u8', { 'X-Final-Url': 'https://cdn.example/clips/master.m3u8' });
      if (!original.pathname.startsWith('/clips/')) return route.fulfill({ status: 404 });
      return reply(route, original.pathname.slice(7), {});
    }
    const file = join('windows/ui', url.pathname);
    return existsSync(file) ? route.fulfill({ body: readFileSync(file), headers: { 'content-type': types[extname(file)] || 'application/octet-stream', 'content-security-policy': policy } }) : route.fulfill({ status: 404 });
  });
}
function reply(route, name, extra) {
  const file = join(clips, name);
  if (!existsSync(file)) return route.fulfill({ status: 404 });
  const data = readFileSync(file), range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
  const headers = { 'content-type': types[extname(name)] || 'text/plain', 'access-control-allow-origin': '*', ...extra };
  if (!range) return route.fulfill({ body: data, headers });
  // Wie im Programm: offene Bereiche werden in Stücken beantwortet.
  const from = +range[1], to = Math.min(range[2] ? +range[2] : from + 65535, data.length - 1);
  return route.fulfill({ status: 206, body: data.subarray(from, to + 1), headers: { ...headers, 'content-range': `bytes ${from}-${to}/${data.length}` } });
}

test('Erkennung: Rahmen, getarnte Manifeste, Blob, MP4, dynamische Elemente', async () => {
  const { page, sent } = await bridged();
  await page.addInitScript({ path: 'shared/detect.js' });
  const master = readFileSync(join(clips, 'master.m3u8'), 'utf8');
  const pages = {
    'https://site.example/': '<title>Film</title><video src="https://cdn.example/clips/film.mp4"></video><iframe src="https://player.example/embed"></iframe><a href="https://ziel.example/x">x</a>',
    'https://player.example/embed': `<script>
      fetch('https://api.example/get?id=1').then(r => r.text());
      const x = new XMLHttpRequest(); x.open('GET', 'https://api.example/get?id=2'); x.responseType = 'arraybuffer'; x.send();
      URL.createObjectURL(new Blob(['#EXTM3U\\n#EXT-X-STREAM-INF:BANDWIDTH=1\\nhttps://cdn.example/blob/inner.m3u8'], { type: 'application/x-mpegurl' }));
      setTimeout(() => { const v = document.createElement('video'); v.src = 'https://cdn.example/spaet.webm'; document.body.append(v); }, 200);
      fetch('https://api.example/json').then(r => r.json()).then(j => { window.ok = j.ok; });
    </script>`
  };
  await page.route('**/*', route => {
    const url = route.request().url();
    if (pages[url]) return route.fulfill({ contentType: 'text/html', body: pages[url] });
    if (url.includes('/get?')) return route.fulfill({ contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: master });
    if (url.endsWith('/json')) return route.fulfill({ json: { ok: true }, headers: { 'access-control-allow-origin': '*' } });
    return route.fulfill({ status: 404 });
  });
  const problems = errors(page);
  await page.goto('https://site.example/');
  const found = (part, body) => sent.some(m => m.neurave === 'media' && m.d.url.includes(part) && (!body || m.d.body.startsWith('#EXTM3U')));
  await wait(() => found('film.mp4') && found('id=1', true) && found('id=2', true) && found('inner.m3u8') && found('spaet.webm'), 'alle Quellen gemeldet');
  assert.ok(sent.find(m => m.d?.url?.includes('id=1')).frame.startsWith('https://player.example'));
  assert.ok(!found('/json'));
  assert.equal(await page.frames()[1].evaluate('window.ok'), true);
  await page.click('a', { noWaitAfter: true });
  await wait(() => sent.some(m => m.neurave === 'intent' && m.d.url === 'https://ziel.example/x'), 'Linkklick');
  assert.deepEqual(problems.filter(p => !/Failed to load/.test(p)), []);
  await page.close();
});

test('Werbeschutz: nachgeladene Elemente melden, unsichtbare Links nicht als gewollten Klick werten', async () => {
  const { page, sent } = await bridged();
  await page.addInitScript({ path: 'shared/detect.js' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>x</title><p>Text</p>' }));
  await page.goto('https://site.example/');
  // Nach den festen Zeitpunkten (bis 8 s) kam früher nichts mehr an, etwa beim endlosen Scrollen.
  await page.waitForTimeout(8500);
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div class="spaete-werbung"></div>'));
  await wait(() => sent.some(m => m.neurave === 'dom' && m.d.classes.includes('spaete-werbung')), 'nachgeladene Klasse');
  const click = async html => {
    await page.evaluate(h => { document.body.innerHTML = h; document.querySelector('a').addEventListener('click', e => e.preventDefault()); }, html);
    const before = sent.length;
    await page.mouse.click(300, 300);
    await page.waitForTimeout(200);
    return sent.slice(before).some(m => m.neurave === 'intent');
  };
  const cover = 'position:fixed;inset:0;';
  assert.equal(await click(`<a href="https://werbung.example/" style="${cover}"></a>`), false);
  assert.equal(await click(`<a href="https://werbung.example/" style="${cover}opacity:0">Text</a>`), false);
  assert.equal(await click(`<a href="https://ziel.example/" style="${cover}">Zum Film</a>`), true);
  assert.equal(await click(`<a href="https://ziel.example/" style="${cover}"><img alt="" src="data:," width="900" height="700"></a>`), true);
  await page.close();
});

test('Oberfläche: Video speichern mit Qualitätswahl, Fortschritt und Hinweis', async () => {
  const { page, sent, push } = await bridged({ colorScheme: 'dark' }), problems = errors(page), files = new Map();
  await serveUi(page, files);
  await page.goto(ORIGIN + '/index.html');
  const last = cmd => sent.findLast(m => m.cmd === cmd);
  await wait(() => last('hello'), 'Oberfläche bereit');
  await push({ type: 'settings', adblock: true, engine: 'ready', theme: 'system' });
  await push({ type: 'state', active: 'a', tabs: [{ id: 'a', url: 'https://filme.example/film', title: 'Mein Testfilm', icon: '', loading: false, blocked: 3 }], ads: true });
  await push({ type: 'media', tab: 'a', report: { url: 'https://cdn.example/clips/master.m3u8', source: 'network', mime: '', body: readFileSync(join(clips, 'master.m3u8'), 'utf8') } });
  await wait(() => page.evaluate(() => document.getElementById('count').textContent === '1 Video'), 'Video erkannt');
  await page.click('#videos');
  assert.deepEqual(await page.locator('.choices option').allTextContents(), ['720p', '360p', 'MP4', 'MKV', 'Nur Ton: M4A', 'Nur Ton: MP3', 'Nur Ton: WAV']);
  await page.selectOption('.choices select[aria-label^=Format]', 'mp3');
  assert.equal(await page.locator('.choices select').count(), 1, 'Qualität ist beim Ton egal');
  await page.selectOption('.choices select[aria-label^=Format]', 'mp4');
  await page.selectOption('.choices select[aria-label^=Qualität]', '360');
  await page.waitForTimeout(500);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/speichern.png` });
  await page.click('.actions .button:nth-of-type(2)');
  await wait(() => last('save'), 'Speichern angefordert');
  assert.deepEqual(last('save').video, { url: 'https://cdn.example/clips/master.m3u8', type: 'hls', title: 'Mein Testfilm', height: 360, format: 'mp4', audio: '' });

  // Ab hier spielt der Test das Programm: Auftrag annehmen, Netz und Datei stellen.
  const item = { id: 'x1', name: 'Mein Testfilm.mp4', host: 'cdn.example', received: 0, total: 0, part: 0.42, video: true, error: '', state: 'running' };
  await push({ type: 'downloads', items: [item] });
  await push({ type: 'save', id: 'x1', url: 'https://cdn.example/clips/master.m3u8', kind: 'hls', height: 360 });
  await wait(() => last('saved'), 'Video fertig');
  assert.deepEqual([last('saved').id, last('saved').ok, last('saving').part], ['x1', true, 1]);
  writeFileSync(join(clips, 'fertig.mp4'), files.get('x1'));
  assert.match(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,nb_frames', '-of', 'csv=p=0', join(clips, 'fertig.mp4')]).toString(), /h264,200[\s\S]*aac/);
  // Nur der Ton: MP3 und WAV werden im Browser neu berechnet, unter der echten Sicherheitsrichtlinie der Oberfläche.
  for (const [format, codec] of [['mp3', 'mp3'], ['wav', 'pcm_s16le'], ['m4a', 'aac'], ['mkv', 'h264']]) {
    await push({ type: 'save', id: 'f-' + format, url: 'https://cdn.example/clips/master.m3u8', kind: 'hls', height: 360, format, audio: '', title: 'Mein Testfilm' });
    await wait(() => sent.some(m => m.cmd === 'saved' && m.id === 'f-' + format), format + ' fertig');
    assert.deepEqual([last('saved').ok, last('saved').error], [true, ''], format);
    writeFileSync(join(clips, 'fertig.' + format), files.get('f-' + format));
    const [name, length] = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name:format=duration', '-of', 'csv=p=0', join(clips, 'fertig.' + format)]).toString().trim().split('\n').filter((_, i, all) => i === 0 || i === all.length - 1);
    assert.equal(name, codec);
    assert.ok(Math.abs(length - 8) < .2, `${format} dauert ${length}`);
  }

  await push({ type: 'downloads', items: [{ ...item, state: 'done', received: 734003200, part: 1 }] });
  await page.click('#over .button');
  assert.deepEqual([last('download').id, last('download').action], ['x1', 'show']);
  await page.click('#downloads');
  await push({ type: 'downloads', items: [{ ...item, id: 'x2', name: 'Naturdokumentation Teil 2.mp4', received: 183500800, part: 0.42 }, { ...item, state: 'done', received: 734003200 }, { ...item, id: 'x3', name: 'Konzert.mp4', state: 'failed', error: 'encrypted' }] });
  await page.waitForTimeout(500);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/downloadliste.png` });
  assert.match(await page.textContent('#panel'), /42\s%,\s184\sMB/);
  // Alle Zustände, die von selbst oder auf Knopfdruck weitergehen
  await push({ type: 'downloads', folder: 'D:\\Filme', items: [{ ...item, speed: 8.4e6, left: 750, total: 2e9, received: 9e8, part: .45, name: 'Film.mp4' }, { ...item, id: 'x5', state: 'waiting', name: 'Serie Folge 3.mkv' }, { ...item, id: 'x6', state: 'paused', name: 'Vortrag.mp4' },
    { ...item, id: 'x7', state: 'queued', part: 0, name: 'Serie Folge 4.mkv' }, { ...item, id: 'x8', converting: true, name: 'Konzert.mp3' }, { ...item, id: 'x9', state: 'done', open: true, received: 9e6, name: 'Podcast.mp3' }, { ...item, id: 'x3', name: 'Konzert.mp4', state: 'failed', error: 'encrypted' }] });
  await page.waitForTimeout(500);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/downloadliste-neu.png` });
  for (const text of ['900 MB von 2,0 GB · 8,4 MB/s · noch 13 Min.', 'Geht von selbst weiter', 'Angehalten, 42 %', 'Wartet auf einen freien Platz', 'Wird umgewandelt, 42 %', 'D:\\Filme']) assert.ok((await page.textContent('#panel')).replaceAll('\u00a0', ' ').includes(text), text);
  for (const [id, label, action] of [['x1', 'Anhalten', 'pause'], ['x6', 'Fortsetzen', 'resume'], ['x5', 'Jetzt versuchen', 'resume'], ['x9', 'Öffnen', 'open']]) {
    await page.locator('#panel .row').filter({ hasText: { x1: 'Film.mp4', x5: 'Folge 3', x6: 'Vortrag', x9: 'Podcast' }[id] }).getByLabel(label).click({ force: true });
    await wait(() => last('download').id === id && last('download').action === action, label);
  }
  await page.click('text=Ordner ändern'); await wait(() => last('download').action === 'choose', 'Ordner ändern');
  await push({ type: 'downloads', items: [{ ...item, id: 'x2' }, { ...item, state: 'done' }] });
  assert.match(await page.textContent('#panel'), /verschlüsselt und lässt sich nicht speichern/);
  // Der Haken gehört nur zu einem Download, der auch angekommen ist.
  await page.waitForTimeout(1500);
  await push({ type: 'downloads', items: [{ ...item, id: 'x2', state: 'failed', error: 'network' }, { ...item, state: 'done' }] });
  assert.equal(await page.getAttribute('#downloads', 'data-icon'), 'download');
  await push({ type: 'downloads', items: [{ ...item, id: 'x4' }] });
  await push({ type: 'downloads', items: [{ ...item, id: 'x4', state: 'done', part: 1 }] });
  assert.equal(await page.getAttribute('#downloads', 'data-icon'), 'check');
  assert.deepEqual(problems, []);
  await page.close();
});

test('Oberfläche: Werbeschutz antwortet, Videoliste, Vorschläge, keine Fehler', async () => {
  for (const colorScheme of ['dark', 'light']) {
    const { page, sent, push } = await bridged({ colorScheme });
    await serveUi(page);
    const problems = errors(page);
    await page.goto(ORIGIN + '/index.html');
    await wait(() => sent.some(m => m.cmd === 'engine.status' && m.status === 'ready'), 'Filter bereit');
    const ask = async (id, m) => { await push({ type: 'engine', id, ...m }); await wait(() => sent.some(x => x.cmd === 'engine.answer' && x.id === id), 'Antwort'); return sent.find(x => x.id === id).answer; };
    assert.equal((await ask(1, { op: 'match', url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js', source: 'https://news.example/', kind: 'image' })).block, true);
    assert.deepEqual(await ask(2, { op: 'match', url: 'https://news.example/app.js', source: 'https://news.example/', kind: 'script' }), {});
    assert.ok((await ask(3, { op: 'match', url: 'https://imasdk.googleapis.com/js/sdkloader/ima3.js', source: 'https://news.example/', kind: 'script' })).body);
    assert.ok((await ask(4, { op: 'cosmetics', url: 'https://news.example/', dom: { classes: ['ad-slot'], ids: [], hrefs: [] } })).styles.includes('.ad-slot'));

    const item = (title, url) => ({ title, url, icon: '' });
    await push({ type: 'settings', adblock: true, dns: 'cloudflare', dnsOwn: '', restoreSession: true, saveHistory: true, search: 'google', startPage: 'google', theme: 'system', engine: 'ready', engineUpdated: 0, version: '1.0.0' });
    await push({ type: 'home', bookmarks: [item('Wikipedia', 'https://de.wikipedia.org/'), item('Tagesschau', 'https://www.tagesschau.de/')], frequent: [item('YouTube', 'https://www.youtube.com/'), item('GitHub', 'https://github.com/')] });
    const tab = { id: 'a', url: '', title: '', icon: '', loading: false, blocked: 0 };
    const state = tabs => ({ type: 'state', tabs, active: 'a', dns: 'secure', ads: true, popups: false, bookmarked: false });
    await push(state([tab, { ...tab, id: 'b', url: 'https://github.com/', title: 'GitHub', audible: true }]));
    await page.waitForTimeout(600);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/start-${colorScheme}.png` });
    await push(state([{ ...tab, url: 'https://filme.example/film', title: '<img src=x onerror=alert(1)> Testfilm', blocked: 14, back: true }, { ...tab, id: 'b', url: 'https://github.com/', title: 'GitHub', audible: true }]));
    const read = name => readFileSync(join(clips, name), 'utf8');
    const report = r => push({ type: 'media', tab: 'a', report: { page: 'https://filme.example/film', source: 'network', mime: '', body: '', ...r } });
    await report({ url: 'https://cdn.example/clips/low.m3u8', body: read('low.m3u8') });
    await report({ url: 'https://cdn.example/clips/master.m3u8', body: read('master.m3u8') });
    await report({ url: 'https://cdn.example/clips/film.mpd', body: read('film.mpd') });
    await report({ url: 'https://cdn.example/nur-adresse.m3u8' });
    await wait(() => sent.some(m => m.cmd === 'manifest' && m.url.endsWith('nur-adresse.m3u8')), 'Manifest wird nachgeladen');
    assert.equal(await page.textContent('#count'), '3 Videos');
    await page.click('#videos');
    await page.waitForTimeout(600);
    assert.equal(await page.locator('.video').count(), 3);
    const facts = await page.locator('.video .facts').allTextContents();
    assert.ok(facts.some(f => f.includes('bis 720p') && f.includes('HLS')), facts.join('|'));
    assert.ok(facts.some(f => f.includes('360p') && f.includes('DASH') && f.includes('0:08')), facts.join('|'));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/videos-${colorScheme}.png` });
    await page.click('.video .button.primary');
    assert.ok(sent.find(m => m.cmd === 'play').video.url.startsWith('https://cdn.example/clips/'));

    await page.fill('#input', 'git');
    await push({ type: 'suggestions', query: 'git', items: [item('GitHub', 'https://github.com/'), item('Git', 'https://git-scm.com/')] });
    await wait(() => sent.filter(m => m.cmd === 'place').at(-1).cover > 50, 'Vorschläge verdecken die Seite');
    assert.ok(await page.evaluate(() => document.getElementById('over').getBoundingClientRect().right <= document.getElementById('panel').getBoundingClientRect().left + 1), 'Streifen lässt die Seitenleiste frei');
    await page.waitForTimeout(300);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/suche-${colorScheme}.png` });
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    await wait(() => sent.some(m => m.cmd === 'navigate' && m.input === 'https://github.com/'), 'Vorschlag geöffnet');
    await wait(() => sent.filter(m => m.cmd === 'place').at(-1).cover === 0, 'Seite wieder frei');
    // Menü mit drei Bereichen, danach Schutz.
    await page.click('#menu');
    for (const name of ['history', 'settings', 'bookmarks']) { await page.click(`#panel nav button[name=${name}]`); await page.waitForTimeout(400); if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png` }); }
    await page.click('#shield');
    await page.waitForTimeout(400);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/shield-${colorScheme}.png` });
    await page.click('#shield');
    await wait(async () => !(await page.isVisible('#panel')) && sent.filter(m => m.cmd === 'place').at(-1).w === 1280, 'Seitenleiste zu, Seite wieder breit');

    await push({ type: 'popup', tab: 'a', host: 'werbung.example', canOpen: true });
    await page.click('#over .button');
    await wait(() => sent.some(m => m.cmd === 'popup'), 'Popup geöffnet');
    // Tabs: öffnen, sortieren, schließen. Die Fläche hinter dem aktiven Tab muss am Ende genau passen.
    const three = ['a', 'b', 'c'].map(id => ({ ...tab, id, url: `https://${id}.example/`, title: 'Tab ' + id }));
    const fits = () => page.evaluate(() => { const g = glider.getBoundingClientRect(), t = document.querySelector('.tab[aria-selected=true]').getBoundingClientRect(); return Math.abs(g.left - t.left) < 1 && Math.abs(g.width - t.width) < 1; });
    await push(state(three));
    await wait(fits, 'Fläche sitzt nach dem Öffnen');
    await page.waitForTimeout(300);
    const box = await page.locator('.tab').first().boundingBox();
    await page.mouse.move(box.x + 60, box.y + 15); await page.mouse.down();
    await page.mouse.move(box.x + 60 + box.width * 1.7, box.y + 15, { steps: 8 });
    await page.waitForTimeout(250);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/ziehen-${colorScheme}.png`, clip: { x: 0, y: 0, width: 1280, height: 90 } });
    await page.mouse.up();
    await wait(() => sent.some(m => m.cmd === 'move' && m.tab === 'a' && m.index === 2), 'Tab verschoben');
    await wait(fits, 'Fläche sitzt nach dem Sortieren');
    assert.deepEqual(await page.locator('.tab .title').allTextContents(), ['Tab b', 'Tab c', 'Tab a']);
    await push(state([three[1], three[0]]));
    await wait(async () => await page.locator('.tab').count() === 2 && await fits(), 'Tab geschlossen');
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('Oberfläche: private Tabs, Anheften, Tab-Menü, Zoom und Updates', async () => {
  for (const colorScheme of ['dark', 'light']) {
    const { page, sent, push } = await bridged({ colorScheme }), problems = errors(page);
    await serveUi(page);
    await page.goto(ORIGIN + '/index.html');
    await wait(() => sent.some(m => m.cmd === 'hello'), 'Oberfläche bereit');
    const shot = async (name, options) => { await page.waitForTimeout(1100); if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png`, ...options }); };
    const last = cmd => sent.findLast(m => m.cmd === cmd);
    await push({ type: 'settings', adblock: true, engine: 'ready', theme: 'system', version: '1.1.0', checkUpdates: true });
    const tab = { icon: '', loading: false, blocked: 0, zoom: 100 };
    const a = { ...tab, id: 'a', url: 'https://a.example/', title: 'Nachrichten' }, b = { ...tab, id: 'b', url: 'https://b.example/', title: 'Filmabend', audible: true }, p = { ...tab, id: 'p', url: '', title: '', private: true };
    const show = (tabs, active) => push({ type: 'state', tabs, active, ads: true });
    await show([a, b], 'b');

    await page.click('#newprivate');
    assert.ok(last('private'));
    await show([a, b, p], 'p');
    assert.match(await page.textContent('#home'), /Verlauf, Cookies und Anmeldungen verschwinden/);
    assert.equal(await page.evaluate(() => document.body.classList.contains('private')), true);
    await shot('privat');
    await show([a, b], 'b');
    assert.equal(await page.evaluate(() => document.body.classList.contains('private')), false);
    assert.doesNotMatch(await page.textContent('#home'), /Privater Tab/);

    await page.locator('.tab').nth(1).click({ button: 'right' });
    await wait(() => sent.filter(m => m.cmd === 'place').at(-1).cover > 30, 'Menü verdeckt die Seite');
    assert.deepEqual(await page.locator('.tabmenu .button').allTextContents(), ['Anheften', 'Duplizieren', 'Stummschalten', 'Andere schließen']);
    await shot('tabmenue');
    await page.click('.tabmenu .button');
    assert.equal(last('pin').tab, 'b');
    await wait(() => sent.filter(m => m.cmd === 'place').at(-1).cover === 0, 'Menü zu');
    await show([{ ...b, pinned: true, zoom: 125 }, a], 'b');
    await wait(() => page.evaluate(() => { const g = glider.getBoundingClientRect(), t = document.querySelector('.tab.pinned').getBoundingClientRect(); return t.width === 40 && Math.abs(g.width - 40) < 1 && Math.abs(g.left - t.left) < 1; }), 'Angehefteter Tab ist schmal');
    assert.equal(await page.textContent('#zoom'), '125 %');
    await page.click('#zoom');
    assert.equal(last('zoom').by, 0);
    await page.locator('.tab').first().click({ button: 'right' });
    await page.keyboard.press('Escape');
    await wait(async () => !(await page.isVisible('#over')), 'Menü per Escape zu');

    await push({ type: 'update', state: 'available', version: '1.2.0', part: 0 });
    assert.match(await page.textContent('#over'), /Version 1\.2\.0 ist da/);
    await shot('update');
    await page.click('#over .button');
    assert.equal(last('update').action, 'install');
    await push({ type: 'update', state: 'loading', version: '1.2.0', part: 0.4 });
    assert.match(await page.textContent('.update'), /wird geladen, 40 %/);
    await page.locator('.update').scrollIntoViewIfNeeded();
    await shot('update-laden');
    await push({ type: 'update', state: 'none', version: '', part: 0 });
    await page.click('.update .button');
    assert.equal(last('update').action, undefined);
    await page.getByRole('button', { name: 'Übernehmen' }).click();
    assert.ok(last('import'));
    assert.deepEqual(problems, []);
    await page.close();
  }
});

for (const [type, url] of [['hls', 'https://cdn.example/clips/master.m3u8'], ['hls', 'https://alt.example/moved.m3u8'], ['dash', 'https://cdn.example/clips/film.mpd'], ['file', 'https://cdn.example/clips/film.mp4']])
  test('Player spielt und springt: ' + type + ' ' + url, async () => {
    const { page, sent, push } = await bridged();
    await serveUi(page);
    const problems = errors(page);
    await page.goto(ORIGIN + '/player.html');
    await wait(() => sent.includes('ready'), 'Player bereit');
    await push({ type, url, title: 'Test' });
    await wait(() => page.evaluate('video.currentTime > 0.3 && video.videoWidth === 640'), 'Wiedergabe');
    await page.evaluate('video.currentTime = 6');
    await wait(() => page.evaluate('video.currentTime > 6.2 || video.ended'), 'Springen');
    assert.equal(await page.isVisible('#error'), false);
    assert.equal(await page.isVisible('#tools'), true);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-${type}.png` });
    assert.deepEqual(problems, []);
    await page.close();
  });

test('Player: Bedienung per Maus und Tastatur, blendet sich beim Zusehen aus', async () => {
  const { page, sent, push } = await bridged(), problems = errors(page);
  await serveUi(page);
  await page.goto(ORIGIN + '/player.html');
  await wait(() => sent.includes('ready'), 'Player bereit');
  await push({ type: 'hls', url: 'https://cdn.example/clips/master.m3u8', title: 'Naturdokumentation' });
  await wait(() => page.evaluate('video.currentTime > 0.2'), 'Wiedergabe');
  // Zeitleiste ziehen, erst beim Loslassen wird gesprungen.
  const bar = await page.locator('#seek').boundingBox();
  await page.mouse.move(bar.x + bar.width * .2, bar.y + 12); await page.mouse.down(); await page.mouse.move(bar.x + bar.width * .5, bar.y + 12, { steps: 6 });
  await page.waitForTimeout(400);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-ziehen.png` });
  assert.ok(await page.evaluate('video.currentTime < 3'), 'noch nicht gesprungen');
  await page.mouse.up();
  await wait(() => page.evaluate('video.currentTime >= 3.8 && video.currentTime < 5.5'), 'in die Mitte gesprungen');
  await page.keyboard.press('Space');
  await wait(() => page.evaluate('video.paused'), 'Pause');
  await page.click('#quality');
  await page.waitForTimeout(450);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/player-menue.png` });
  assert.deepEqual(await page.locator('.menu:not([inert]) button').allTextContents(), ['Automatisch', '720p', '360p']);
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await wait(async () => await page.textContent('#quality') === '720p' && await page.locator('.menu').count() === 0, 'Qualität gewählt');
  await page.click('#speed'); await page.locator('.menu:not([inert]) button', { hasText: '1,5×' }).click();
  assert.equal(await page.evaluate('video.playbackRate'), 1.5);
  await page.mouse.click(640, 300);
  await wait(() => page.evaluate('!video.paused || video.ended'), 'läuft weiter');
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
  assert.match(await page.textContent('#bezel'), /20 s/);
  await page.keyboard.press('m');
  assert.equal(await page.evaluate('video.muted'), true);
  await page.evaluate('video.loop = true; document.activeElement.blur()'); await page.mouse.move(640, 250);
  await wait(() => page.evaluate("document.body.classList.contains('idle')"), 'Bedienung ausgeblendet');
  assert.deepEqual(problems, []);
  await page.close();
});

test('Bewegung läuft auf der Grafikkarte und bricht auch bei beschäftigter Oberfläche nicht ab', async () => {
  const { page, sent, push } = await bridged(), problems = errors(page);
  await serveUi(page);
  await page.goto(ORIGIN + '/index.html');
  await wait(() => sent.some(m => m.cmd === 'hello'), 'Oberfläche bereit');
  const tab = id => ({ id, url: `https://${id}.example/`, title: 'Tab ' + id, icon: '', loading: false, blocked: 3 }), show = (ids, active, extra) => push({ type: 'state', active, ads: true, tabs: ids.map(id => ({ ...tab(id), ...extra })) });
  await push({ type: 'settings', adblock: true, engine: 'ready' });
  await show(['a', 'b', 'c'], 'a');
  await page.waitForTimeout(700);

  const cdp = await page.context().newCDPSession(page), failed = new Map();
  let ran = 0;
  cdp.on('Tracing.dataCollected', ({ value }) => { for (const e of value) if (e.name === 'Animation') { if (e.ph === 'b') ran++; if (e.args?.data?.compositeFailed) for (const name of e.args.data.unsupportedProperties?.length ? e.args.data.unsupportedProperties : ['Grund ' + e.args.data.compositeFailed]) failed.set(name, (failed.get(name) || 0) + 1); } });
  const finished = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.start', { categories: 'blink.animations,devtools.timeline', transferMode: 'ReportEvents' });
  await show(['a', 'b', 'c', 'd'], 'd'); await page.waitForTimeout(250);
  await show(['a', 'c', 'd'], 'c'); await page.waitForTimeout(250);
  await page.hover('#reload'); await page.hover('#menu'); await page.click('#menu'); await page.waitForTimeout(300);
  await page.click('#panel nav button[name=settings]'); await page.waitForTimeout(300);
  await push({ type: 'notice', text: 'Hinweis' }); await page.waitForTimeout(300);
  await page.click('#menu'); await page.waitForTimeout(250);
  await cdp.send('Tracing.end'); await finished;
  if (process.env.DEBUG) console.log('Bewegungen', ran, 'nicht auf der Grafikkarte:', [...failed]);
  assert.ok(ran > 30, 'Bewegungen aufgezeichnet: ' + ran);
  for (const name of ['transform', 'translate', 'scale', 'rotate', 'opacity', 'width', 'left', 'height']) assert.equal(failed.get(name) || 0, 0, name);
  assert.deepEqual(problems, []);
  await page.close();
});
