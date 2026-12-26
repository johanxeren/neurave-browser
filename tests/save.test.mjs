// Prüft das Speichern von HLS- und DASH-Videos. Jede fertige Datei wird mit ffmpeg vollständig dekodiert. Benötigt ffmpeg.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { save, SaveError } from '../engine/save.js';

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'save-'));
  const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { cwd: dir });
  const hls = ['-c', 'copy', '-hls_time', '2', '-hls_playlist_type', 'vod'];
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=12', '-f', 'lavfi', '-i', 'sine=d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '50', '-c:a', 'aac', 'src.mp4');
  ff('-i', 'src.mp4', ...hls, 'ts.m3u8');
  ff('-i', 'src.mp4', ...hls, '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', 'fmp4.m3u8');
  ff('-i', 'src.mp4', ...hls, '-hls_flags', 'single_file', 'bereiche.m3u8');
  ff('-i', 'src.mp4', '-map', '0:v', ...hls, 'bild.m3u8');
  ff('-i', 'src.mp4', '-map', '0:a', ...hls, 'ton.m3u8');
  ff('-i', 'src.mp4', '-c', 'copy', '-seg_duration', '2', '-f', 'dash', 'zeitleiste.mpd');
  ff('-i', 'src.mp4', '-c', 'copy', '-seg_duration', '2', '-use_timeline', '0', '-init_seg_name', 'n$RepresentationID$.m4s', '-media_seg_name', 'n$RepresentationID$-$Number%05d$.m4s', '-f', 'dash', 'nummern.mpd');
  ff('-i', 'src.mp4', '-c', 'copy', '-seg_duration', '2', '-single_file', '1', '-f', 'dash', 'einzeldatei.mpd');
  const list = (name, text) => writeFileSync(join(dir, name), '#EXTM3U\n' + text), ts = readFileSync(join(dir, 'ts.m3u8'), 'utf8');
  const codecs = 'CODECS="avc1.64001e,mp4a.40.2",AUDIO="g"';
  list('master.m3u8', `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",NAME="de",DEFAULT=YES,URI="ton.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,${codecs}\nbild.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=1920x1080,${codecs}\nfehlt.m3u8\n`);
  list('ganz.m3u8', '#EXT-X-TARGETDURATION:12\n#EXTINF:12,\nsrc.mp4\n#EXT-X-ENDLIST\n');
  ff('-f', 'lavfi', '-i', 'sine=f=880:d=12', '-c:a', 'aac', ...hls.slice(2), 'englisch.m3u8');
  ff('-i', 'src.mp4', '-f', 'lavfi', '-i', 'sine=f=880:d=12', '-map', '0:v', '-map', '0:a', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-metadata:s:a:0', 'language=de', '-metadata:s:a:1', 'language=en', '-seg_duration', '2', '-adaptation_sets', 'id=0,streams=v id=1,streams=1 id=2,streams=2', '-f', 'dash', 'sprachen.mpd');
  ff('-i', 'src.mp4', '-map', '0:v', '-c', 'copy', 'stumm.mp4');
  list('sprachen.m3u8', `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES,URI="ton.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",NAME="English",LANGUAGE="en",URI="englisch.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,${codecs}\nbild.m3u8\n`);
  // Segmente, denen ein Bild vorangestellt ist
  for (const name of new Set(ts.match(/ts\d+\.ts/g))) writeFileSync(join(dir, name.replace('.ts', '.png')), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(300, 1), readFileSync(join(dir, name))]));
  writeFileSync(join(dir, 'getarnt.m3u8'), ts.replaceAll('.ts', '.png'));
  writeFileSync(join(dir, 'geheim.m3u8'), ts.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF'));
  writeFileSync(join(dir, 'live.m3u8'), ts.replace('#EXT-X-ENDLIST', '').replace('#EXT-X-PLAYLIST-TYPE:VOD\n', ''));
});

const load = async (url, range) => {
  const file = join(dir, new URL(url).pathname);
  if (!existsSync(file)) return { status: 404 };
  const bytes = new Uint8Array(readFileSync(file));
  return { status: range ? 206 : 200, bytes: range ? bytes.slice(...range) : bytes, total: bytes.length, url };
};
async function run(name, options = {}, type = name.endsWith('.mpd') ? 'dash' : 'hls') {
  let size = 0, parts = [], last = 0;
  const result = await save({
    url: 'https://cdn.example/' + name, type, load,
    write: (data, position) => { parts.push([position, data.slice()]); size = Math.max(size, position + data.length); }, progress: (done, total) => { last = done / total; }, ...options
  });
  const file = Buffer.alloc(size);
  for (const [position, data] of parts) file.set(data, position);
  const path = join(dir, 'fertig-' + name + '.' + (options.format || 'mp4'));
  writeFileSync(path, file);
  assert.equal(last, 1, 'Fortschritt erreicht 100 %');
  return { ...result, path };
}
const codecs = path => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path]).toString().trim().split('\n');
/** Tonhöhe über Nulldurchgänge: 440 Hz ist die deutsche, 880 Hz die englische Spur. */
function pitch(path) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-ss', '5', '-t', '1', '-i', path, '-map', '0:a', '-ac', '1', '-ar', '48000', '-f', 's16le', '-']);
  let turns = 0;
  for (let i = 2; i + 1 < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) < 0 !== pcm.readInt16LE(i) < 0) turns++;
  return Math.round(turns / 20) * 10;
}
function checkFile(path) {
  const streams = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path])).streams;
  assert.deepEqual(streams.map(s => s.codec_name), ['h264', 'aac']);
  assert.equal(streams[0].nb_frames, '300', 'jedes Bild ist da');
  for (const s of streams) assert.ok(Math.abs(s.duration - 12) < 0.15, `Dauer ${s.duration}`);
  assert.ok(Math.abs(streams[0].start_time - streams[1].start_time) < 0.1, 'Bild und Ton beginnen zusammen');
  assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-']).stderr.toString(), '', 'fehlerfrei dekodiert');
}

