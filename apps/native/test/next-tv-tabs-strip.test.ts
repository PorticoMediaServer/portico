import test from 'node:test';
import assert from 'node:assert/strict';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

// W-17: a horizontal ScrollView is focusable on Android TV; with passive tabs it took D-pad focus
// itself (no visible focus, Right went nowhere). On TV the strip is a plain, unfocusable row.
async function tabs(isTV: boolean, {nativeBlur = true} = {}) {
  const h = hooks();
  const {Tabs} = await screenModule(new URL('../src-next/kit/controls/Tabs.tsx', import.meta.url), {
    react: {...h.react, useId: () => 'id', default: {...h.react.default, useId: () => 'id'}}, 'react-native': {ScrollView: 'ScrollView', StyleSheet: {create: (value: unknown) => value, absoluteFill: {position: 'absolute', inset: 0}}, Text: 'Text', View: 'View'},
    '@portico/design': {tabsSpec: {gap: {tv: 40, phone: 20}, insetX: {tv: 16, phone: 0}, paddingTop: {tv: 0, phone: 0}, paddingBottom: {tv: 0, phone: 0}, underline: {tv: 3, phone: 2}, pivot: {size: 24, gap: 34, paddingY: 8, insetX: 12}}, typeScale: {tenFoot: {tab: {size: 26, weight: 700, line: 32}}}},
    '../focus': {focusTestID: (a: string, b: string) => `${a}.${b}`},
    '../theme': {nativeType: (spec: unknown) => spec, useTheme: () => ({isTV, column: isTV ? 'tv' : 'phone', platform: isTV ? 'tv' : 'phone', gutter: 0, textScale: 1, fontScale: 1, type: {tab: {}}, colors: {line: 'l', text: 't', textTertiary: 't3', accent: 'a', raisedBright: 'r', textSecondary: 's'}})},
    './Focusable': {Focusable: 'Focusable'}, './control-model': {colorAlpha: (c: string) => c, enabledChoice: (items: any[]) => items[0]?.value, minimumHitSlop: () => 0},
    './useControlValue': {useControlValue: (value: string) => [value, () => {}]},
    '../Icon': {Icon: 'Icon'},
    '../../platform/native-blur': {BlurView: 'BlurView', glassRecipe: () => ({nativeBlur})},
  });
  return (passive: boolean, extra: Record<string, unknown> = {}) => h.render(() => Tabs({testID: 'strip', value: 'related', passive, items: [{value: 'related', label: 'More like this'}, {value: 'details', label: 'Details'}], ...extra})) as any;
}
const kids = (node: any): any[] => Array.isArray(node) ? node.flatMap(kids) : node?.props ? [node, ...kids(node.props.children)] : [];
const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style ?? {};

test('W-17: on TV the tab strip is a plain unfocusable row whose tabs are the focus stops', async () => {
  const render = await tabs(true);
  const tree = render(false), all = kids(tree);
  assert.equal(all.some(node => node.type === 'ScrollView'), false, 'no focusable scroll container on TV');
  const row = all.find(node => node.props.accessibilityRole === 'tablist');
  assert.equal(row.type, 'View'); assert.equal(row.props.focusable, false);
  assert.deepEqual(all.filter(node => node.type === 'Focusable').map(node => node.props.focusId), ['strip.related', 'strip.details'], 'More like this, then Details to its right');
  assert.equal(kids(render(true)).filter(node => node.type === 'Focusable').length, 0, 'a passive marker copy offers no stops');
});

test('touch keeps its scrolling strip', async () => {
  const render = await tabs(false);
  assert.ok(kids(render(false)).some(node => node.type === 'ScrollView'));
  assert.equal(kids(render(false, {pivots: true})).some(node => node.type === 'BlurView'), false, 'touch ignores TV pivot capsule');
});

