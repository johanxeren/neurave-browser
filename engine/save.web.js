// Gemeinsames für das Speichern in einer Webansicht: Daten holen und den MP3-Encoder anmelden.
import { canEncodeAudio } from 'mediabunny';
import { registerMp3Encoder } from '@mediabunny/mp3-encoder';

/** Holt Daten über /load. Das Programm dahinter schickt die Kopfzeilen und Cookies der Seite mit. address(angaben) liefert die Adresse. */
export const loader = address => async (target, range, signal, keep) => {
  const response = await fetch(address((keep ? 'keep=1&' : '') + 'u=' + encodeURIComponent(target)), { headers: range ? { Range: `bytes=${range[0]}-${range[1] - 1}` } : {}, signal });
  let bytes = new Uint8Array(await response.arrayBuffer());
  const total = Number(response.headers.get('Content-Range')?.split('/')[1]) || bytes.length;
  // Server ohne Teilabrufe schicken immer die ganze Datei.
  if (range && response.status === 200) bytes = bytes.subarray(range[0], range[1]);
  return { status: response.status, bytes, total, url: response.headers.get('X-Final-Url') || target };
};
/** Kein Browser kann MP3 von Haus aus erzeugen. */
export const prepare = async format => { if (format === 'mp3' && !await canEncodeAudio('mp3')) registerMp3Encoder(); };
export const reason = error => typeof error.code === 'string' && error.code ? error.code : 'format';
