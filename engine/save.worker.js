// Ein Worker je gespeichertem Video. /load holt Daten mit den Kopfzeilen der Seite, /write schreibt in die Datei.
import { save, SaveError } from './save.js';
import { loader, prepare, reason } from './save.web.js';

onmessage = async ({ data: { id, url, type, height, format, audio, title, origin } }) => {
  const route = (path, extra) => `${origin}/${path}?id=${id}&${extra}`;
  const write = async (bytes, position) => {
    const response = await fetch(route('write', 'at=' + position), { method: 'POST', body: bytes });
    if (!response.ok) throw new SaveError('disk');
  };
  let last = 0;
  const progress = (done, total) => { if (done === total || performance.now() - last > 250) { last = performance.now(); postMessage({ part: done / total }); } };
  try {
    await prepare(format);
    postMessage({ ok: true, ...await save({ url, type, height, format, audio, title, load: loader(extra => route('load', extra)), write, progress }) });
  } catch (error) { console.warn('Speichern', error); postMessage({ ok: false, error: reason(error) }); }
};
