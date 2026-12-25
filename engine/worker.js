// Werbe- und Trackingschutz (Ghostery-Engine, MPL-2.0) als Web Worker in der Browser-Oberfläche. Kein Node.js nötig.
import { FiltersEngine, Request, parseFilters } from '@ghostery/adblocker';
import { parse } from 'tldts-experimental';

const WEEK = 7 * 86400000;
// Werbe-SDK ersetzen statt blockieren, damit Player nicht hängen bleiben.
const EXTRA = '||imasdk.googleapis.com/js/sdkloader/ima3.js$script,redirect=google-ima.js\n';
let engine = null;

const database = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('adblock', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('data');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function stored(mode, run) {
  const db = await database();
  try { return await new Promise((resolve, reject) => { const r = run(db.transaction('data', mode).objectStore('data')); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }); }
  finally { db.close(); }
}
function activate(next) {
  next.update({ newNetworkFilters: parseFilters(EXTRA).networkFilters });
  engine = next;
}
export function isChallenge(value) {
  try { const u = new URL(value); return u.hostname === 'challenges.cloudflare.com' || u.hostname.endsWith('.challenges.cloudflare.com') || u.pathname.startsWith('/cdn-cgi/challenge-platform'); } catch { return false; }
}
function match({ url, source, type }) {
  if (isChallenge(url) || isChallenge(source)) return {};
  const result = engine.match(Request.fromRawDetails({ url, sourceUrl: source, type }));
  if (result.redirect) return { contentType: result.redirect.contentType, body: result.redirect.body };
  return result.match ? { block: true } : {};
}
function cosmetics({ url, dom }) {
  if (isChallenge(url)) return {};
  const { hostname, domain } = parse(url);
  const result = engine.getCosmeticsFilters({ url, hostname: hostname || '', domain: domain || '', classes: dom?.classes || [], ids: dom?.ids || [], hrefs: dom?.hrefs || [],
    getBaseRules: !dom, getInjectionRules: !dom, getExtendedRules: false, getRulesFromHostname: !dom, getRulesFromDOM: !!dom });
  return { styles: result.styles || '', scripts: (result.scripts || []).slice(0, 64) };
}
const status = (state, updated = 0) => postMessage({ status: state, updated });

async function start(bundled) {
  let saved = null;
  try { saved = await stored('readonly', s => s.get('engine')); if (saved) activate(FiltersEngine.deserialize(saved.bytes)); } catch { saved = null; }
  if (!engine && bundled) try { activate(FiltersEngine.deserialize(new Uint8Array(bundled))); } catch {}
  if (engine) status('ready', saved?.time);
  if (!saved || Date.now() - saved.time > WEEK) await update();
}
async function update() {
  try {
    const fresh = await FiltersEngine.fromPrebuiltAdsAndTracking((url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(30000) }));
    const time = Date.now();
    const bytes = fresh.serialize();
    activate(fresh);
    status('ready', time);
    await stored('readwrite', s => s.put({ bytes, time }, 'engine'));
  } catch { if (!engine) status('failed'); }
}
onmessage = ({ data }) => {
  if (data.start) return void start(data.bundled);
  if (data.update) return void update();
  let answer = {};
  try { if (engine) answer = data.op === 'cosmetics' ? cosmetics(data) : match(data); } catch {}
  postMessage({ id: data.id, answer });
};
