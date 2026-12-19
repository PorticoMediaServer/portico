// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {feedbackSpec, tvAccountSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src/index';
import {createTheme, nativeType} from '../src-next/kit/theme.ts';
import * as controlModel from '../src-next/kit/controls/control-model.ts';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const react = {...React, default: React};
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const flatten = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style ?? {};
const native = {
  View: 'View', Text: 'Text', Pressable: 'Pressable', ScrollView: 'ScrollView', FlatList: 'FlatList',
  Platform: {OS: 'ios'},
  useWindowDimensions: () => ({width: 1920, height: 1080}),
  StyleSheet: {flatten, create: (value: any) => value, absoluteFill: {position: 'absolute', inset: 0}},
};

/** Assert a row's text/body slot shrinks cleanly without flex: 1 / flexBasis: 0 collapse in centered parents. */
function assertNoFlexBasisZeroCollapse(style: any, label: string) {
  const flat = flatten(style);
  assert.equal(flat.flex, undefined, `${label} must not set flex: 1 (expands to flexBasis: 0 in Yoga)`);
  assert.notEqual(flat.flexBasis, 0, `${label} must not set flexBasis: 0`);
  assert.equal(flat.flexShrink, 1, `${label} must set flexShrink: 1 so long text wraps`);
  assert.equal(flat.minWidth, 0, `${label} must set minWidth: 0 so text can shrink below intrinsic width`);
}

for (const mode of [{label: 'tv', isTV: true, width: 1920}, {label: 'phone', isTV: false, width: 390}] as const) {
  test(`FormError placement="block" (${mode.label}) uses flexShrink: 1 without flex: 1 collapse and caps width at 100%`, async () => {
    const theme = createTheme({isTV: mode.isTV, width: mode.width});
    const {FormError} = await screenModule(new URL('../src-next/kit/controls/FormError.tsx', import.meta.url), {
      react, 'react-native': native, '@portico/design': {feedbackSpec},
      '../Icon': {Icon: 'Icon'}, '../theme': {useTheme: () => theme}, './control-model': controlModel,
    });
    let tree: any;
    const host = createFabricHookHost(() => {
      tree = FormError({placement: 'block', testID: 'pin-error', children: "That PIN didn't match."});
    });
    await act(() => host.mount());
    try {
      assert.equal(tree.type, 'View');
      assert.equal(tree.props.accessibilityRole, 'alert');
      const boxStyle = flatten(tree.props.style);
      assert.equal(boxStyle.flexDirection, 'row');
      assert.equal(boxStyle.alignItems, 'center');
      assert.equal(boxStyle.maxWidth, '100%');
      assert.equal(boxStyle.alignSelf, 'stretch');

      const text = nodes(tree).find(node => node.type === 'Text');
      assert.ok(text, 'FormError block renders a Text node');
      assert.equal(text.props.children, "That PIN didn't match.");
      const textStyle = flatten(text.props.style);
      assertNoFlexBasisZeroCollapse(textStyle, `FormError block Text (${mode.label})`);
      assert.equal(textStyle.flexGrow, undefined, 'FormError block Text does not need flexGrow');
    } finally {
      await host.unmount();
    }
  });
}

test('FormError field and inline placements continue to render alert Text without block wrapper', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {FormError} = await screenModule(new URL('../src-next/kit/controls/FormError.tsx', import.meta.url), {
    react, 'react-native': native, '@portico/design': {feedbackSpec},
    '../Icon': {Icon: 'Icon'}, '../theme': {useTheme: () => theme}, './control-model': controlModel,
  });
  let fieldTree: any, inlineTree: any;
  const host = createFabricHookHost(() => {
    fieldTree = FormError({placement: 'field', children: 'Required'});
    inlineTree = FormError({placement: 'inline', children: 'Invalid'});
  });
  await act(() => host.mount());
  try {
    assert.equal(fieldTree.type, 'Text');
    assert.equal(fieldTree.props.accessibilityRole, 'alert');
    assert.equal(typeof flatten(fieldTree.props.style).marginTop, 'number');
    assert.equal(inlineTree.type, 'Text');
    assert.equal(flatten(inlineTree.props.style).marginTop, undefined);
  } finally {
    await host.unmount();
  }
});

