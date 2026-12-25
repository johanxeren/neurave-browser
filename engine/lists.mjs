// Quellen der Filterlisten für PC und iPhone. Alle liegen auf raw.githubusercontent.com, das die Oberfläche laden darf.
// Die Listen aus dem Ghostery-Paket taugen nicht dafür: Dort ist EasyList Germany nur ein leerer Platzhalter,
// die uBlock-Listen ab 2025 fehlen, und der Bestand wird nur selten erneuert.
const RAW = 'https://raw.githubusercontent.com/';
const UBLOCK = RAW + 'uBlockOrigin/uAssetsCDN/main/', GHOSTERY = RAW + 'ghostery/adblocker/master/packages/adblocker/assets/';
export const EASYLIST = UBLOCK + 'thirdparties/easylist.txt';
export const GERMANY = RAW + 'easylist/easylistgermany/gh-pages/easylistgermany.txt';
export const EASYPRIVACY = UBLOCK + 'thirdparties/easyprivacy.txt';
export const RESOURCES = GHOSTERY + 'ublock-origin/resources.json';
export const ALL = [EASYLIST, GERMANY, EASYPRIVACY, GHOSTERY + 'peter-lowe/serverlist.txt',
  ...['filters.min', 'quick-fixes.min', 'unbreak.min', 'privacy.min', 'badware.min', 'resource-abuse'].map(name => `${UBLOCK}filters/${name}.txt`)];

/** Lädt eine Liste. Leere Platzhalter und Fehlerseiten gelten als Fehler, sonst fiele ihr Ausfall niemandem auf. */
export async function fetchList(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const text = await response.text();
  if (text.length < 1000) throw new Error(`${url}: Liste ist leer`);
  return text;
}
