// Prüft die mitgelieferten Filter (vorher npm run build).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FiltersEngine, Request } from '@ghostery/adblocker';
import { ENVIRONMENT, adapt } from '../engine/filters.mjs';
const engine = FiltersEngine.deserialize(new Uint8Array(readFileSync('windows/ui/vendor/adblock.bin')));
engine.updateEnv(ENVIRONMENT);
const blocked = (url, sourceUrl, type = 'script') => engine.match(Request.fromRawDetails({ url, sourceUrl, type })).match;
const rules = (hostname, domain) => engine.getCosmeticsFilters({ url: `https://${hostname}/`, hostname, domain, classes: [], ids: [], hrefs: [] });

test('Deutsche Filter sind enthalten', () => {
  assert.ok(rules('www.t-online.de', 't-online.de').styles.split(',').length > 20);
  assert.ok(rules('www.kleinanzeigen.de', 'kleinanzeigen.de').styles.split(',').length > 10);
});
test('Skripte gegen Videowerbung sind enthalten', () => {
  const scripts = rules('www.youtube.com', 'youtube.com').scripts;
  assert.ok(scripts.length > 20 && scripts.some(s => s.includes('adPlacements')));
});
test('Werbung blockiert, normale Inhalte nicht', () => {
  for (const url of ['https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', 'https://cdn.taboola.com/libtrc/x/loader.js']) assert.ok(blocked(url, 'https://news.example/'), url);
  for (const [url, page, type] of [['https://www.google.com/xjs/_/js/k=x', 'https://www.google.com/', 'script'], ['https://www.youtube.com/youtubei/v1/player', 'https://www.youtube.com/', 'xmlhttprequest'],
    ['https://rr1---sn-4g5e6nzl.googlevideo.com/videoplayback?x=1', 'https://www.youtube.com/', 'xmlhttprequest'], ['https://cdn.jsdelivr.net/npm/hls.js', 'https://film.example/', 'script'], ['https://www.youtube.com/embed/x', 'https://news.example/', 'sub_frame']]) assert.ok(!blocked(url, page, type), url);
});
test('uBlock-Format wird für die Engine umgewandelt', () => {
  assert.equal(adapt('a.example##+js(json-prune, x.ads y.ads)'), 'a.example##+js(json-prune, x.ads%20y.ads)');
  assert.equal(adapt("a.example#@#+js(rpfr, '\"ads\"', /a{2\\,4}/)"), 'a.example#@#+js(rpfr, %22ads%22, %2Fa%7B2%2C4%7D%2F)');
  assert.equal(adapt('/^https:\\/\\/[a-z]+\\.(?:com|de)$/$script,to=com|de,ipaddress=/^1$/'), '');
  assert.equal(adapt('a.example##.werbung\n||ads.example^$third-party'), 'a.example##.werbung\n||ads.example^$third-party');
});
test('Seiten ohne Werbung werden nicht getroffen', () => {
  for (const host of ['www.google.com', 'rr1---sn-4g5e6nzl.googlevideo.com', 'cdn.jsdelivr.net', 'www.tagesschau.de', 'abcdefghij.com', 'd1a2b3c4d5e6f7.cloudfront.net', 'voe.sx', 'challenges.cloudflare.com'])
    for (const [path, type] of [['/assets/index-D3adB33f.js', 'script'], ['/hls/abc/index.m3u8?t=1', 'xmlhttprequest'], ['/videoplayback?expire=1', 'xmlhttprequest'], ['/video/film.mp4', 'media'], ['/embed/abc', 'sub_frame']])
      assert.ok(!blocked(`https://${host}${path}`, 'https://film.example/', type), host + path);
});
