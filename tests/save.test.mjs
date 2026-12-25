// Prüft das Speichern von HLS- und DASH-Videos. Jede fertige Datei wird mit ffmpeg vollständig dekodiert. Benötigt ffmpeg.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { save } from '../engine/save.js';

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
async function run(name, options = {}) {
  let size = 0, parts = [], last = 0;
  const result = await save({
    url: 'https://cdn.example/' + name, type: name.endsWith('.mpd') ? 'dash' : 'hls', load,
    write: (data, position) => { parts.push([position, data.slice()]); size = Math.max(size, position + data.length); }, progress: (done, total) => { last = done / total; }, ...options
  });
  const file = Buffer.alloc(size);
  for (const [position, data] of parts) file.set(data, position);
  const path = join(dir, 'fertig-' + name + '.mp4');
  writeFileSync(path, file);
  assert.equal(last, 1, 'Fortschritt erreicht 100 %');
  return { ...result, path };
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
