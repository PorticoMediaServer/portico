import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const rules = (path: string) => {
  const css = readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) => selectors!.trim().split(/,(?![^(]*\))/).map(selector => ({selector: selector.trim(), body: body!})));
};
/** Classes, attributes and pseudo-classes; the stylesheets here use no ids. */
const weight = (selector: string) => (selector.replace(/:(?:not|is|has)\b/g, '').match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g) ?? []).length;
const named = (path: string, name: string) => rules(path).filter(rule => new RegExp(`\\.${name}(?![\\w-])`).test(rule.selector));

// Each screen's styles load with its route, so whether they come before or after a shared part's depends on the pages a
// person opened first. A screen rule with only the shared rule's weight wins on some visits and loses on others.
test('a screen’s own placement outweighs the shared part it places, whichever stylesheet loads last', () => {
  for (const [path, name, property] of [
    ['screens/browse/browse.module.css', 'rail', ''],
    ['screens/home/home.module.css', 'home', 'min-height'],
    ['screens/live/live.module.css', 'onNow', 'margin-top'],
  ] as const) {
    const placing = named(path, name).filter(rule => rule.body.includes(property) && rule.body.trim() && new RegExp(`^(?:\\.${name})+(?:[:[(]|$)`).test(rule.selector) && (property || /position|right|display/.test(rule.body)));
    assert.ok(placing.length, `${path} places .${name}`);
    for (const rule of placing) assert.ok(weight(rule.selector) >= 2, `${rule.selector} in ${path} ties with the shared rule`);
  }
});

test('narrow rows keep whole words: a control moves to its own line before a label or a button is broken up', () => {
  const library = 'screens/settings/libraries/libraries.module.css', settings = 'kit/settings/settings.module.css';
  assert.match(named(library, 'formFolder').find(rule => rule.selector === '.formFolder')!.body, /flex-wrap: wrap/);
  assert.match(named(library, 'formFolder').find(rule => rule.selector === '.formFolder > button')!.body, /flex: none;[\s\S]*white-space: nowrap/);
  assert.match(named(settings, 'orderedRows').find(rule => rule.selector === '.orderedRows li')!.body, /flex-wrap: wrap/);
  const label = named(settings, 'orderedLabel').find(rule => rule.selector === '.orderedLabel')!.body;
  assert.match(label, /min-width: min-content/);
  assert.doesNotMatch(label, /anywhere|break-all/, 'either would let the longest word shrink to one letter');
});

test('the Settings list starts below the top bar without relying on having room to stick', () => {
  const list = named('kit/frames/frames.module.css', 'settingsMaster').find(rule => /position: sticky/.test(rule.body))!.body;
  assert.match(list, /margin-top: var\(--shell-top, 76px\)/);
  assert.match(list, /top: var\(--shell-top, 76px\)/);
});

test('Terms and Privacy stay on the hosted pages at phone width', () => {
  for (const [path, name] of [['kit/accounts/services-auth.module.css', 'stage > footer'], ['kit/accounts/services-workspace.module.css', 'startLegal']] as const) {
    const legal = rules(path).filter(rule => rule.selector.includes(name));
    assert.ok(legal.some(rule => /position: static/.test(rule.body)), `${path} puts the links in the page's flow`);
    assert.ok(legal.every(rule => !/display: none/.test(rule.body)), `${path} hides them`);
  }
});
