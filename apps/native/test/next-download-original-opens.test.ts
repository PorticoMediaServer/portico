import test from 'node:test';
import assert from 'node:assert/strict';
import {devicePlayerOpens, originalMayNotPlay} from '../src-next/screens/downloads/original-opens.ts';

test('the download sheet warns only when the device player cannot open the original container', () => {
  assert.equal(devicePlayerOpens('mp4', 'apple'), true);
  assert.equal(devicePlayerOpens('matroska', 'apple'), false, 'Apple AVFoundation does not read mkv');
  assert.equal(devicePlayerOpens('', 'android'), undefined, 'no container fact means no warning');
});

test('the device player container support decides whether the original warning is drawn', () => {
  assert.equal(originalMayNotPlay('matroska', {platform: 'apple'}), true);
  assert.equal(originalMayNotPlay('matroska', {platform: 'android'}), false, 'Android Media3 plays Matroska');
  assert.equal(originalMayNotPlay('avi', {platform: 'android'}), true, 'Android Media3 does not open AVI');
  assert.equal(originalMayNotPlay('mp4', {platform: 'apple'}), false);
  assert.equal(originalMayNotPlay('', {platform: 'android'}), false);
});
