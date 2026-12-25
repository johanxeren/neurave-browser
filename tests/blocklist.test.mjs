import test from 'node:test';
import assert from 'node:assert/strict';
import { network, convert } from '../engine/blocklist.mjs';
/** Wendet die Regeln wie WebKit an: spätere Ausnahmen heben frühere Treffer auf. */
function blocked(rules, url, { type = 'script', page = 'news.example', third = true, frame = 'child-frame' } = {}) {
  let hit = false;
  for (const { trigger: t, action } of rules) {
    if (!new RegExp(t['url-filter'], 'i').test(url)) continue;
    if (t['resource-type'] && !t['resource-type'].includes(type)) continue;
    if (t['load-context'] && !t['load-context'].includes(frame)) continue;
    if (t['load-type'] && (t['load-type'][0] === 'third-party') !== third) continue;
    const on = list => list.some(d => page === d.slice(1) || page.endsWith('.' + d.slice(1)));
    if (t['if-domain'] && !on(t['if-domain']) || t['unless-domain'] && on(t['unless-domain'])) continue;
    if (action.type === 'block') hit = true; else if (action.type === 'ignore-previous-rules') hit = false;
  }
  return hit;
}
test('Domainregeln treffen Unterdomains, aber keine ähnlichen Namen', () => {
  const { rules } = convert('||ads.example^');
  assert.equal(blocked(rules, 'https://x.ads.example/a.js'), true);
  assert.equal(blocked(rules, 'https://ads.example:8080/a.js'), true);
  assert.equal(blocked(rules, 'https://badads.example/a.js'), false);
  assert.equal(blocked(rules, 'https://ads.example.org/a.js'), false);
});
test('Selbst geöffnete Seiten bleiben erreichbar, Rahmen nicht', () => {
  const { rules } = convert('||ads.example^');
  assert.equal(blocked(rules, 'https://ads.example/', { type: 'document', frame: 'top-frame' }), false);
  assert.equal(blocked(rules, 'https://ads.example/', { type: 'document' }), true);
});
test('Optionen: Typ, Drittanbieter, Seiten, Ausnahmen', () => {
  const { rules } = convert('/banner/*$image,third-party\n||cdn.example^$domain=a.example|b.example\n@@||cdn.example/gut.js');
  assert.equal(blocked(rules, 'https://x.example/banner/1.png', { type: 'image' }), true);
  assert.equal(blocked(rules, 'https://x.example/banner/1.png', { type: 'image', third: false }), false);
  assert.equal(blocked(rules, 'https://x.example/banner/1.js'), false);
  assert.equal(blocked(rules, 'https://cdn.example/x.js', { page: 'www.a.example' }), true);
  assert.equal(blocked(rules, 'https://cdn.example/x.js'), false);
  assert.equal(blocked(rules, 'https://cdn.example/gut.js', { page: 'a.example' }), false);
});
test('Nicht unterstützte Regeln werden ausgelassen statt falsch übersetzt', () => {
  for (const line of ['||a.example^$popup', '||a.example^$removeparam=x', '/ad[0-9]+/', '||a.example^$csp=x', '||ä.example^']) assert.equal(network(line), null, line);
});
test('Ausblendregeln mit Ausnahmen; Werbedomains nur aus uneingeschränkten Regeln', () => {
  const { rules, hosts } = convert('##.werbung\n##.anzeige\ngut.example#@#.anzeige\na.example##.box:has-text(x)\n||ads.example^$third-party\n||cdn.example^$script');
  assert.deepEqual(rules.filter(r => r.action.selector).map(r => [r.action.selector, r.trigger['unless-domain']]), [['.werbung', undefined], ['.anzeige', ['*gut.example']]]);
  assert.deepEqual([...hosts], ['ads.example']);
});
