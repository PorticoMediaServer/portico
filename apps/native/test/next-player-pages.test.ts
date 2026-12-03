import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultI18n} from '../../../packages/i18n/src';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

type Node = {type: string; props: Record<string, any>};
const react = {default: {Fragment: 'Fragment', createElement: (type: string, props: object, ...children: Node[]): Node => ({type, props: {...props, children}})}};

test('the upright player keeps the host picture and routes Quality, full screen and Minimize', async () => {
  const {PlayerPage} = await screenModule(new URL('../src-next/pages/touch/player/PlayerPage.tsx', import.meta.url), {
    react, '../../../kit/frames': {PlayerChromeFrame: 'PlayerChromeFrame'},
    '../../../kit/player': {PlayerControl: 'PlayerControl', PlayerPill: 'PlayerPill'},
    '../../../../../../packages/i18n/src': {defaultI18n},
  });
  const actions: string[] = [];
  const frame = PlayerPage({picture: 'picture', chromeVisible: true, quality: 'Original', controlsEnabled: true,
    onMinimize: () => actions.push('minimize'), onQuality: () => actions.push('quality'), onFullWindow: () => actions.push('full')}) as Node;
  assert.equal(frame.props.picture, 'picture');
  assert.equal(frame.props.form, 'upright');
  frame.props.trailing.props.children[0].props.onPress();
  frame.props.trailing.props.children[1].props.onPress();
  frame.props.close.props.onPress();
  assert.deepEqual(actions, ['quality', 'full', 'minimize']);
});

test('TV video keeps the full title, remote focus and held-seek content in one frame', async () => {
  const {TVPlayerPage} = await screenModule(new URL('../src-next/pages/tv/player/PlayerPage.tsx', import.meta.url), {
    react, '../../../kit/frames': {PlayerChromeFrame: 'PlayerChromeFrame'}, '../../../kit/player': {PlayerTitle: 'PlayerTitle'},
  });
  const frame = TVPlayerPage({identity: {title: 'Full episode title'}, focus: {transport: {entry: 'watch-toggle'}}, scrubbing: true, hints: 'remote hints'}) as Node;
  assert.equal(frame.props.form, 'tv');
  assert.equal(frame.props.title.props.title, 'Full episode title');
  assert.equal(frame.props.focus.transport.entry, 'watch-toggle');
  assert.equal(frame.props.hints, 'remote hints');
});

test('audio keeps its page scroll, wide panel actions, and TV lyrics focus return', async () => {
  const {frameSpec} = await import('@portico/design');
  const {createTheme} = await import('../src-next/kit/theme');
  let form = 'phone', width = 800, height = 390;
  const theme = () => createTheme({width, isTV: form === 'tv'});
  const {AudioPlayerFrame} = await screenModule(new URL('../src-next/kit/frames/AudioPlayerFrame.tsx', import.meta.url), {
    react: {...react, useState: (value: unknown) => [value, () => {}]},
    'react-native': {View: 'View', Text: 'Text', ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, useWindowDimensions: () => ({width, height})},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0})},
    '@portico/design': {frameSpec}, '../../../../../packages/i18n/src': {defaultI18n}, '../theme': {useTheme: theme},
    '../controls/Button': {Button: 'Button'}, '../controls/Focusable': {Focusable: 'Focusable'}, '../Icon': {Icon: 'Icon'},
    '../states/SkeletonBlock': {SkeletonBlock: 'Skeleton'}, '../shell/visual': {alpha: String},
    '../focus': {StartFocusScope: 'StartFocusScope', FocusRegion: 'FocusRegion'}, '../player/parts': {PlayerControl: 'PlayerControl'},
    '../player/queue': {AudioChoiceRow: 'AudioChoiceRow'}, './parts': {ArtBox: 'ArtBox'},
    './metrics': {useFrameMetrics: () => ({form, width, gutter: 20, rightGutter: 20, rowTwoLine: 60, bottomClear: 20})},
  });
  const all = (node: any): Node[] => Array.isArray(node) ? node.flatMap(all) : node?.props ? [node, ...all(node.props.children)] : [];
  const ref = {current: null}, close = {icon: 'i-down', label: 'Close', onPress() {}};
  const lyrics = {...close, label: 'Lyrics', focusId: 'lyrics', testID: 'lyrics', anchorRef: ref};
  const queue = {...close, label: 'Up next', testID: 'queue'};
  const render = () => {
    const leaf = AudioPlayerFrame({close, title: 'Song', icon: 'i-music', scrubber: 'Seek', times: {position: '0:00', end: '1:00'},
      lyrics, queue, transport: [undefined, close, close, close, undefined]}).props.children[0];
    return all(leaf.type(leaf.props));
  };
  assert.ok(all(render().find(node => node.type === 'ScrollView')).some(node => node.props.item === lyrics), 'the short phone can scroll to Lyrics');
  form = 'expanded'; width = 1180; height = 800;
  assert.deepEqual(render().filter(node => ['lyrics', 'queue'].includes(node.props.testID)).map(node => node.props.testID), ['lyrics', 'queue']);
  form = 'tv'; width = 1920; height = 1080;
  const action = render().find(node => node.props.testID === 'lyrics');
  assert.equal(action?.props.focusId, 'lyrics');
  assert.equal(action?.props.ref, ref);
});

