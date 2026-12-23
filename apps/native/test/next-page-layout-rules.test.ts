import test from 'node:test';
import assert from 'node:assert/strict';
import {frameSpec, tvFocusRoom} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {createTheme} from '../src-next/kit/theme.ts';
import {tvRouteKeepsRail} from '../src-next/shell/tv-focus.ts';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

// Layout rules a page relies on without restating them: what shares a row, what stacks, and what is not drawn at all.
const nodes = (value: any): any[] => Array.isArray(value) ? value.flatMap(nodes) : value?.props ? [value, ...nodes(value.props.children)] : [];
const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style ?? {};

async function actionRow(width: number, isTV = false) {
  const h = hooks(), theme = createTheme({isTV, width});
  const {ActionRow} = await screenModule(new URL('../src-next/kit/controls/ActionRow.tsx', import.meta.url), {
    react: h.react, 'react-native': {Text: 'Text', View: 'View'}, '@portico/design': {frameSpec}, '../shell/visual': {alpha: (color: string) => color},
    '../theme': {useTheme: () => theme}, './Button': {Button: 'Button', ResumeButton: 'ResumeButton'},
  });
  const tree = h.render(() => ActionRow({primary: {label: 'Resume', icon: 'i-play', onPress() {}, progress: .4, remaining: '1h 12m left', startOver: {label: 'Start over', onPress() {}}}, actions: []}));
  const all = nodes(tree), resume = all.find(node => node.type === 'ResumeButton'), startOver = all.find(node => node.props.focusId === 'start-over');
  const row = all.find(node => node.type === 'View' && flat(node.props.style).flexDirection === 'row' && nodes(node).includes(resume));
  return {resume, startOver, beside: nodes(row).includes(startOver), words: all.filter(node => node.type === 'Text').map(node => node.props.children).flat()};
}

test('on a phone and an upright tablet Start over and the time left sit under Resume, so its label keeps the row', async () => {
  for (const width of [390, 800]) {
    const f = await actionRow(width);
    assert.ok(f.startOver, `${width}: Start over is offered`);
    assert.equal(f.beside, false, `${width}: not beside Resume`);
    assert.equal(f.resume.props.remaining, undefined, `${width}: the time left is not in the button too`);
    assert.deepEqual(f.words, ['1h 12m left']);
  }
  for (const [width, isTV] of [[1180, false], [1920, true]] as const) {
    const f = await actionRow(width, isTV);
    assert.equal(f.beside, true, `${width}: room for both on one line`);
    assert.equal(f.resume.props.remaining, '1h 12m left');
  }
});

test('a title\'s About and its cast share a row only while About stays readable', async () => {
  const h = hooks(), theme = createTheme({isTV: false, width: 1180});
  let frame: any;
  const {TitleDetails} = await screenModule(new URL('../src-next/kit/frames/title-parts.tsx', import.meta.url), {
    react: {...h.react, useId: () => 'id'}, 'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View'}, '../../../../../packages/i18n/src': {defaultI18n},
    '../artwork': {ArtistCircle: 'ArtistCircle', Artwork: 'Artwork'}, '../cards': {CircleCard: 'CircleCard', CollectionBanner: 'CollectionBanner', CollectionTile: 'CollectionTile', EpisodeTile: 'EpisodeTile'},
    '../cards/caption-metrics': {cardCaptionHeight: () => 40}, '../controls': {Button: 'Button', Chip: 'Chip', Focusable: 'Focusable', KeyHints: 'KeyHints', Segmented: 'Segmented'},
    '../focus': {FocusRegion: 'FocusRegion', FocusWithin: ({children}: any) => children}, '../Icon': {Icon: 'Icon'}, '../shell/visual': {alpha: (color: string) => color},
    '../layout/TVRow': {TVRow: ({children}: any) => children}, '../layout/Row': {Row: 'Row', SeeAllLink: 'SeeAllLink'}, '../layout/Hero': {HeroMetadata: 'HeroMetadata'},
    '../layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})},
    '../theme': {fontFamilies: {600: 'Manrope-SemiBold', 700: 'Manrope-Bold'}, useTheme: () => theme}, '@portico/design': {frameSpec, tvFocusRoom},
    './metrics': {useFrameMetrics: () => frame}, './SheetFrame': {SheetFrame: 'SheetFrame'},
  });
  const direction = (form: string, width: number) => {
    frame = {form, width, gutter: 40, rightGutter: 40, sectionGap: 40, cardInset: 40};
    const tree = h.render(() => TitleDetails({about: {title: 'About', rows: [{label: 'Released', values: [{text: '2024'}]}]}, people: {title: 'Cast', groups: [[{id: 'z', name: 'Zendaya'}]]}}));
    return nodes(tree).map(node => flat(node.props.style)).find(style => style.gap === 40 && style.flexDirection)?.flexDirection;
  };
  const enough = frameSpec.hero.title.parts.detailsAboutMin * (1 + frameSpec.hero.title.parts.detailsCastShare) + 120;
  assert.equal(direction('expanded', enough + 10), 'row');
  assert.equal(direction('expanded', enough - 10), 'column', 'beside an open sidebar, or on an unfolded phone');
  assert.equal(direction('medium', 800), 'column');
});

