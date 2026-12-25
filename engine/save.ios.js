// Speichert Videos in einer unsichtbaren Webansicht der iOS-App. Netz und Datei stellt VideoSaver.swift.
import { save, SaveError } from './save.js';

const base64 = bytes => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(new Blob([bytes]));
});
globalThis.start = async (url, type, height) => {
  const load = async (target, range, signal) => {
    const response = await fetch('/load?u=' + encodeURIComponent(target), { headers: range ? { Range: `bytes=${range[0]}-${range[1] - 1}` } : {}, signal });
    let bytes = new Uint8Array(await response.arrayBuffer());
    const total = Number(response.headers.get('Content-Range')?.split('/')[1]) || bytes.length;
    if (range && response.status === 200) bytes = bytes.subarray(range[0], range[1]);
    return { status: response.status, bytes, total, url: response.headers.get('X-Final-Url') || target };
  };
  const native = webkit.messageHandlers.speichern;
  const write = async (bytes, position) => { if (await native.postMessage({ at: position, data: await base64(bytes) }) !== true) throw new SaveError('disk'); };
  let last = 0;
  const progress = (done, total) => { if (done === total || performance.now() - last > 200) { last = performance.now(); native.postMessage({ part: done / total }); } };
  try { await save({ url, type, height, load, write, progress }); return ''; }
  catch (error) { console.warn('Speichern', error); return typeof error.code === 'string' ? error.code : 'format'; }
};