test('UX-34: phone AudioPlayerFrame matches phone-app.html typography, centred heart/header buttons, and compact vertical rhythm', async () => {
  const {frameSpec} = await import('@portico/design');
  const {createTheme} = await import('../src-next/kit/theme');
  const width = 390, height = 844, theme = createTheme({width, height, isTV: false});
  const {AudioPlayerFrame} = await screenModule(new URL('../src-next/kit/frames/AudioPlayerFrame.tsx', import.meta.url), {
    react: {...react, useState: (value: unknown) => [value, () => {}]},
    'react-native': {View: 'View', Text: 'Text', ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, useWindowDimensions: () => ({width, height})},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 59, bottom: 34})},
    '@portico/design': {frameSpec}, '../../../../../packages/i18n/src': {defaultI18n}, '../theme': {useTheme: () => theme},
    '../controls/Button': {Button: 'Button'}, '../controls/Focusable': {Focusable: 'Focusable'}, '../Icon': {Icon: 'Icon'},
    '../states/SkeletonBlock': {SkeletonBlock: 'Skeleton'}, '../shell/visual': {alpha: String},
    '../focus': {StartFocusScope: 'StartFocusScope', FocusRegion: 'FocusRegion'}, '../player/parts': {PlayerControl: 'PlayerControl'},
    '../player/queue': {AudioChoiceRow: 'AudioChoiceRow'}, './parts': {ArtBox: 'ArtBox'},
    './metrics': {useFrameMetrics: () => ({form: 'phone', width, gutter: 20, rightGutter: 20, rowTwoLine: 64, bottomClear: 12})},
  });
  const expand = (node: any): Node[] => {
    if (Array.isArray(node)) return node.flatMap(expand);
    if (!node || typeof node !== 'object' || !('type' in node)) return [];
    if (typeof node.type === 'function') return expand(node.type(node.props));
    return [node, ...expand(node.props?.children)];
  };
  const flat = (style: any): Record<string, any> => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style ?? {};
  const btn = (icon: string, label: string, testID?: string) => ({icon, label, testID, onPress() {}});
  const tree = expand(AudioPlayerFrame({
    close: btn('i-down', 'Close', 'np-close'),
    more: btn('i-more', 'More', 'np-more'),
    context: 'Playing from',
    source: 'After Hours',
    title: 'Hardest To Love',
    byline: ['The Weeknd'],
    favourite: btn('i-heart', 'Add to Favorites', 'np-fav'),
    signal: {type: 'Signal', props: {testID: 'np-signal', children: []}} as any,
    icon: 'i-music',
    scrubber: 'Seek',
    times: {position: '1:12', end: '-2:19'},
    transport: [btn('i-shuffle', 'Shuffle'), btn('i-prev', 'Previous'), btn('i-pause', 'Pause'), btn('i-next', 'Next'), btn('i-repeat', 'Repeat')],
    next: {label: 'Next', title: 'Scared To Live'},
    lyrics: btn('i-cc', 'Lyrics'),
    queue: btn('i-queue', 'Up next'),
  }));

  // 1. Header buttons and heart button opt into align="center" so Button's alignSelf: flex-start does not pin them high.
  for (const id of ['np-close', 'np-more', 'np-fav']) {
    const button = tree.find(node => node.type === 'Button' && node.props.testID === id);
    assert.ok(button, `renders ${id}`);
    assert.equal(button.props.align, 'center', `${id} vertically centres inside its row`);
  }

  // 2. Context ("Playing from" / "After Hours") uses compact phone theme roles (label + groupLabel with -2 top margin).
  const contextText = tree.find(node => node.type === 'Text' && node.props.children?.[0] === 'Playing from');
  const sourceText = tree.find(node => node.type === 'Text' && node.props.children?.[0] === 'After Hours');
  assert.ok(contextText && sourceText);
  assert.equal(flat(contextText.props.style).fontSize, theme.type.label.fontSize);
  assert.equal(flat(contextText.props.style).includeFontPadding, false);
  assert.equal(flat(sourceText.props.style).fontSize, theme.type.groupLabel.fontSize);
  assert.equal(flat(sourceText.props.style).fontFamily, theme.type.groupLabel.fontFamily);
  assert.equal(flat(sourceText.props.style).marginTop, -2);
  assert.equal(flat(sourceText.props.style).includeFontPadding, false);

  // 3. Title + Artist use audioTitle (23/800) + audioByline (16/600), 2px gap, centred row, and 56px minHeight (no 96px dead zone).
  assert.equal(frameSpec.audio.titleSlot.phone, 56);
  const titleText = tree.find(node => node.type === 'Text' && node.props.children?.[0] === 'Hardest To Love');
  const artistText = tree.find(node => node.type === 'Text' && node.props.children?.[0] === 'The Weeknd');
  assert.ok(titleText && artistText);
  assert.equal(flat(titleText.props.style).fontSize, theme.type.audioTitle.fontSize);
  assert.equal(flat(titleText.props.style).fontFamily, theme.type.audioTitle.fontFamily);
  assert.equal(flat(titleText.props.style).includeFontPadding, false);
  assert.equal(flat(artistText.props.style).fontSize, theme.type.audioByline.fontSize);
  assert.equal(flat(artistText.props.style).includeFontPadding, false);
  const wordsRow = tree.find(node => node.type === 'View' && flat(node.props.style).minHeight === 56 && flat(node.props.style).flexDirection === 'row');
  assert.ok(wordsRow, 'words row uses compact 56px minHeight');
  assert.equal(flat(wordsRow.props.style).alignItems, 'center', 'heart centres vertically with title and artist');
  const wordsColumn = wordsRow.props.children[0];
  assert.equal(flat(wordsColumn.props.style).gap, 2, 'tight 2px gap between title and artist');
});