for (const name of ['ts.m3u8', 'fmp4.m3u8', 'bereiche.m3u8', 'ganz.m3u8', 'getarnt.m3u8', 'zeitleiste.mpd', 'nummern.mpd', 'einzeldatei.mpd'])
  test('Speichern: ' + name, async () => checkFile((await run(name)).path));
test('Speichern: gewählte Qualität mit getrennter Tonspur', async () => {
  const result = await run('master.m3u8', { height: 480 });
  assert.equal(result.height, 360);
  checkFile(result.path);
});
test('Speichern: kurze Aussetzer werden wiederholt', async () => {
  const failed = new Set();
  checkFile((await run('ts.m3u8', { load: async (url, range) => { if (url.endsWith('ts3.ts') && !failed.has(url)) { failed.add(url); throw new TypeError('Verbindung weg'); } return load(url, range); } })).path);
  assert.equal(failed.size, 1);
});
test('Speichern: klare Gründe bei Ablehnung', async () => {
  await assert.rejects(run('geheim.m3u8'), { code: 'encrypted' });
  await assert.rejects(run('live.m3u8'), { code: 'live' });
  await assert.rejects(run('fehlt.m3u8'), { code: 'expired' });
  await assert.rejects(run('master.m3u8'), { code: 'expired' });
});

for (const name of ['ts.m3u8', 'zeitleiste.mpd']) test('Speichern als MKV: ' + name, async () => {
  const { path } = await run(name, { format: 'mkv' });
  assert.deepEqual(codecs(path), ['h264', 'aac']);
  assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-']).stderr.toString(), '');
  assert.match(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'csv=p=0', path]).toString(), /matroska/);
});
test('Nur Ton: aus gemeinsamen Segmenten und aus getrennter Spur, ohne das Bild zu laden', async () => {
  assert.deepEqual(codecs((await run('ts.m3u8', { format: 'm4a' })).path), ['aac']);
  const loaded = [], { path } = await run('master.m3u8', { format: 'm4a', title: 'Mein Titel', load: (url, range) => { loaded.push(url); return load(url, range); } });
  assert.deepEqual(codecs(path), ['aac']);
  assert.ok(!loaded.some(url => /bild\d/.test(url)), 'keine Bildsegmente');
  assert.match(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=title', '-of', 'csv=p=0', path]).toString(), /Mein Titel/);
  assert.deepEqual(codecs((await run('zeitleiste.mpd', { format: 'm4a' })).path), ['aac']);
});
test('Gewählte Tonspur, sonst die Standardspur', async () => {
  assert.equal(pitch((await run('sprachen.m3u8')).path), 440);
  assert.equal(pitch((await run('sprachen.m3u8', { audio: 'English' })).path), 880);
  assert.equal(pitch((await run('sprachen.m3u8', { audio: 'English', format: 'm4a' })).path), 880);
  assert.equal(pitch((await run('sprachen.mpd', { audio: 'en' })).path), 880);
  assert.equal(pitch((await run('sprachen.mpd', { audio: 'de' })).path), 440);
});
test('Geladene Datei umwandeln, ohne Ton klar ablehnen', async () => {
  checkFile((await run('src.mp4', {}, 'file')).path);
  assert.deepEqual(codecs((await run('src.mp4', { format: 'mkv' }, 'file')).path), ['h264', 'aac']);
  assert.deepEqual(codecs((await run('src.mp4', { format: 'm4a' }, 'file')).path), ['aac']);
  await assert.rejects(run('stumm.mp4', { format: 'm4a' }, 'file'), { code: 'noaudio' });
  await assert.rejects(run('bild.m3u8', { format: 'mp3' }), { code: 'noaudio' });
});
for (const name of ['ts.m3u8', 'bereiche.m3u8', 'zeitleiste.mpd', 'einzeldatei.mpd']) test('Fortsetzen: Aufgehobene Stücke werden nicht noch einmal geladen: ' + name, async () => {
  // Der erste Lauf reißt auf halbem Weg ab, der zweite bekommt dessen Stücke wie von der Platte.
  const kept = new Map(), key = (url, range) => url + '|' + range;
  const first = async (url, range, signal, keep) => { const answer = await load(url, range); if (keep) kept.set(key(url, range), answer); return answer; };
  const stop = new AbortController();
  await assert.rejects(run(name, { load: first, signal: stop.signal, write: () => {}, progress: (done, total) => { if (done / total > .5) stop.abort(); } }));
  assert.ok(kept.size > 0);
  const again = [];
  checkFile((await run(name, { load: async (url, range, signal, keep) => { if (keep) { if (kept.has(key(url, range))) return kept.get(key(url, range)); again.push(key(url, range)); } return load(url, range); } })).path);
  assert.ok(!again.some(entry => kept.has(entry)));
});
test('Netzausfall meldet „network“ und nicht das Format', { timeout: 60000 }, async () => {
  await assert.rejects(run('ts.m3u8', { load: async (url, range) => url.endsWith('ts3.ts') ? { status: 502 } : load(url, range) }), { code: 'network' });
});
test('Volle Platte meldet „disk“', async () => {
  await assert.rejects(run('ts.m3u8', { write: async () => { throw new SaveError('disk'); } }), { code: 'disk' });
});
