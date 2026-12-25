import test from 'node:test';
import assert from 'node:assert/strict';
await import('../shared/media.js');
const { parse, Collector } = globalThis.NeuraveMedia;
const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch, Stereo",LANGUAGE="de",URI="audio/de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="a"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="a"

https://cdn.example/hi.m3u8?t=1`;
const VOD = '#EXTM3U\n#EXTINF:10,\n1.ts\n#EXTINF:5.5,\n2.ts\n#EXT-X-ENDLIST';

test('HLS-Hauptmanifest: Qualitäten, Ton, relative Adressen', () => {
  const m = parse(MASTER, 'https://a.example/v/master.m3u8');
  assert.equal(m.kind, 'master');
  assert.deepEqual(m.variants.map(v => v.height), [1080, 360]);
  assert.equal(m.variants[1].url, 'https://a.example/v/low.m3u8');
  assert.equal(m.audio[0].name, 'Deutsch, Stereo');
});
test('HLS: Dauer, Live und Verschlüsselung', () => {
  assert.equal(parse(VOD, 'https://a/').duration, 15.5);
  assert.equal(parse(VOD, 'https://a/').live, false);
  assert.equal(parse(VOD.replace('#EXT-X-ENDLIST', ''), 'https://a/').live, true);
  const aes = parse(VOD.replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"'), 'https://a/');
  assert.deepEqual([aes.encrypted, aes.drm], [true, false]);
  assert.equal(parse(VOD.replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"'), 'https://a/').drm, true);
});
test('DASH: Dauer, Qualitäten, Schutz', () => {
  const m = parse(`<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H2M3.5S"><Period>
    <AdaptationSet mimeType="video/mp4"><Representation id="1" width="1280" height="720" bandwidth="1"/><Representation id="2" height="1080" bandwidth="2"/></AdaptationSet>
    <AdaptationSet contentType="audio" lang="de"><Representation bandwidth="1"/></AdaptationSet></Period></MPD>`, 'https://a/');
  assert.equal(m.duration, 3723.5);
  assert.deepEqual(m.variants.map(v => v.height), [1080, 720]);
  assert.equal(m.audio[0].language, 'de');
  assert.equal(m.drm, false);
});
test('Unterlisten verschwinden, egal in welcher Reihenfolge sie gemeldet werden', () => {
  const c = new Collector();
  c.add({ url: 'https://cdn.example/hi.m3u8?t=1', body: VOD });
  c.add({ url: 'https://a.example/v/master.m3u8', body: MASTER });
  c.add({ url: 'https://a.example/v/low.m3u8' });
  c.add({ url: 'https://a.example/teaser.mp4', size: 90000 });
  assert.deepEqual(c.list().map(i => i.url), ['https://a.example/v/master.m3u8']);
});
test('Getarntes Manifest ohne Endung wird erkannt, unbekanntes nicht', () => {
  const c = new Collector();
  assert.equal(c.add({ url: 'https://a/x', mime: 'text/plain' }), false);
  assert.equal(c.add({ url: 'https://a/x', mime: 'text/plain', body: VOD }), true);
  assert.equal(c.list()[0].type, 'hls');
});
test('Neue Adressen zählen als Änderung, Wiederholungen nicht', () => {
  const c = new Collector();
  assert.equal(c.add({ url: 'https://a/x.m3u8' }), true);
  assert.equal(c.add({ url: 'https://a/x.m3u8' }), false);
  assert.equal(c.needsManifest('https://a/x.m3u8'), true);
});
test('Kurze Werbeclips stehen hinter dem Hauptvideo', () => {
  const c = new Collector();
  c.add({ url: 'https://ads/x.m3u8', body: VOD });
  c.add({ url: 'https://a/film.m3u8', body: '#EXTM3U\n' + '#EXTINF:10,\n1.ts\n'.repeat(200) + '#EXT-X-ENDLIST' });
  assert.equal(c.list()[0].url, 'https://a/film.m3u8');
});
