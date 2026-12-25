// Übersetzt die Filterlisten in Apples Content-Blocker-Format für die iOS-App.
// WebKit wertet die Regeln selbst aus; die App sieht dabei keine einzelnen Anfragen.
import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const BASE = 'https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets/';
const LISTS = { werbung: ['easylist/easylist.txt', 'easylist/easylistgermany.txt'], tracking: ['easylist/easyprivacy.txt'] };
const TYPES = { script: 'script', image: 'image', stylesheet: 'style-sheet', css: 'style-sheet', font: 'font', media: 'media', xmlhttprequest: 'fetch', xhr: 'fetch', websocket: 'websocket', ping: 'ping', other: 'other', object: 'other' };
const ALL = [...new Set(Object.values(TYPES))];
const LIMIT = 150000;
const ascii = text => /^[\x20-\x7e]*$/.test(text);
const escape = text => text.replace(/[.+?$()[\]{}\\|]/g, '\\$&');

function domains(list, separator) {
  const on = [], off = [];
  for (const raw of list.split(separator)) {
    const name = raw.trim().toLowerCase(), target = name.startsWith('~') ? off : on, host = name.replace(/^~/, '');
    if (!host) continue;
    if (!ascii(host) || /[*/]/.test(host)) { if (target === on) on.unusable = true; continue; }
    target.push('*' + host);
  }
  return { on, off };
}
function pattern(text) {
  if (text.length > 1 && text.startsWith('/') && text.endsWith('/')) return null;
  let start = '', end = '';
  if (text.startsWith('||')) { start = '^[^:]+://+([^:/]+\\.)?'; text = text.slice(2); }
  else if (text.startsWith('|')) { start = '^'; text = text.slice(1); }
  if (text.endsWith('|')) { end = '$'; text = text.slice(0, -1); }
  text = text.replace(/^\*+/, '').replace(/\*+$/, '');
  if (!start && !end && text.replace(/[\^*]/g, '').length < 4) return null;
  if (start.length > 1 && /^[a-z0-9.-]+\^$/i.test(text)) return start + escape(text.slice(0, -1)) + '[/:]';
  text = text.replace(/\^$/, '');
  return start + text.split('*').map(part => part.split('^').map(escape).join('[^a-zA-Z0-9_.%-]')).join('.*') + end;
}
export function network(line) {
  const exception = line.startsWith('@@');
  if (exception) line = line.slice(2);
  let options = [];
  const cut = line.lastIndexOf('$');
  if (cut >= 0 && /^[\w~,=|.*/:-]+$/.test(line.slice(cut + 1))) { options = line.slice(cut + 1).split(','); line = line.slice(0, cut); }
  if (!ascii(line)) return null;
  const trigger = {}, include = new Set(), exclude = new Set();
  let frames = false, noFrames = false, site = false;
  for (const option of options) {
    const [name, value] = option.split('='), negative = name.startsWith('~'), key = name.replace('~', '');
    if (key === 'third-party' || key === '3p') trigger['load-type'] = [negative ? 'first-party' : 'third-party'];
    else if (key === 'first-party' || key === '1p') trigger['load-type'] = [negative ? 'third-party' : 'first-party'];
    else if (key === 'domain' || key === 'from') {
      const { on, off } = domains(value || '', '|');
      if (on.length) trigger['if-domain'] = on; else if (on.unusable) return null; else if (off.length) trigger['unless-domain'] = off;
    } else if (TYPES[key]) (negative ? exclude : include).add(TYPES[key]);
    else if (key === 'subdocument' || key === 'frame') { if (negative) noFrames = true; else frames = true; }
    else if (key === 'document' || key === 'doc') { if (!exception || negative) return null; site = true; }
    else if (key === 'important' || key === 'match-case' || key === 'all') continue;
    else return null; // popup, csp, redirect, removeparam … kennt WebKit nicht.
  }
  const filter = pattern(line);
  if (!filter) return null;
  if (site) {
    const host = /^\|\|([a-z0-9.-]+)\^?$/i.exec(line)?.[1];
    return host ? [{ trigger: { 'url-filter': '.*', 'if-domain': ['*' + host.toLowerCase()] }, action: { type: 'ignore-previous-rules' } }] : null;
  }
  const action = { type: exception ? 'ignore-previous-rules' : 'block' };
  // Ohne Einschränkung braucht es nur eine kurze Regel. Selbst geöffnete Seiten nimmt die Schlussregel in convert() aus.
  if (!include.size && !exclude.size && !frames && !noFrames) return [{ trigger: { 'url-filter': filter, ...trigger }, action }];
  const types = include.size ? [...include] : frames ? [] : ALL.filter(type => !exclude.has(type));
  const out = [];
  if (types.length) out.push({ trigger: { 'url-filter': filter, ...trigger, 'resource-type': types }, action });
  if (frames || (!include.size && !noFrames)) out.push({ trigger: { 'url-filter': filter, ...trigger, 'resource-type': ['document'], 'load-context': ['child-frame'] }, action });
  return out;
}
const PROCEDURAL = /:(?:has-text|contains|-abp|xpath|matches|min-text|upward|remove|style|watch|others|if|nth-ancestor)|\+js|^\^/;

