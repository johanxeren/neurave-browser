// Ein Worker je gespeichertem Video. /load holt Daten mit den Kopfzeilen der Seite, /write schreibt in die Datei.
import { canEncodeAudio } from 'mediabunny';
import { registerMp3Encoder } from '@mediabunny/mp3-encoder';
import { save, SaveError } from './save.js';

onmessage = async ({ data: { id, url, type, height, format, audio, title, origin } }) => {
  const route = (path, extra) => `${origin}/${path}?id=${id}&${extra}`;
  const load = async (target, range, signal, keep) => {
    const response = await fetch(route('load', (keep ? 'keep=1&' : '') + 'u=' + encodeURIComponent(target)), { headers: range ? { Range: `bytes=${range[0]}-${range[1] - 1}` } : {}, signal });
    let bytes = new Uint8Array(await response.arrayBuffer());
    const total = Number(response.headers.get('Content-Range')?.split('/')[1]) || bytes.length;
    // Server ohne Teilabrufe schicken immer die ganze Datei.
    if (range && response.status === 200) bytes = bytes.subarray(range[0], range[1]);
    return { status: response.status, bytes, total, url: response.headers.get('X-Final-Url') || target };
  };
  const write = async (bytes, position) => {
    const response = await fetch(route('write', 'at=' + position), { method: 'POST', body: bytes });
    if (!response.ok) throw new SaveError('disk');
  };
  let last = 0;
  const progress = (done, total) => { if (done === total || performance.now() - last > 250) { last = performance.now(); postMessage({ part: done / total }); } };
  try {
    if (format === 'mp3' && !await canEncodeAudio('mp3')) registerMp3Encoder();
    postMessage({ ok: true, ...await save({ url, type, height, format, audio, title, load, write, progress }) });
  } catch (error) { console.warn('Speichern', error); postMessage({ ok: false, error: error.code && typeof error.code === 'string' ? error.code : 'format' }); }
};
