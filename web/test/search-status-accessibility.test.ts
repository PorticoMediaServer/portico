import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {transformTsx} from './transform-tsx.mjs';

registerHooks({load(url, context, next) {
  if (url.endsWith('.module.css')) return {format: 'module', source: 'export default new Proxy({}, {get: (_, key) => String(key)});', shortCircuit: true};
  if (url.endsWith('.tsx')) return {format: 'module', source: transformTsx(url), shortCircuit: true};
  return next(url, context);
}});
const {SearchResultStatus} = await import('../src/screens/search/SearchResultStatus.tsx');
test('completion keeps an initially empty live region', () => {
  const status = renderToStaticMarkup(createElement(SearchResultStatus, {count: 4, identity: 'query'}));
  assert.match(status, /role="status" aria-atomic="true"/);
  assert.doesNotMatch(status, /4 results/);
});