test('Back closes the docked filters before it leaves the page, and only for the page in front', async () => {
  let inFront = true, closed = 0; const answers: {handler: () => boolean; active: () => boolean; scope: string}[] = [], h = hooks();
  const {FiltersDock} = await screenModule(new URL('../src-next/kit/browse/FiltersPane.tsx', import.meta.url), {
    react: {...h.react, useEffect: (run: () => void) => run()}, 'react-native': {Pressable: 'Pressable', ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}}, '@portico/design': {frameSpec}, 'react-native-safe-area-context': {}, '../../../../../packages/i18n/src': {defaultI18n},
    '../controls': {}, '../Icon': {}, '../theme': {useTheme: () => createTheme({isTV: false, width: 1180})}, '../useMotion': {}, './presentation': {alpha: (color: string) => color},
    '../navigation/back': {registerBack: (handler: () => boolean, options: {scope: string; active: () => boolean}) => {answers.push({handler, ...options}); return () => {};}},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({interactive: inFront})}, '../dock/DockClearance': {useDockClearance: () => 0},
  });
  const draw = () => h.render(() => FiltersDock({onDismiss: () => {closed++;}, children: null}));
  draw();
  assert.equal(answers[0]!.scope, 'page'); assert.equal(answers[0]!.active(), true);
  assert.equal(answers[0]!.handler(), true); assert.equal(closed, 1);
  inFront = false; draw();
  assert.equal(answers[0]!.active(), false, 'a title opened over the grid keeps its own Back');
});

test('seeking with no preview picture shows the time alone, never a row of empty boxes', async () => {
  const h = hooks(); let failed: ((tile: string) => void) | undefined;
  const {NativeTrickplayStrip} = await screenModule(new URL('../src-next/kit/player/TrickplayStrip.tsx', import.meta.url), {
    react: h.react, 'react-native': {Image: 'Image', StyleSheet: {absoluteFill: {}, create: (value: unknown) => value}, Text: 'Text', View: 'View'}, '@portico/design': {frameSpec},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (seconds: number) => `${seconds}s`}, '../theme': {useTheme: () => ({})}, '../shell/visual': {shellType: () => ({})},
    './parts': {PlayerFilmstrip: 'Filmstrip', PlayerFrameTime: 'FrameTime'}, '../../screens/watch/trickplay-frame': await import('../src-next/screens/watch/trickplay-frame.ts'),
  });
  const set = {id: 's', sourceId: 'src', sourceRevision: 'r', width: 3200, height: 1800, tileWidth: 320, tileHeight: 180, columns: 10, rows: 10, intervalSeconds: 10, durationSeconds: 1000,
    sourceOffsetSeconds: 0, tileCount: 1, frameCount: 100, stale: false, revision: 'r', tilesUrl: '/tiles', thumbnailsUrl: ''};
  const draw = (over: Record<string, unknown>) => nodes(h.render(() => NativeTrickplayStrip({set, artwork: (path: string) => ({uri: path}), seconds: 125, start: 0, end: 1000, ...over})));
  for (const over of [{set: null}, {artwork: () => undefined}, {set: {...set, tileWidth: 0}}]) {
    const drawn = draw(over);
    assert.equal(drawn.some(node => node.type === 'Filmstrip'), false);
    assert.equal(drawn.find(node => node.type === 'FrameTime').props.time, '125s');
  }
  const strip = draw({}).find(node => node.type === 'Filmstrip');
  assert.equal(strip.props.frames.length, 5); failed = strip.props.frames[2].picture.props.onFailed;
  failed!('/tiles/0.jpg');
  assert.ok(draw({}).some(node => node.type === 'FrameTime'), 'a sheet that failed to load is no picture either');
});

test('music and book pages keep the side rail at their left edge; full-screen ones do not', () => {
  for (const kind of ['title', 'person', 'music', 'audiobook', 'book', 'collection']) assert.equal(tvRouteKeepsRail({kind}), true, kind);
  for (const kind of ['read', 'watch', 'channel', 'settings']) assert.equal(tvRouteKeepsRail({kind}), false, kind);
});

test('a section\'s paging block exists only while it has a control to offer', async () => {
  const {hasMusicSectionControls} = await screenModule(new URL('../src-next/kit/music/MusicSectionControls.tsx', import.meta.url), {
    react: hooks().react, 'react-native': {View: 'View'}, '../../../../../packages/i18n/src': {defaultI18n}, '../../../../../packages/client-core/src/presentation/errors': {presentError: () => ({})},
    '../controls': {Button: 'Button'}, './MusicErrorView': {MusicErrorView: 'MusicErrorView'},
  });
  assert.equal(hasMusicSectionControls({phase: 'ready'}), false, 'every song is read: an empty block would stop Up and Down');
  assert.equal(hasMusicSectionControls({phase: 'loading'}), false);
  for (const section of [{phase: 'ready', nextCursor: 'more'}, {phase: 'ready', canPrevious: true}, {phase: 'error'}, {phase: 'refresh-required'}]) assert.equal(hasMusicSectionControls(section), true);
});
