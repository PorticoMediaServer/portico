import test from 'node:test';
import assert from 'node:assert/strict';
import * as design from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme, nativeType} from '../src-next/kit/theme';
import {
  curateHeroFacts,
  extractLogoUrl,
  fittedLogoSize,
  formatHumanIsoDate,
  formatHumanIsoDatesInText,
  formatShelfHeading,
  heroTitleLogoBounds,
  homeHeroRowOffset,
} from '../src-next/kit/layout/cinematic';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style ?? {};
const isElement = (node: any): node is {type: any; props: any} => !!node && typeof node === 'object' && 'type' in node && 'props' in node;
const elements = (node: any): {type: any; props: any}[] =>
  Array.isArray(node) ? node.flatMap(elements) : isElement(node) ? [node, ...elements(node.props?.children)] : [];
const texts = (node: any): string[] =>
  Array.isArray(node) ? node.flatMap(texts) : isElement(node) ? texts(node.props?.children) : typeof node === 'string' ? [node] : [];
const invokeChild = (node: any, arg: any) => {
  const child = Array.isArray(node?.props?.children) ? node.props.children[0] : node?.props?.children;
  return typeof child === 'function' ? child(arg) : child;
};

test('extractLogoUrl reads logoUrl and images.logo defensively', () => {
  assert.equal(extractLogoUrl(null), undefined);
  assert.equal(extractLogoUrl({}), undefined);
  assert.equal(extractLogoUrl({logoUrl: '  '}), undefined);
  assert.equal(extractLogoUrl({logoUrl: '/v1/images/logo.png'}), '/v1/images/logo.png');
  assert.equal(extractLogoUrl({images: {logo: '/v1/images/clearlogo.png'}}), '/v1/images/clearlogo.png');
  assert.equal(extractLogoUrl({logoUrl: '/v1/a.png', images: {logo: '/v1/b.png'}}), '/v1/a.png');
});

test('HeroTitleLogo reserves a stable immutable box with zero Lockup flash while loading, requests ?size=small, and falls back only on absent/error/timeout', async () => {
  for (const [form, width, isTV, expectedAlign] of [
    ['phone', 390, false, 'center'],
    ['expanded', 1180, false, 'left'],
    ['tv', 1920, true, 'left'],
  ] as const) {
    const h = hooks(), theme = createTheme({isTV, width});
    const mod = await screenModule(new URL('../src-next/kit/layout/HeroTitleLogo.tsx', import.meta.url), {
      react: h.react,
      'react-native': {StyleSheet: {create: (s: any) => s}, View: 'View'},
      '../artwork': {Artwork: 'Artwork'},
      '../theme': {useTheme: () => theme},
      './Lockup': {Lockup: 'Lockup'},
    });

    // Absent logo -> Lockup fallback with proper alignment and crisp text shadow.
    const noLogo = h.render(() => mod.HeroTitleLogo({title: 'Dune', logo: undefined}));
    assert.equal(flat(noLogo.props.style).alignItems, expectedAlign === 'center' ? 'center' : 'flex-start');
    const fallbackLockup = elements(noLogo).find(node => node.type === 'Lockup');
    assert.ok(fallbackLockup);
    assert.equal(flat(fallbackLockup.props.style).textAlign, expectedAlign);
    assert.equal(elements(noLogo).some(node => node.type === 'Artwork'), false);

    // Loading logo -> NEVER flashes Lockup; reserves stable bounded contain box and drops `sized` for ?size=small.
    const logo = {uri: 'https://example.test/logo.png', cacheKey: `logo-${form}`};
    const bounds = heroTitleLogoBounds(form);
    let tree = h.render(() => mod.HeroTitleLogo({title: 'Dune', logo}));
    assert.equal(elements(tree).filter(node => node.type === 'Lockup').length, 0, 'never flashes Lockup while clearlogo loads');
    const art = elements(tree).find(node => node.type === 'Artwork')!;
    assert.ok(art);
    assert.equal(art.props.fit, 'contain');
    assert.equal(art.props.sized, undefined, 'drops sized=true so Artwork requests ?size=small instead of full 1920px PNG');
    assert.equal(art.props.arrivalDurationMs, 160);
    assert.deepEqual([art.props.width, art.props.height], [bounds.maxWidth, bounds.maxHeight]);
    assert.equal(art.props.position.x, expectedAlign === 'center' ? 0.5 : 0);
    assert.equal(art.props.position.y, 1);

    // Ready -> Artwork width/height remain strictly immutable (zero resize/re-decode on load).
    art.props.onReady(logo);
    tree = h.render(() => mod.HeroTitleLogo({title: 'Dune', logo}));
    assert.equal(elements(tree).filter(node => node.type === 'Lockup').length, 0);
    const readyArt = elements(tree).find(node => node.type === 'Artwork')!;
    assert.deepEqual([readyArt.props.width, readyArt.props.height], [bounds.maxWidth, bounds.maxHeight]);

    // Pre-known logoDimensions aspect-fit cleanly on frame 0 and stay immutable.
    const fittedTree = h.render(() => mod.HeroTitleLogo({title: 'Dune', logo: {...logo, cacheKey: `logo-dim-${form}`}, logoDimensions: {width: 800, height: 200}}));
    const fittedArt = elements(fittedTree).find(node => node.type === 'Artwork')!;
    const expectedSize = fittedLogoSize(800, 200, bounds);
    assert.deepEqual([fittedArt.props.width, fittedArt.props.height], [expectedSize.width, expectedSize.height]);

    // Error -> automatic fallback back to Lockup.
    readyArt.props.onError(logo);
    tree = h.render(() => mod.HeroTitleLogo({title: 'Dune', logo}));
    assert.equal(elements(tree).filter(node => node.type === 'Lockup').length, 1);
    assert.equal(elements(tree).some(node => node.type === 'Artwork'), false);
  }
});

