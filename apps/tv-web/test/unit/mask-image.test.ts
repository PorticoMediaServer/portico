import assert from 'node:assert/strict';
import {test} from 'node:test';
import {maskStyle, svgDocument} from '../../src/shims/mask-image.ts';

const decoded = (style: Readonly<Record<string, string>>) =>
  decodeURIComponent(/^url\("data:image\/svg\+xml;charset=utf-8,(.*)"\)$/.exec(style.maskImage!)![1]!);

test('markup rendered from React gets the SVG namespace an image file needs', () => {
  const style = maskStyle('<svg width="100%" height="100%" viewBox="0 0 1000 1000"><rect width="1000" height="1000" fill="#fff"></rect></svg>')!;
  assert.match(decoded(style), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="100%"/);
  assert.equal(style.WebkitMaskImage, style.maskImage);
  assert.equal(style.maskSize, '100% 100%');
});

test('markup that already names the namespace is left as it is', () => {
  const markup = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect/></svg>';
  assert.equal(svgDocument(markup), markup);
  assert.equal(svgDocument(`  ${markup}\n`), markup);
});

test('a namespace further in (on a child) does not count for the root', () => {
  assert.match(svgDocument('<svg viewBox="0 0 1 1"><g xmlns="http://www.w3.org/2000/svg"></g></svg>')!, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox/);
});

test('a mask that is not an SVG document draws the view unmasked', () => {
  assert.equal(maskStyle('<div class="gradient"></div>'), undefined);
  assert.equal(maskStyle(''), undefined);
  assert.equal(maskStyle('<svgfoo></svgfoo>'), undefined);
});
