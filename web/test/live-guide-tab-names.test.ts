import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {defaultI18n} from '@i18n';

const guide = readFileSync(new URL('../src/screens/live/GuideScreen.tsx', import.meta.url), 'utf8');
const rules = readFileSync(new URL('../src/screens/live/SeriesRules.tsx', import.meta.url), 'utf8');

test('Live TV\'s first tab is Guide and the wide view switch reads Grid, List (desktop-live, tablet-play)', () => {
  assert.equal(defaultI18n.t('channels.tabGuide'), 'Guide');
  assert.equal(defaultI18n.t('channels.viewGrid'), 'Grid');
  assert.match(guide, /items=\{\[\{value: 'guide', label: t\('channels\.tabGuide'\)\},/);
  assert.match(rules, /\{value: 'guide', label: t\('channels\.tabGuide'\)\},/);
  assert.doesNotMatch(guide + rules, /label: t\('channels\.title'\)/);
  assert.match(guide, /items=\{\[\{value: 'guide', label: t\('channels\.viewGrid'\), icon: 'i-timeline'\},\n\s+\{value: 'list', label: t\('channels\.viewList'\), icon: 'i-list'\}\]\}/);
});

test('the phone uses Guide, List order matching desktop and tablet', () => {
  assert.match(guide, /items=\{\[\{value: 'guide', label: t\('channels\.viewGuide'\), icon: 'i-timeline'\}, \{value: 'list', label: t\('channels\.viewList'\), icon: 'i-list'\}\]\}/);
});

test('the web guide omits full-height vertical now lines and keeps the blue now pill with downward pointer', () => {
  const screenCss = readFileSync(new URL('../src/screens/live/live.module.css', import.meta.url), 'utf8');
  const kitGuide = readFileSync(new URL('../src/kit/live/Guide.tsx', import.meta.url), 'utf8');
  const kitCss = readFileSync(new URL('../src/kit/live/live.module.css', import.meta.url), 'utf8');
  assert.doesNotMatch(guide, /guideNowLine|guideLaneNow/);
  assert.doesNotMatch(screenCss, /\.guideNowLine|\.guideLaneNow/);
  assert.match(screenCss, /\.guideNowPill::after\s*\{[^}]*border-top:\s*5px solid var\(--color-accent-strong\)/);
  assert.doesNotMatch(kitGuide, /guideLine/);
  assert.doesNotMatch(kitCss, /\.guideLine\b/);
  assert.match(kitCss, /\.guideNow::after\s*\{[^}]*border-top:\s*5px solid var\(--color-accent-strong\)/);
});