test('curateHeroFacts caps genres to 2-3 max and reserves pill badges strictly for official content ratings', () => {
  const input = [
    {id: 'year', text: '2007', role: 'value' as const},
    {id: 'genres', text: 'Action, Adventure, Sci-Fi, Thriller, Drama', role: 'supplement' as const},
    {id: 'season-count', text: '1 season', role: 'supplement' as const},
    {id: 'duration', text: '2 h 14 min', role: 'value' as const},
    {id: 'content-rating', text: 'PG-13', role: 'context' as const},
  ];
  const phoneCurated = curateHeroFacts(input, 2);
  assert.deepEqual(phoneCurated.map(f => [f.id, f.text, f.badge]), [
    ['year', '2007', false],
    ['genre-0', 'Action', false],
    ['genre-1', 'Adventure', false],
    ['season-count', '1 season', false],
    ['duration', '2 h 14 min', false],
    ['content-rating', 'PG-13', true],
  ]);
  const wideCurated = curateHeroFacts(input, 3);
  assert.deepEqual(wideCurated.filter(f => f.id.startsWith('genre-')).map(f => f.text), ['Action', 'Adventure', 'Sci-Fi']);
  assert.deepEqual(wideCurated.filter(f => f.badge).map(f => f.id), ['content-rating']);

  // Also caps pre-split genre-N arrays (TitlePage video context).
  const splitInput = [
    {id: 'year', text: '2024', role: 'value' as const},
    {id: 'genre-0', text: 'Drama', role: 'supplement' as const},
    {id: 'genre-1', text: 'Mystery', role: 'supplement' as const},
    {id: 'genre-2', text: 'Thriller', role: 'supplement' as const},
    {id: 'genre-3', text: 'Crime', role: 'supplement' as const},
  ];
  assert.deepEqual(curateHeroFacts(splitInput, 3).map(f => f.text), ['2024', 'Drama', 'Mystery', 'Thriller']);
});

test('formatHumanIsoDate and formatHumanIsoDatesInText format raw ISO dates cleanly and reject invalid dates', () => {
  assert.equal(formatHumanIsoDate('1912-04-17', 'en-US'), 'Apr 17, 1912');
  assert.equal(formatHumanIsoDate('2024-02-29', 'en-US'), 'Feb 29, 2024');
  assert.equal(formatHumanIsoDate('2024-02-31', 'en-US'), '2024-02-31');
  assert.equal(formatHumanIsoDate('not-a-date', 'en-US'), 'not-a-date');
  assert.equal(formatHumanIsoDatesInText('Daily Chronicle · 1912-04-17', 'en-US'), 'Daily Chronicle · Apr 17, 1912');
  assert.equal(formatHumanIsoDatesInText('1912-04-17', 'en-US'), 'Apr 17, 1912');
  assert.equal(formatHumanIsoDatesInText('Plain Title', 'en-US'), 'Plain Title');
});