test('closing TV Lyrics returns focus to its opener without starting at Play again', async () => {
  const host = hooks();
  const {useTVAudioPlayer} = await screenModule(new URL('../src-next/pages/shared/player/useTVAudioPlayer.ts', import.meta.url), {
    react: {...host.react, useId: () => 'now-playing', useLayoutEffect: () => {}},
    '../../../../../../packages/player-core/src': {sameFence: (left: unknown, right: unknown) => left === right},
    '../../../kit/focus': {}, '../../../kit/dock/model': {playbackPosition: () => 12, seekBounds: () => undefined},
    '../../../shell/model': {shellLayout: () => ({})},
    '../../../platform/playback/equalizer': {nativeEqualizer: {getSnapshot: () => ({supported: false})}},
    '../../../platform/overlay-keys': {}, '../../../kit/player/ListeningSongActions': {},
    './useNowPlayingQueue': {nowPlayingSource: () => undefined},
    './useTVQueuePolicy': {useTVQueuePolicy: () => ({})},
    '../../../tv/layout/TVPageMotion': {useTVPageMotion: () => ({open: true, ready: true})}, '../../../kit/navigation/back': {},
  });
  let fence = {};
  const view = () => host.render(() => useTVAudioPlayer({lyrics: 'lyrics',
    occupant: {playback: {fence}, presentation: {identity: {subtitle: []}, capabilities: {}}}}));
  const opening = view();
  assert.equal(opening.startFocus, undefined);
  opening.setPanel('lyrics');
  const lyrics = view();
  assert.equal(lyrics.startFocus, undefined);
  assert.equal(lyrics.close(), true);
  assert.equal(view().startFocus, 'lyrics');
  fence = {};
  assert.equal(view().startFocus, undefined);
});