test('WaitingNotice avoids flex: 1 collapse on its message Text and caps box width', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {WaitingNotice} = await screenModule(new URL('../src-next/kit/shell/Diagnostics.tsx', import.meta.url), {
    react, 'react-native': native,
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Path: 'Path', Stop: 'Stop', Circle: 'Circle'},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../artwork/Profiles': {ProfileFace: 'ProfileFace'},
    '../Icon': {Icon: 'Icon'}, '../theme': {useTheme: () => theme},
    '../focus/registry': {focusTestID: (...parts: string[]) => parts.join(':')},
    './visual': {alpha: (color: string, value: number) => `${color}:${value}`, shellType: (size: number) => ({fontSize: size})},
    './AccountShell': {FactParts: 'FactParts'},
    './authority': {serverRoleKey: () => 'role'},
  });
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = WaitingNotice({message: 'Waiting for approval', action: {label: 'Approve', onPress() {}}});
  });
  await act(() => host.mount());
  try {
    const boxStyle = flatten(tree.props.style);
    assert.equal(boxStyle.flexDirection, 'row');
    assert.equal(boxStyle.maxWidth, '100%');
    const messageText = nodes(tree).find(node => node.type === 'Text' && node.props.children === 'Waiting for approval');
    assert.ok(messageText);
    assertNoFlexBasisZeroCollapse(messageText.props.style, 'WaitingNotice Text');
    assert.equal(flatten(messageText.props.style).flexGrow, 1);
    const action = nodes(tree).find(node => node.type === 'Focusable');
    assert.equal(flatten(action.props.style).flexShrink, 0);
  } finally {
    await host.unmount();
  }
});

test('TVAccountNotice avoids flex: 1 collapse on its message Text and caps box width', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const {TVAccountNotice} = await screenModule(new URL('../src-next/kit/accounts/TVNoServerParts.tsx', import.meta.url), {
    react, 'react-native': native, '@portico/design': {tvAccountSpec},
    'react-native-qrcode-svg': {default: 'QRCode'},
    '../controls': {Focusable: 'Focusable'}, '../focus': {FocusRegion: 'FocusRegion'},
    '../Icon': {Icon: 'Icon'}, '../states': {CountdownRing: 'CountdownRing'},
    '../shell/visual': {alpha: (color: string, value: number) => `${color}:${value}`},
    '../theme': {useTheme: () => theme},
    '../../shell/model': {shellLayout: () => ({left: 0, top: 0, width: 1920, height: 1080, scale: 1})},
  });
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = TVAccountNotice({title: 'Access removed', body: 'Ask the owner for a new invitation.'});
  });
  await act(() => host.mount());
  try {
    const boxStyle = flatten(tree.props.style);
    assert.equal(boxStyle.flexDirection, 'row');
    assert.equal(boxStyle.maxWidth, '100%');
    const text = tree.props.children.find((child: any) => child?.type === 'Text');
    assert.ok(text);
    assertNoFlexBasisZeroCollapse(text.props.style, 'TVAccountNotice Text');
    assert.equal(flatten(text.props.style).flexGrow, 1);
  } finally {
    await host.unmount();
  }
});

test('LibraryScanningNote avoids flex: 1 collapse on its message Text and caps box width', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {LibraryScanningNote} = await screenModule(new URL('../src-next/kit/settings/LibraryParts.tsx', import.meta.url), {
    react, 'react-native': native,
    '../artwork': {CoverFan: 'CoverFan'}, '../controls': {Focusable: 'Focusable', TextField: 'TextField'},
    '../frames/metrics': {useFrameMetrics: () => ({gutter: 20, cardInset: 16, cardRadius: 14, cardPadding: 14, headingGap: 8})},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (color: string, value: number) => `${color}:${value}`},
    '../states': {SkeletonBlock: 'SkeletonBlock'}, '../theme': {useTheme: () => theme},
  });
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = LibraryScanningNote({text: 'Scanning library folders.', action: React.createElement('Button', null, 'Open')});
  });
  await act(() => host.mount());
  try {
    assert.equal(flatten(tree.props.style).maxWidth, '100%');
    const text = nodes(tree).find(node => node.type === 'Text' && node.props.children === 'Scanning library folders.');
    assert.ok(text);
    assertNoFlexBasisZeroCollapse(text.props.style, 'LibraryScanningNote Text');
  } finally {
    await host.unmount();
  }
});