test('formatShelfHeading produces consistent Title Case while preserving acronyms and mixed case', () => {
  assert.equal(formatShelfHeading('Continue your books'), 'Continue Your Books');
  assert.equal(formatShelfHeading('Continue Watching'), 'Continue Watching');
  assert.equal(formatShelfHeading('Recently added'), 'Recently Added');
  assert.equal(formatShelfHeading('Recently added to Movies'), 'Recently Added to Movies');
  assert.equal(formatShelfHeading('New on your server'), 'New on Your Server');
  assert.equal(formatShelfHeading('TV Shows'), 'TV Shows');
  assert.equal(formatShelfHeading('More like eXistenZ'), 'More Like eXistenZ');
});

test('WideCard formats episode left and time remaining right with flush 3px progress bar and zero hanging height', async () => {
  const h = hooks(), theme = createTheme({isTV: false, width: 1024});
  const media = await screenModule(new URL('../src-next/kit/cards/MediaCards.tsx', import.meta.url), {
    react: h.react,
    'react-native': {StyleSheet: {absoluteFill: {position: 'absolute', inset: 0}}, Text: 'Text', View: 'View'},
    'react-native-svg': {default: 'Svg', Text: 'SvgText'},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../live/GuideProgrammeTitle': {GuideProgrammeTitle: 'GuideProgrammeTitle'},
    '../layout/PreviewText': {PreviewText: 'PreviewText'},
    '../artwork/index': {Artwork: 'Artwork', MediaArt: 'MediaArt', CircleArt: 'CircleArt', PersonCircle: 'PersonCircle', GeneratedCoverClearance: {Provider: 'Provider'}, missingArt: () => null, useWholeBox: () => ({box: {width: 100, height: 100}, onSize: () => {}})},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../selection/index': {SelectionCircle: 'SelectionCircle'},
    '../theme': {useTheme: () => theme, nativeType},
    './primitives': {alpha: (c: string) => c, ArtFrame: 'ArtFrame', Badge: 'Badge', Caption: 'Caption', CardAction: 'CardAction', CardFrame: 'CardFrame', Parts: 'Parts', Progress: 'Progress', Scrim: 'Scrim', titleStyle: () => ({}), WatchedDisc: 'WatchedDisc'},
  });

  assert.equal(media.wideDetailHeight(theme), 0, 'tablet WideCard has zero hanging detail height');
  assert.deepEqual(media.formatWideCardMeta(
    [{id: 'episode-label', text: 'S1 E1', role: 'context'}, {id: 'episode-title', text: 'Episode 1', role: 'identity'}],
    [{id: 'remaining', text: '20 min left', role: 'supplement'}],
    'en-US',
  ), {leading: 'S1 E1 · Episode 1', trailing: '20 min left'});

  const tree = h.render(() => media.WideCard({
    title: 'Show Name',
    caption: [{id: 'episode-label', text: 'S1 E1', role: 'context'}, {id: 'episode-title', text: 'Episode 1', role: 'identity'}],
    detail: [{id: 'remaining', text: '20 min left', role: 'supplement'}],
    progress: 0.55,
    onNavigate() {},
  }));
  const inner = invokeChild(tree, {focused: false, hovered: false, pressed: false, holding: false});
  assert.deepEqual(texts(inner), ['Show Name', 'S1 E1 · Episode 1', '20 min left']);
  const scrim = elements(inner).find(node => node.type === 'Scrim')!;
  assert.equal(scrim.props.opacity, 0.94);
  const progress = elements(inner).find(node => node.type === 'Progress')!;
  assert.equal(progress.props.height, 3);
  assert.equal(progress.props.radius, 0);
  assert.deepEqual(progress.props.style, {position: 'absolute', left: 0, right: 0, bottom: 0});
});

