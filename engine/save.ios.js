// Speichert Videos in einer unsichtbaren Webansicht der iOS-App. Netz und Datei stellt VideoSaver.swift.
import { save, SaveError } from './save.js';
import { loader, prepare, reason } from './save.web.js';

const base64 = bytes => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(new Blob([bytes]));
});
globalThis.start = async order => {
  const native = webkit.messageHandlers.speichern;
  const write = async (bytes, position) => { if (await native.postMessage({ at: position, data: await base64(bytes) }) !== true) throw new SaveError('disk'); };
  let last = 0;
  const progress = (done, total) => { if (done === total || performance.now() - last > 200) { last = performance.now(); native.postMessage({ part: done / total }); } };
  try {
    await prepare(order.format);
    await save({ ...order, load: loader(extra => '/load?' + extra), write, progress });
    return '';
  } catch (error) { console.warn('Speichern', error); return reason(error); }
};
