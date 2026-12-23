import test from 'node:test';
import assert from 'node:assert/strict';
import {guideTimeText} from '../src-next/kit/live/guide-time.ts';
import {programmeTimeRange} from '../../../packages/client-core/src/presentation/kit-model/channels.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';

// The guide's ruler already writes the viewer's own clock. A programme's panel, a filter's row and a recording write the
// same one, so 22:30 on the ruler is never 10:30 PM in the panel under it.
const text = (hour12: boolean | undefined) => ({...defaultI18n, locale: 'en-US', region: {...defaultI18n.region, formatLocale: 'en-US', hour12}}) as never;
const range = (hour12: boolean | undefined) => programmeTimeRange(Date.parse('2026-03-01T22:30:00Z'), Date.parse('2026-03-01T23:15:00Z'), guideTimeText(text(hour12), 'UTC'))!.text;

test('a programme\'s times are written with the viewer\'s own 12- or 24-hour choice', () => {
  assert.match(range(false), /22:30.*23:15/);
  assert.doesNotMatch(range(false), /PM/);
  assert.match(range(true), /10:30.*11:15.*PM/);
  assert.match(range(undefined), /10:30.*PM/, 'no choice made: the locale\'s own clock');
});

test('midnight is 00:15 on the 24-hour clock, never 24:15, and the guide\'s time zone is kept', () => {
  const env = guideTimeText(text(false), 'America/Halifax');
  assert.equal(env.timeZone, 'America/Halifax');
  assert.match(programmeTimeRange(Date.parse('2026-03-01T04:15:00Z'), Date.parse('2026-03-01T05:00:00Z'), env)!.text, /00:15/);
  assert.equal(guideTimeText(text(false)).timeZone, undefined);
});