export function convert(text) {
  const block = [], allow = [], generic = new Set(), except = new Map(), specific = new Map(), hosts = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('!') || line.startsWith('[')) continue;
    const css = /^([^#\s]*)(#@?#)(.+)$/.exec(line);
    if (css) {
      const [, where, kind, selector] = css;
      if (PROCEDURAL.test(selector) || !ascii(selector)) continue;
      const { on, off } = domains(where, ',');
      if (kind === '#@#') { for (const domain of on) except.set(selector, [...(except.get(selector) || []), domain]); }
      else if (on.length) { const key = on.sort().join(); specific.set(key, [...(specific.get(key) || []), selector]); }
      else if (!on.unusable) { generic.add(selector); if (off.length) except.set(selector, [...(except.get(selector) || []), ...off]); }
      continue;
    }
    if (/#[$?%@]/.test(line)) continue;
    const host = /^\|\|([a-z0-9-]+(?:\.[a-z0-9-]+)+)\^(?:\$(.*))?$/i.exec(line);
    if (host && (!host[2] || host[2].split(',').every(o => ['third-party', '3p', 'popup', 'all', 'document'].includes(o)))) hosts.add(host[1].toLowerCase());
    const rules = network(line);
    if (rules) (line.startsWith('@@') ? allow : block).push(...rules);
  }
  const hide = [];
  const plain = [...generic].filter(selector => !except.has(selector));
  for (let i = 0; i < plain.length; i += 100) hide.push({ trigger: { 'url-filter': '.*' }, action: { type: 'css-display-none', selector: plain.slice(i, i + 100).join(', ') } });
  for (const selector of generic) if (except.has(selector)) hide.push({ trigger: { 'url-filter': '.*', 'unless-domain': [...new Set(except.get(selector))] }, action: { type: 'css-display-none', selector } });
  for (const [key, selectors] of specific) hide.push({ trigger: { 'url-filter': '.*', 'if-domain': key.split(',') }, action: { type: 'css-display-none', selector: selectors.join(', ') } });
  // Eine Seite, die jemand selbst öffnet, wird nie gesperrt. Ausblendregeln stehen dahinter, damit sie davon unberührt bleiben.
  const pages = { trigger: { 'url-filter': '.*', 'resource-type': ['document'], 'load-context': ['top-frame'] }, action: { type: 'ignore-previous-rules' } };
  return { rules: [...block, ...allow, pages, ...hide], hosts };
}

export async function load(name) {
  const texts = await Promise.all(LISTS[name].map(async file => { const r = await fetch(BASE + file); if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`); return r.text(); }));
  return convert(texts.join('\n'));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const out = 'ios/Resources/blocklist';
  await mkdir(out, { recursive: true });
  const hosts = new Set();
  for (const name of Object.keys(LISTS)) {
    const result = await load(name);
    if (result.rules.length > LIMIT) throw new Error(`${name}: ${result.rules.length} Regeln, WebKit erlaubt ${LIMIT}`);
    if (name === 'werbung') for (const host of result.hosts) hosts.add(host);
    await writeFile(`${out}/${name}.json`, JSON.stringify(result.rules));
    console.log(name, result.rules.length, 'Regeln');
  }
  await writeFile(`${out}/hosts.txt`, [...hosts].sort().join('\n'));
  console.log('Werbedomains', hosts.size);
}