test('UX-23: TV pivot tabs render a frosted glass capsule with luminous selected pill, legible inactive labels, and unclipped focus ring', async () => {
  const renderTvOS = await tabs(true, {nativeBlur: true});
  const tree = renderTvOS(false, {
    pivots: true,
    value: 'discover',
    items: [{value: 'discover', label: 'Discover'}, {value: 'movies', label: 'Movies'}, {value: 'collections', label: 'Collections'}],
  });
  const all = kids(tree);
  const capsule = all.find(node => node.props.testID === 'strip-capsule');
  assert.ok(capsule, 'TV pivot tabs wrap the strip in a capsule');
  const capsuleStyle = flat(capsule.props.style);
  assert.equal(capsuleStyle.borderRadius, 999);
  assert.equal(capsuleStyle.borderWidth, 1);
  assert.equal(capsuleStyle.borderColor, 'rgba(255,255,255,0.12)');
  assert.equal(capsuleStyle.padding, 6);
  assert.notEqual(capsuleStyle.overflow, 'hidden', 'outer capsule never clips focused tab ring or glow');

  const backdrop = all.find(node => node.props.pointerEvents === 'none' && flat(node.props.style).overflow === 'hidden');
  assert.ok(backdrop, 'BlurView sits inside a sibling pointerEvents=none overflow:hidden backdrop');
  assert.equal(flat(backdrop.props.style).borderRadius, 999);
  const blur = kids(backdrop).find(node => node.type === 'BlurView');
  assert.ok(blur);
  assert.equal(blur.props.blurType, 'dark');
  assert.equal(blur.props.blurAmount, 18);
  assert.equal(blur.props.reducedTransparencyFallbackColor, 'rgba(7,16,24,0.72)');
  assert.ok(kids(backdrop).some(node => flat(node.props.style).backgroundColor === 'rgba(7,16,24,0.42)'), 'tvOS adds 0.42 tint over native blur');

  const focusables = all.filter(node => node.type === 'Focusable');
  assert.equal(focusables.length, 3);
  const [discover, movies] = focusables;
  assert.equal(discover.props.focusRadius, 999);
  assert.equal(movies.props.focusRadius, 999);
  const discoverStyle = flat(discover.props.style({focused: false}));
  assert.equal(discoverStyle.borderRadius, 999);
  assert.equal(discoverStyle.backgroundColor, 'rgba(255,255,255,0.18)', 'selected unfocused tab uses luminous neutral pill fill');
  const moviesStyle = flat(movies.props.style({focused: false}));
  assert.equal(moviesStyle.backgroundColor, 'transparent');

  // Selected and focused labels are crisp white ('t'); inactive unfocused labels use textSecondary ('s'), never dim textTertiary ('t3').
  const renderChild = (node: any, focused: boolean) => {
    const fn = Array.isArray(node.props.children) ? node.props.children[0] : node.props.children;
    return fn({focused});
  };
  const labelColor = (node: any, focused: boolean) => flat(renderChild(node, focused).props.style).color;
  assert.equal(labelColor(discover, false), 't');
  assert.equal(labelColor(movies, false), 's');
  assert.equal(labelColor(movies, true), 't');
  // No cyan underline on TV pivot tabs.
  assert.equal(kids(renderChild(discover, false)).some(node => flat(node.props.style).backgroundColor === 'a'), false);

  // Android TV / lite falls back via BlurView without stacking a second tint layer.
  const renderAndroidTV = await tabs(true, {nativeBlur: false});
  const androidBackdrop = kids(renderAndroidTV(false, {pivots: true, value: 'related'})).find(node => node.props.pointerEvents === 'none' && flat(node.props.style).overflow === 'hidden');
  assert.equal(kids(androidBackdrop).some(node => flat(node.props.style).backgroundColor === 'rgba(7,16,24,0.42)'), false);

  // Non-pivot TV tabs keep their existing non-capsule layout and accent underline.
  const plainTV = kids(renderTvOS(false));
  assert.equal(plainTV.some(node => node.type === 'BlurView'), false);
  assert.ok(plainTV.some(node => flat(node.props.style).backgroundColor === 'a'), 'non-pivot TV tabs keep accent underline');
});

// W-17 (lead ruling): the sticky header's tab strip has the stops while browsing, so the header lets their presses
// through then, and blocks touch and focus while it is folded away.
test('W-17: the sticky header lets its tabs work only while browsing', async () => {
  const h = hooks();
  const react = {...h.react, useId: () => 'id', Children: {toArray: (value: unknown) => [value].flat()}, default: {...h.react.default, useId: () => 'id'}};
  const {TVTitleCompactHeader} = await screenModule(new URL('../src-next/kit/frames/TVTitleChrome.tsx', import.meta.url), {
    react, 'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: unknown) => ({value}), withDelay: (_: number, value: unknown) => value, withTiming: (value: unknown) => value},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '../../kit/artwork': {AmbientArt: 'AmbientArt'}, '../../kit/theme': {nativeType: () => ({}), textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'}), useTheme: () => ({textScale: 1, colors: {text: 't'}, type: {}})},
    '../../kit/useMotion': {useMotion: () => ({reduce: true, timing: () => ({duration: 0}), duration: () => 0})},
  });
  const header = (browsing: boolean) => h.render(() => TVTitleCompactHeader({title: 'Blade Runner', browsing, top: 252, children: 'tabs'})) as any;
  assert.equal(header(true).props.pointerEvents, 'box-none');
  assert.equal(header(false).props.pointerEvents, 'none');
  // Browsed rows scroll up under it: the header is an ink band from the top down to where they start, so no row is ever
  // drawn behind the title or the tabs.
  const browsing = header(true), band = browsing.props.children[0];
  assert.deepEqual([browsing.props.style[0].top, browsing.props.style[0].height], [0, 252]);
  assert.deepEqual([band.type, band.props.height, band.props.style.top], ['Svg', 252, 0]);
});