test('OtherProfileDownloads avoids flex: 1 collapse on its info Text and caps box width', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {OtherProfileDownloads} = await screenModule(new URL('../src-next/kit/saved/DownloadInventory.tsx', import.meta.url), {
    react, 'react-native': native,
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0})},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../artwork': {Artwork: 'Artwork'}, '../controls': {Chip: 'Chip', Focusable: 'Focusable', Switch: 'Switch'},
    '../cards/primitives': {CardFrame: 'CardFrame'}, '../overlays': {BottomSheet: 'BottomSheet', Menu: 'Menu'},
    '../Icon': {Icon: 'Icon'}, '../browse/presentation': {alpha: (color: string, value: number) => `${color}:${value}`},
    '../theme': {useTheme: () => theme},
    '../../screens/downloads/presentation': {downloadEntryIdentity: () => ({}), downloadRequestLines: () => ({}), downloadRowText: () => ({}), downloadTransferProgress: () => ({})},
    '../../screens/downloads/useDownloadArtwork': {useDownloadArtwork: () => undefined},
    '../../screens/downloads/useReadingFacts': {useReadingFacts: () => undefined},
    '../../screens/downloads/inventory': {downloadWindow: () => ({start: 0, end: 0})},
  });
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = OtherProfileDownloads({
      size: 1024 * 1024, pending: false, openRemoveOthers() {},
      copy: {otherProfiles: 'downloads.otherProfiles'} as any,
    });
  });
  await act(() => host.mount());
  try {
    const boxStyle = flatten(tree.props.style);
    assert.equal(boxStyle.flexDirection, 'row');
    assert.equal(boxStyle.maxWidth, '100%');
    const text = nodes(tree).find(node => node.type === 'Text');
    assert.ok(text);
    assertNoFlexBasisZeroCollapse(text.props.style, 'OtherProfileDownloads Text');
    assert.equal(flatten(text.props.style).flexGrow, 1);
  } finally {
    await host.unmount();
  }
});

test('ActionNotice caps width at 100% and shrinks its text column with minWidth: 0', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {ActionNotice} = await screenModule(new URL('../src-next/kit/states/ActionNotice.tsx', import.meta.url), {
    react, 'react-native': native,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../../../../../packages/client-core/src/user-action': {actionNotice: () => ({message: 'error.unavailable', retryable: true, retryAfterMs: 0})},
    '../controls/Button': {Button: 'Button'}, '../Icon': {Icon: 'Icon'},
    '../overlays/surface': {alpha: (color: string, value: number) => `${color}:${value}`},
    '../theme': {useTheme: () => theme, nativeType},
  });
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = ActionNotice({
      snapshot: {phase: 'failed'} as any,
      action: {retry() {}},
      title: 'Could not save',
      body: 'Try again in a moment.',
    });
  });
  await act(() => host.mount());
  try {
    const boxStyle = flatten(tree.props.style);
    assert.equal(boxStyle.flexDirection, 'row');
    assert.equal(boxStyle.maxWidth, '100%');
    const copyColumn = tree.props.children[1];
    assertNoFlexBasisZeroCollapse(copyColumn.props.style, 'ActionNotice copy column');
  } finally {
    await host.unmount();
  }
});

test('DeleteMediaDialog warning boxes use flexShrink: 1 without flex: 1 collapse and cap box width', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {DeleteMediaDialog} = await screenModule(new URL('../src-next/kit/selection/DeleteMediaDialog.tsx', import.meta.url), {
    react, 'react-native': native,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../controls/Button': {Button: 'Button'}, '../controls/TextField': {TextField: 'TextField'},
    '../Icon': {Icon: 'Icon'}, '../theme': {useTheme: () => theme},
    './copy': {selectionText: (key: string) => key},
    './focus-ids': {selectionControlID: (...parts: string[]) => parts.join(':')},
    './presentation': {deleteSelectionGate: () => ({allowed: false, reason: 'blocked'})},
    './surface': {selectionFooterProps: () => ({}), SelectionSurface: 'SelectionSurface', SelectionText: 'SelectionText'},
    './QueryDeleteMediaDialog': {NativeQueryDeleteMediaDialog: 'NativeQueryDeleteMediaDialog'},
  });
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = DeleteMediaDialog({
      open: true, owner: true, selectionCount: 1, confirmation: '', removeFiles: true,
      preview: {refusal: 'This library does not allow deletion.', targets: [], totalFiles: 0, totalBytesText: '0 B', confirmationKind: 'count', confirmation: '1', blocked: []} as any,
      onOpenChange() {}, onConfirmationChange() {}, onDelete() {},
    } as any);
  });
  await act(() => host.mount());
  try {
    const warning = nodes(tree).find(node => node.props?.accessibilityLiveRegion === 'polite');
    assert.ok(warning);
    assert.equal(flatten(warning.props.style).maxWidth, '100%');
    const text = nodes(warning).find(node => node.type === 'SelectionText');
    assert.ok(text);
    assertNoFlexBasisZeroCollapse(text.props.style, 'DeleteMediaDialog restricted warning text');
  } finally {
    await host.unmount();
  }
});
