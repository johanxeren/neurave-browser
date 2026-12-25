// Baut die Filter-Engine für den PC-Browser, beim Bauen des Programms und bei jeder Aktualisierung im Worker.
import { FiltersEngine, parseFilter } from '@ghostery/adblocker';
import { ALL, RESOURCES, fetchList } from './lists.mjs';

/** Bringt Listen im uBlock-Format in die Form, die die Ghostery-Engine versteht. */
export function adapt(text) {
  return text.split(/\r?\n/).map(line => {
    // Regeln nach Antwortkopf oder IP-Adresse kennt die Engine nicht. Sie liest sie falsch und blockiert dann fast alles.
    if (/[$,](?:header|ipaddress)=/.test(line)) return '';
    const start = line.indexOf('#+js('), exception = line.indexOf('#@#+js(');
    if (start < 0 && exception < 0 || line.startsWith('!')) return line;
    // Argumente von Skripten erwartet die Engine URL-kodiert.
    const cut = exception >= 0 ? exception + 3 : start + 1;
    const script = parseFilter(line)?.parseScript?.();
    return script?.args.length ? `${line.slice(0, cut)}+js(${[script.name, ...script.args.map(encodeURIComponent)].join(', ')})` : line;
  }).join('\n');
}
export async function buildEngine(options) {
  const [resources, ...lists] = await Promise.all([RESOURCES, ...ALL].map(url => fetchList(url, options?.())));
  const engine = FiltersEngine.parse(lists.map(adapt).join('\n'));
  engine.updateResources(resources, String(resources.length));
  return engine;
}
/** Bedingte Abschnitte der Listen (!#if) für Chromium auswerten. Wird nicht mit der Engine gespeichert. */
export const ENVIRONMENT = new Map([['env_chromium', true], ['ext_ublock', true]]);