test('ReadResumeCard renders borderless cover-tinted wash, dark ink veil, centered copy when no progress, and floor-anchored progress when present', async () => {
  const h = hooks(), theme = createTheme({isTV: false, width: 390});
  const listening = await screenModule(new URL('../src-next/kit/cards/ListeningCards.tsx', import.meta.url), {
    react: h.react,
    'react-native': {StyleSheet: {absoluteFillObject: {position: 'absolute', left: 0, right: 0, top: 0, bottom: 0}}, Text: 'Text', View: 'View'},
    '@portico/design': design,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../artwork/index': {AmbientArt: 'AmbientArt', Artwork: 'Artwork', ChannelMark: 'ChannelMark', MediaArt: 'MediaArt'},
    '../controls/index': {Button: 'Button'},
    '../theme': {useTheme: () => theme},
    '../live/GuideProgrammeTitle': {GuideProgrammeTitle: 'GuideProgrammeTitle'},
    './MediaCards': {CardOverlays: 'CardOverlays'},
    './primitives': {ArtFrame: 'ArtFrame', CardFrame: 'CardFrame', Parts: 'Parts', Progress: 'Progress', alpha: (c: string, o: number) => `${c}@${o}`, titleStyle: () => ({})},
    './session-identity': {sessionViewerParts: () => []},
  });

  const renderResume = (props: Record<string, unknown>) => {
    const outer = h.render(() => listening.ReadResumeCard(props));
    const cardFrame = typeof outer.type === 'function' ? h.render(() => outer.type(outer.props)) : outer;
    return invokeChild(cardFrame, {focused: false, hovered: false, pressed: false, holding: false});
  };

  const artwork = {uri: 'https://example.test/cover.jpg', cacheKey: 'book-1'};
  // Without progress or detail: vertically centered title + author, blurred cover wash, #071018 veil, borderless ArtFrame.
  const innerNoProg = renderResume({
    title: 'Daily Edition 1912-04-17',
    caption: [{id: 'author', text: 'Jane Doe', role: 'identity'}],
    artwork,
    onNavigate() {},
  });
  const artFrame = elements(innerNoProg).find(node => node.type === 'ArtFrame')!;
  assert.equal(flat(artFrame.props.style).borderWidth, 0);
  const bgArt = elements(innerNoProg).find(node => node.type === 'Artwork')!;
  assert.equal(bgArt.props.source, artwork);
  assert.ok(bgArt.props.blurRadius >= 20);
  const veil = elements(innerNoProg).find(node => node.type === 'View' && flat(node.props.style).backgroundColor === `${theme.colors.ink}@0.62`);
  assert.ok(veil, 'renders dark translucent #071018 veil over blurred cover wash');
  const titleNode = elements(innerNoProg).find(node => node.type === 'GuideProgrammeTitle')!;
  assert.equal(titleNode.props.title, 'Daily Edition Apr 17, 1912');
  const textCol = elements(innerNoProg).find(node => node.type === 'View' && flat(node.props.style).flex === 1 && flat(node.props.style).justifyContent === 'center');
  assert.ok(textCol, 'vertically centers title + author when no detail/progress');
  assert.equal(elements(innerNoProg).some(node => node.type === 'Progress'), false);

  // With progress: slim progress bar anchored flush at the card floor.
  const innerWithProg = renderResume({
    title: 'Dune',
    caption: [{id: 'author', text: 'Frank Herbert', role: 'identity'}],
    detail: [{id: 'where', text: 'Page 42 of 500', role: 'context'}],
    progress: 0.35,
    artwork,
    onNavigate() {},
  });
  const progress = elements(innerWithProg).find(node => node.type === 'Progress')!;
  assert.equal(progress.props.height, 3);
  assert.equal(progress.props.radius, 0);
  assert.deepEqual(progress.props.style, {position: 'absolute', left: 0, right: 0, bottom: 0});
});

test('homeHeroRowOffset provides continuous hero-to-shelf flow on touch while leaving TV untouched', () => {
  assert.ok(homeHeroRowOffset('phone', 18) < 0);
  assert.ok(homeHeroRowOffset('medium', 18) < 0);
  assert.ok(homeHeroRowOffset('expanded', 18) < 0);
  assert.equal(homeHeroRowOffset('tv', 56), 56);
});
