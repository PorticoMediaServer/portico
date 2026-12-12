import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {motion, reducedMotion} from '@design';
import {defaultI18n} from '@i18n';
import {PROFILE_ART} from '@core/profile-management.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {all, createRenderer, tree} from './helpers/interaction-harness.mjs';
import {restoreFocus, trapFocusTab} from '../src/kit/overlays/focus-trap.ts';
import {watchShortcutTarget} from '../src/screens/watch/model.ts';
import {handleGuideGridKeyDown} from '../src/screens/live/GuideScreen.tsx';

const css = {default: new Proxy({}, {get: (_target, key) => String(key)})};
const src = (relative: string) => readFileSync(new URL(`../src/${relative}`, import.meta.url), 'utf8');

class FakeNode {
  isConnected = true;
  focused = 0;
  disabled = false;
  hidden = false;
  inert = false;
  tabIndex = 0;
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  ownerDocument: FakeDoc | null = null;
  tagName: string;
  dataset: Record<string, string> = {};
  visible = true;
  constructor(tagName = 'button', attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) { node.parentElement = this; node.ownerDocument = this.ownerDocument; this.children.push(node); }
    return this;
  }
  focus() {
    this.focused++;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  hasAttribute(name: string) { return this.attrs.has(name) || (name === 'tabindex' && this.tabIndex === -1); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  getClientRects() { return this.visible ? [{width: 24, height: 24}] : []; }
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some(child => child.contains(other));
  }
  matches(selector: string): boolean {
    const parts = selector.split(',').map(part => part.trim()).filter(Boolean);
    return parts.some(part => {
      if (part === ':disabled') return this.disabled;
      if (part === '[aria-disabled="true"]') return this.attrs.get('aria-disabled') === 'true';
      if (part === '[inert]') return this.inert;
      if (part === '[hidden]') return this.hidden;
      if (part === '[aria-hidden="true"]') return this.attrs.get('aria-hidden') === 'true';
      if (part === '[role="alertdialog"]') return this.attrs.get('role') === 'alertdialog';
      if (part === '[role="dialog"]') return this.attrs.get('role') === 'dialog';
      if (part === '[role="menu"]') return this.attrs.get('role') === 'menu';
      if (part === '[role="menuitem"]:not(:disabled)') return this.attrs.get('role') === 'menuitem' && !this.disabled;
      if (part === '[role="option"]') return this.attrs.get('role') === 'option';
      if (part === '[role="radio"]') return this.attrs.get('role') === 'radio';
      if (part === '[data-mini-row]') return 'miniRow' in this.dataset || this.attrs.has('data-mini-row');
      if (part === 'button') return this.tagName === 'BUTTON';
      if (part === 'button[data-kind]') return this.tagName === 'BUTTON' && this.attrs.has('data-kind');
      if (part === 'button:not([disabled])') return this.tagName === 'BUTTON' && !this.disabled;
      if (part === '[href]') return this.attrs.has('href');
      if (part === 'input:not([disabled])') return this.tagName === 'INPUT' && !this.disabled;
      if (part === 'select:not([disabled])') return this.tagName === 'SELECT' && !this.disabled;
      if (part === 'textarea:not([disabled])') return this.tagName === 'TEXTAREA' && !this.disabled;
      if (part === '[tabindex]:not([tabindex="-1"])') return this.attrs.has('tabindex') && this.attrs.get('tabindex') !== '-1';
      if (part === 'main[tabindex="-1"]' || part === 'main') return this.tagName === 'MAIN';
      if (part === 'input' || part === 'textarea' || part === 'select') return this.tagName === part.toUpperCase();
      return false;
    });
  }
  closest(selector: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const hits: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (child.matches(selector)) hits.push(child);
        walk(child);
      }
    };
    walk(this);
    return hits;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function asElement(node: FakeNode) {
  return {
    focus: () => node.focus(),
    querySelector: (s: string) => node.querySelector(s),
    querySelectorAll: (s: string) => node.querySelectorAll(s),
    contains: (o: unknown) => node.contains(o),
    closest: (s: string) => node.closest(s),
    matches: (s: string) => node.matches(s),
    getClientRects: () => node.getClientRects(),
    hasAttribute: (n: string) => node.hasAttribute(n),
    getAttribute: (n: string) => node.getAttribute(n),
    get isConnected() { return node.isConnected; },
    get ownerDocument() { return node.ownerDocument; },
  };
}

class FakeDoc {
  body = new FakeNode('body');
  documentElement = new FakeNode('html');
  activeElement: FakeNode | null = this.body;
  visibilityState = 'visible';
  listeners = new Map<string, Set<(event: unknown) => void>>();
  constructor() {
    this.body.ownerDocument = this;
    this.documentElement.ownerDocument = this;
    this.documentElement.append(this.body);
  }
  querySelectorAll(selector: string) { return this.documentElement.querySelectorAll(selector); }
  querySelector(selector: string) { return this.documentElement.querySelector(selector); }
  addEventListener(type: string, fn: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) { this.listeners.get(type)?.delete(fn); }
  dispatch(type: string, event: unknown) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event); }
}

function keyEvent(key: string, extra: Record<string, unknown> = {}) {
  let prevented = false, stopped = false;
  return {
    key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, repeat: false,
    preventDefault() { prevented = true; this.defaultPrevented = true; },
    stopPropagation() { stopped = true; },
    get prevented() { return prevented; },
    get stopped() { return stopped; },
    ...extra,
  };
}

test('focus-trap: trapFocusTab wraps forward/backward across focusables and recovers outside focus', () => {
  const doc = new FakeDoc();
  const dialog = new FakeNode('div', {role: 'dialog'});
  const first = new FakeNode('button');
  const link = new FakeNode('a', {href: '#settings'});
  const disabledBtn = new FakeNode('button'); disabledBtn.disabled = true;
  const hiddenBtn = new FakeNode('button'); hiddenBtn.visible = false;
  const last = new FakeNode('input');
  dialog.ownerDocument = doc;
  dialog.append(first, link, disabledBtn, hiddenBtn, last);
  doc.body.append(dialog);

  // Last -> Tab wraps to first
  doc.activeElement = last;
  const forwardWrap = keyEvent('Tab');
  assert.equal(trapFocusTab(forwardWrap as never, dialog as unknown as HTMLElement), true);
  assert.equal(forwardWrap.prevented, true);
  assert.equal(doc.activeElement, first);

  // First -> Shift+Tab wraps to last
  const backWrap = keyEvent('Tab', {shiftKey: true});
  assert.equal(trapFocusTab(backWrap as never, dialog as unknown as HTMLElement), true);
  assert.equal(backWrap.prevented, true);
  assert.equal(doc.activeElement, last);

  // Middle element -> Tab does not intercept
  doc.activeElement = link;
  const middle = keyEvent('Tab');
  assert.equal(trapFocusTab(middle as never, dialog as unknown as HTMLElement), false);
  assert.equal(middle.prevented, false);

  // Outside focus -> pulls into dialog
  doc.activeElement = doc.body;
  const outside = keyEvent('Tab');
  assert.equal(trapFocusTab(outside as never, dialog as unknown as HTMLElement), true);
  assert.equal(doc.activeElement, first);

  // Modifier keys and defaultPrevented are ignored
  doc.activeElement = last;
  assert.equal(trapFocusTab(keyEvent('Tab', {ctrlKey: true}) as never, dialog as unknown as HTMLElement), false);
  assert.equal(trapFocusTab(keyEvent('Tab', {defaultPrevented: true}) as never, dialog as unknown as HTMLElement), false);

  // Empty container focuses container itself
  const empty = new FakeNode('div'); empty.ownerDocument = doc;
  const emptyTab = keyEvent('Tab');
  assert.equal(trapFocusTab(emptyTab as never, empty as unknown as HTMLElement), true);
  assert.equal(emptyTab.prevented, true);
  assert.equal(empty.focused, 1);
});

test('focus-trap: restoreFocus returns to valid opener and falls back to <main> when opener disappears', () => {
  const doc = new FakeDoc();
  const main = new FakeNode('main'); main.ownerDocument = doc;
  const opener = new FakeNode('button'); opener.ownerDocument = doc;
  const other = new FakeNode('button'); other.ownerDocument = doc;
  doc.body.append(main, opener, other);

  // Connected visible opener receives focus
  doc.activeElement = doc.body;
  assert.equal(restoreFocus(opener as unknown as HTMLElement, doc as unknown as Document), true);
  assert.equal(doc.activeElement, opener);

  // Disconnected opener falls back to <main> when focus dropped to body
  opener.isConnected = false;
  doc.activeElement = doc.body;
  assert.equal(restoreFocus(opener as unknown as HTMLElement, doc as unknown as Document), true);
  assert.equal(doc.activeElement, main);
  assert.equal(main.tabIndex, -1);

  // Disabled opener does NOT steal focus when focus already moved to a valid non-body control
  opener.isConnected = true; opener.disabled = true;
  doc.activeElement = other;
  assert.equal(restoreFocus(opener as unknown as HTMLElement, doc as unknown as Document), false);
  assert.equal(doc.activeElement, other);
});

test('overlays: useSurfaceFocus restores to <main> on missing opener and re-focuses on reopen during exit presence', async () => {
  const h = createRenderer();
  const doc = new FakeDoc();
  const main = new FakeNode('main'); main.ownerDocument = doc;
  const opener = new FakeNode('button'); opener.ownerDocument = doc;
  const content = new FakeNode('div'); content.ownerDocument = doc;
  const innerBtn = new FakeNode('button'); innerBtn.ownerDocument = doc;
  content.append(innerBtn);
  doc.body.append(main, opener, content);

  const oldDoc = globalThis.document, oldHtml = globalThis.HTMLElement;
  globalThis.document = doc as unknown as Document;
  globalThis.HTMLElement = FakeNode as unknown as typeof HTMLElement;
  try {
    const shared = await componentModule(new URL('../src/kit/overlays/shared.ts', import.meta.url), {
      react: h.react,
      '@design': {easings: {out: 'ease-out', in: 'ease-in'}, motion, reducedMotion},
      '../layout/list-focus-return': {useListFocusReturn: () => null},
      './focus-trap': await import('../src/kit/overlays/focus-trap.ts'),
    });
    // Cycle 1: open -> close (onCloseAutoFocus) while opener disconnected -> falls back to <main>
    doc.activeElement = opener;
    let isOpen = true;
    let surface: {contentRef: (el: unknown) => void; onCloseAutoFocus: (ev: {target: unknown; preventDefault(): void}) => void} | undefined;
    const renderHook = () => {
      surface = shared.useSurfaceFocus(isOpen, undefined, undefined);
      return null;
    };
    h.render(renderHook);
    surface!.contentRef(content);
    // Second render so `opening` state is populated for onCloseAutoFocus
    h.render(renderHook);
    opener.isConnected = false;
    doc.activeElement = doc.body;
    isOpen = false;
    h.render(renderHook);
    surface!.onCloseAutoFocus({target: content, preventDefault() {}});
    assert.equal(doc.activeElement, main, 'falls back to <main> when opener was removed');

    // Cycle 2: reopen while content is still mounted (forceMount exit window) -> moves focus inside content
    isOpen = true;
    h.render(renderHook);
    assert.equal(doc.activeElement, innerBtn, 're-focuses inside surface when reopened during exit');
    h.dispose();
  } finally {
    globalThis.document = oldDoc;
    globalThis.HTMLElement = oldHtml;
  }
});

test('overlays: BottomSheet uses reducedMotion.durationMs instead of 520ms exit hold when reduced motion is active', async () => {
  const durations: number[] = [];
  let reducedState = true;
  const h = createRenderer();
  const reactWithId = {...h.react, useId: () => 'sheet-id', default: {...h.react, useId: () => 'sheet-id'}};
  const mod = await componentModule(new URL('../src/kit/overlays/BottomSheet.tsx', import.meta.url), {
    react: reactWithId,
    'radix-ui': {Dialog: {Root: 'Root', Portal: 'Portal', Overlay: 'Overlay', Content: 'Content', Title: 'Title', Description: 'Description'}},
    '@design': {springs: {sheet: {damping: 28, stiffness: 300, mass: 1}}, reducedMotion: {durationMs: 160}},
    '@i18n': {defaultI18n},
    '../controls/Button': {Button: 'Button'},
    './portal-target': {useOverlayPortalTarget: () => undefined},
    './model': await import('../src/kit/overlays/model.ts'),
    './shared': {
      classes: (...v: unknown[]) => v.filter(Boolean).join(' '),
      useDismissReason: () => ({current: 'action'}),
      useOverlayKeys: () => {},
      useReducedMotion: () => reducedState,
      usePresence: (_open: boolean, ms: number) => { durations.push(ms); return true; },
      useSurfaceFocus: () => ({suppressRestore: {current: false}, contentRef: () => {}, onOpenAutoFocus() {}, onCloseAutoFocus() {}}),
      isPermittedOutsideOverlay: () => false,
    },
    './overlays.module.css': css,
  });
  const oldWin = globalThis.window;
  globalThis.window = {innerHeight: 800, addEventListener() {}, removeEventListener() {}} as unknown as Window & typeof globalThis;
  try {
    h.render(() => mod.BottomSheet({open: true, onOpenChange() {}, title: 'Options', children: 'body'}));
    assert.equal(durations.at(-1), 160, 'reduced motion uses reducedMotion.durationMs');
    reducedState = false;
    h.render(() => mod.BottomSheet({open: true, onOpenChange() {}, title: 'Options', children: 'body'}));
    assert.equal(durations.at(-1), 520, 'full motion retains spring exit hold');
    h.dispose();
  } finally {
    globalThis.window = oldWin;
  }
});

test('overlays: PlayerEpisodes, WatchChaptersDrawer, and PlayerOptions enforce modal Tab trap, Escape isolation, and focus restore', async () => {
  const doc = new FakeDoc();
  const main = new FakeNode('main'); main.ownerDocument = doc;
  const trigger = new FakeNode('button'); trigger.ownerDocument = doc;
  const drawerEl = new FakeNode('div'); drawerEl.ownerDocument = doc;
  const b1 = new FakeNode('button'); b1.ownerDocument = doc;
  const b2 = new FakeNode('button'); b2.ownerDocument = doc;
  drawerEl.append(b1, b2);
  doc.body.append(main, trigger, drawerEl);

  const oldDoc = globalThis.document, oldHtml = globalThis.HTMLElement;
  globalThis.document = doc as unknown as Document;
  globalThis.HTMLElement = FakeNode as unknown as typeof HTMLElement;
  try {
    // PlayerEpisodes
    const h1 = createRenderer({element: asElement(drawerEl)});
    const epMod = await componentModule(new URL('../src/kit/player/PlayerEpisodes.tsx', import.meta.url), {
      react: h1.react, '@i18n': {defaultI18n},
      '../artwork': {Artwork: 'Artwork'}, '../Icon': {Icon: 'Icon'}, '../controls': {Chip: 'Chip'},
      '../overlays': {Menu: 'Menu'}, '../overlays/focus-trap': await import('../src/kit/overlays/focus-trap.ts'),
      './parts': {PlayerControl: 'PlayerControl'}, './episodes.module.css': css,
    });
    let closed = 0;
    const epTree = tree(h1.render(() => epMod.PlayerEpisodes({
      episodes: {seasons: [{id: 's1', number: 1, title: 'S1'}, {id: 's2', number: 2, title: 'S2'}], seasonId: 's1', rows: [{itemId: 'e1', title: 'Pilot', playing: true}]},
      context: {panel: 'episodes', snapshot: {} as never, layout: 'desktop', phoneTop: 0, close: () => { closed++; }, show() {}, returnFocusRef: {current: trigger as unknown as HTMLButtonElement}},
      artwork: () => undefined, onPlay() {}, onSeason() {}, reportError() {},
    })));
    const epDialog = epTree.find((n: any) => n.props?.role === 'dialog')!;
    assert.equal(epDialog.props['aria-modal'], 'true');
    // Season Menu consumed Escape (defaultPrevented = true) -> drawer must NOT close
    const menuEsc = keyEvent('Escape', {defaultPrevented: true});
    epDialog.props.onKeyDown(menuEsc);
    assert.equal(closed, 0, 'child Menu Escape must not double-dismiss Episodes drawer');
    // Unhandled Escape closes drawer with stopPropagation
    const ownEsc = keyEvent('Escape');
    epDialog.props.onKeyDown(ownEsc);
    assert.equal(closed, 1);
    assert.equal(ownEsc.stopped, true);
    // Tab wraps inside drawer
    doc.activeElement = b2;
    const tab = keyEvent('Tab');
    epDialog.props.onKeyDown(tab);
    assert.equal(tab.prevented, true);
    assert.equal(doc.activeElement, b1);
    // Unmount restores focus to trigger
    h1.dispose();
    assert.equal(doc.activeElement, trigger);

    // WatchChaptersDrawer
    const h2 = createRenderer({element: asElement(drawerEl)});
    const chMod = await componentModule(new URL('../src/screens/watch/ChaptersDrawer.tsx', import.meta.url), {
      react: h2.react, '@i18n': {defaultI18n},
      '../../kit/overlays/focus-trap': await import('../src/kit/overlays/focus-trap.ts'),
      '../../kit/player': {PlayerControl: 'PlayerControl'}, './model': {watchClock: () => '0:00'},
      '../../kit/player/episodes.module.css': css,
    });
    let chClosed = 0;
    doc.activeElement = b1;
    const chTree = tree(h2.render(() => chMod.WatchChaptersDrawer({
      chapters: [{id: 'c1', index: 1, title: 'Opening', startSeconds: 0, endSeconds: 60, current: true}],
      onSeek() {}, onClose: () => { chClosed++; }, returnFocusRef: {current: trigger as unknown as HTMLElement},
    })));
    const chDialog = chTree.find((n: any) => n.props?.role === 'dialog')!;
    assert.equal(chDialog.props['aria-modal'], 'true');
    chDialog.props.onKeyDown(keyEvent('Escape', {defaultPrevented: true}));
    assert.equal(chClosed, 0);
    chDialog.props.onKeyDown(keyEvent('Escape'));
    assert.equal(chClosed, 1);
    doc.activeElement = b2;
    chDialog.props.onKeyDown(keyEvent('Tab'));
    assert.equal(doc.activeElement, b1);
    h2.dispose();
    assert.equal(doc.activeElement, trigger);

    // PlayerOptions desktop: Escape handled on outer <section role="dialog"> (covers sibling .note link) and ignores defaultPrevented (Sleep Timer Menu)
    const h3 = createRenderer({element: asElement(drawerEl)});
    const optMod = await componentModule(new URL('../src/kit/player/PlayerOptions.tsx', import.meta.url), {
      react: h3.react,
      '../controls': {Segmented: 'Segmented', Switch: 'Switch'},
      '../media': {TrackChoices: 'TrackChoices'},
      '../Icon': {Icon: 'Icon'},
      '../overlays': {BottomSheet: 'BottomSheet', Dialog: 'Dialog', Menu: 'Menu'},
      '../overlays/focus-trap': await import('../src/kit/overlays/focus-trap.ts'),
      './panel-types': await import('../src/kit/player/panel-types.ts'),
      './options.module.css': css,
    });
    let optClosed = 0;
    const optTree = tree(h3.render(() => optMod.PlayerOptions({
      model: {
        isCurrent: () => true, subtitles: [], audio: [], quality: [], speed: [],
        subtitleAdditions: [], qualityNotes: [], audioNotes: [],
        selectSubtitle: async () => {}, selectAudio: async () => {}, selectQuality: async () => {}, selectSpeed: async () => {},
      },
      context: {panel: 'options', snapshot: {queueView: null, options: null, presentation: null} as never, layout: 'desktop', phoneTop: 0, close: () => { optClosed++; }, show() {}, returnFocusRef: {current: trigger as unknown as HTMLButtonElement}},
      i18n: defaultI18n, reportError() {}, openSettings() {},
    })));
    const optDialog = optTree.find((n: any) => n.type === 'section' && n.props?.role === 'dialog')!;
    assert.ok(typeof optDialog.props.onKeyDown === 'function', 'Escape handler sits on outer <section role="dialog"> covering .note link');
    optDialog.props.onKeyDown(keyEvent('Escape', {defaultPrevented: true}));
    assert.equal(optClosed, 0, 'child Sleep Timer Menu Escape must not double-dismiss PlayerOptions');
    const optEsc = keyEvent('Escape');
    optDialog.props.onKeyDown(optEsc);
    assert.equal(optClosed, 1);
    assert.equal(optEsc.stopped, true);
    h3.dispose();
  } finally {
    globalThis.document = oldDoc;
    globalThis.HTMLElement = oldHtml;
  }
});

test('overlays: PlayerLive mini-guide wires aria-controls, aria-current, Home/End, and document Escape isolation', async () => {
  const doc = new FakeDoc();
  const guideEl = new FakeNode('aside'); guideEl.ownerDocument = doc;
  const r1 = new FakeNode('button', {'data-mini-row': ''}); r1.ownerDocument = doc;
  const r2 = new FakeNode('button', {'data-mini-row': ''}); r2.ownerDocument = doc;
  const r3 = new FakeNode('button', {'data-mini-row': ''}); r3.ownerDocument = doc;
  guideEl.append(r1, r2, r3);
  doc.body.append(guideEl);

  const oldDoc = globalThis.document, oldEl = globalThis.Element;
  globalThis.document = doc as unknown as Document;
  globalThis.Element = FakeNode as unknown as typeof Element;
  try {
    const h = createRenderer({element: asElement(guideEl)});
    const mod = await componentModule(new URL('../src/kit/player/PlayerLive.tsx', import.meta.url), {
      react: h.react, '@i18n': {defaultI18n},
      '../artwork': {ChannelMark: 'ChannelMark'}, '../controls': {Button: 'Button'},
      '../overlays': {PanelPresence: ({children}: {children: unknown}) => children, useLeavingPresence: (v: unknown) => ({shown: v ?? undefined, leaving: false})},
      '../Icon': {Icon: 'Icon'}, './live-model': await import('../src/kit/player/live-model.ts'), './live.module.css': css,
    });
    const changes: boolean[] = [];
    const livePort = {
      fence: {kind: 'channel'}, isCurrent: () => true,
      channel: {id: 'c1', sourceId: 's1', kind: 'live-source', generation: 'g1', number: '4', name: 'News', favorite: false, recordAvailable: false, tuneAvailable: true},
      programme: {id: 'p1', title: 'Tonight', startMs: 0, endMs: 3_600_000},
      window: {mediaOriginMs: 0, programmeStartMs: 0, programmeEndMs: 3_600_000, seekStartMs: 0, seekEndMs: 600_000, liveEdgeMs: 600_000, positionMs: 600_000, behindSeconds: 0, atLive: true},
      miniGuide: [
        {channel: {id: 'c1', sourceId: 's1', kind: 'live-source', generation: 'g1', number: '4', name: 'News'}, programme: {id: 'p1', title: 'Tonight', startMs: 0, endMs: 3_600_000}},
        {channel: {id: 'c2', sourceId: 's1', kind: 'live-source', generation: 'g1', number: '7', name: 'Sports'}, programme: {id: 'p2', title: 'Match', startMs: 0, endMs: 3_600_000}},
      ],
      skipBackSeconds: 10, skipForwardSeconds: 30,
      tune: async () => {}, tuneTo: async () => {}, goLive: async () => {}, record: async () => {}, openFullGuide() {},
    };
    const rendered = tree(h.render(() => mod.PlayerLive({
      port: livePort, playing: true, initialMiniGuideOpen: true,
      onCollapse() {}, onStop() {}, onPlayPause() {}, onSkip() {}, onSeek() {}, onMore() {}, right: null,
      onMiniGuideOpenChange: (open: boolean) => changes.push(open), reportError() {},
    })));
    const aside = all(rendered, 'aside')[0]!;
    const guideBtn = all(rendered, 'Button').find((b: any) => b.props['aria-expanded'] === true)!;
    assert.ok(aside.props.id, 'mini-guide has id');
    assert.equal(guideBtn.props['aria-controls'], aside.props.id, 'Guide trigger references mini-guide via aria-controls');
    const miniRows = rendered.filter((n: any) => n.props?.['data-mini-row']);
    assert.equal(miniRows[0]!.props['aria-current'], 'true');
    assert.equal(miniRows[1]!.props['aria-current'], undefined);
    const moreBtn = rendered.find((n: any) => n.type === 'button' && n.props?.['aria-label'] === defaultI18n.t('player.more'))!;
    assert.equal(moreBtn.props['aria-haspopup'], 'menu');

    // Home / End keys navigate mini-guide rows
    doc.activeElement = r2;
    aside.props.onKeyDown(keyEvent('Home'));
    assert.equal(doc.activeElement, r1);
    aside.props.onKeyDown(keyEvent('End'));
    assert.equal(doc.activeElement, r3);

    // Document-level Escape closes mini-guide even if focus is outside <aside> (e.g., on guideTrigger)
    const docEsc = keyEvent('Escape', {target: doc.body});
    doc.dispatch('keydown', docEsc);
    assert.equal(docEsc.prevented, true);
    assert.equal(docEsc.stopped, true);
    assert.deepEqual(changes, [false]);
    h.dispose();
  } finally {
    globalThis.document = oldDoc;
    globalThis.Element = oldEl;
  }
});

test('overlays: WatchStartFailure and WatchStartTimedOut enforce aria-modal, Tab trap, Escape isolation, and focus restore', async () => {
  const doc = new FakeDoc();
  const main = new FakeNode('main'); main.ownerDocument = doc;
  const opener = new FakeNode('button'); opener.ownerDocument = doc;
  const card = new FakeNode('div'); card.ownerDocument = doc;
  const retry = new FakeNode('button'); retry.ownerDocument = doc;
  const close = new FakeNode('button'); close.ownerDocument = doc;
  card.append(retry, close);
  doc.body.append(main, opener, card);

  const oldDoc = globalThis.document, oldHtml = globalThis.HTMLElement;
  globalThis.document = doc as unknown as Document;
  globalThis.HTMLElement = FakeNode as unknown as typeof HTMLElement;
  try {
    const h = createRenderer({element: asElement(card)});
    const mod = await componentModule(new URL('../src/screens/watch/StartFailure.tsx', import.meta.url), {
      react: h.react, '@i18n': {defaultI18n},
      '../../shell/fact-hooks': {useShellFacts() {}},
      '../../router': {router: {navigate: async () => {}}},
      '../../kit/overlays/focus-trap': await import('../src/kit/overlays/focus-trap.ts'),
      '../../kit/states/PlaybackFailure': {PlaybackFailure: 'PlaybackFailure'},
      './StreamLimitSessions': {WatchStreamLimitSessions: 'WatchStreamLimitSessions'},
      './start-problem.module.css': css, './failure-owner': {startFailureOwner: () => undefined},
    });
    doc.activeElement = opener;
    let closed = 0;
    const timedTree = tree(h.render(() => mod.WatchStartTimedOut({
      timedOut: {retry() {}, close() { closed++; }}, reportError() {},
    })));
    const alertDialog = timedTree.find((n: any) => n.props?.role === 'alertdialog')!;
    assert.equal(alertDialog.props['aria-modal'], 'true');
    assert.equal(doc.activeElement, retry);
    doc.activeElement = close;
    alertDialog.props.onKeyDown(keyEvent('Tab'));
    assert.equal(doc.activeElement, retry, 'Tab wraps inside WatchStartTimedOut');
    alertDialog.props.onKeyDown(keyEvent('Escape', {defaultPrevented: true}));
    assert.equal(closed, 0);
    const esc = keyEvent('Escape');
    alertDialog.props.onKeyDown(esc);
    assert.equal(closed, 1);
    assert.equal(esc.stopped, true);
    h.dispose();
    assert.equal(doc.activeElement, opener, 'WatchStartTimedOut restores focus on unmount');
  } finally {
    globalThis.document = oldDoc;
    globalThis.HTMLElement = oldHtml;
  }
});

test('escape & shortcut guards: alertdialog is treated as an active overlay across GlobalShortcuts and watchShortcutTarget', async () => {
  const doc = new FakeDoc();
  const alertEl = new FakeNode('div', {role: 'alertdialog'}); alertEl.ownerDocument = doc;
  const btn = new FakeNode('button'); btn.ownerDocument = doc;
  alertEl.append(btn);
  doc.body.append(alertEl);

  const oldEl = globalThis.Element;
  globalThis.Element = FakeNode as unknown as typeof Element;
  try {
    assert.equal(watchShortcutTarget(btn as unknown as EventTarget), true, 'watchShortcutTarget ignores events inside alertdialog');
    const h = createRenderer();
    const gsMod = await componentModule(new URL('../src/shell/GlobalShortcuts.tsx', import.meta.url), {
      react: h.react, '../kit/states': {KeyboardShortcuts: 'KeyboardShortcuts'}, '../router': {router: {navigate: async () => {}}},
    });
    const ev = {defaultPrevented: false, repeat: false, ctrlKey: false, metaKey: false, altKey: false, key: '/', target: doc.body};
    assert.equal(gsMod.globalShortcutFor(ev, doc), null, 'GlobalShortcuts blocks / when alertdialog is visible');
    assert.equal(gsMod.globalShortcutFor({...ev, target: btn}, {querySelectorAll: () => []}), null, 'GlobalShortcuts ignores target inside alertdialog');
  } finally {
    globalThis.Element = oldEl;
  }

  for (const file of [
    'screens/watch/listening/AudiobookHost.tsx',
    'screens/watch/music/NowPlaying.tsx',
    'shell/SelectionSurfaces.tsx',
    'screens/watch/video-gesture-owner.ts',
    'screens/watch/expanded-focus.ts',
  ]) {
    assert.match(src(file), /\[role="alertdialog"\]/, `${file} guards against [role="alertdialog"]`);
  }
  assert.match(src('screens/watch/WatchScreen.tsx'), /\|\|\s*liveGuideOpen/, 'WatchScreen suppresses Escape/shortcuts while live mini-guide is open');
  assert.match(src('shell/LaunchUnreachable.tsx'), /aria-modal="true"[\s\S]*trapFocusTab/, 'OfflineBookReader sets aria-modal and traps Tab');
});

test('keyboard & ARIA: PlayOnPanel omits orphaned menuitem roles in phone BottomSheet and desktop Link TV dialog', async () => {
  const h = createRenderer();
  const mod = await componentModule(new URL('../src/kit/player/PlayOnPanel.tsx', import.meta.url), {
    react: h.react, '@i18n': {defaultI18n}, '../Icon': {Icon: 'Icon'},
    '../overlays': {
      BottomSheet: ({children, ...props}: any) => ({type: 'BottomSheet', props: {...props, children}}),
      Popover: ({children, ...props}: any) => ({type: 'Popover', props: {...props, children}}),
    },
    './cast-player.module.css': css,
  });
  const receivers = {
    subscribe: () => () => {},
    getSnapshot: () => ({phase: 'ready', items: [{id: 'tv-1', name: 'Living Room TV', playing: {title: 'Movie'}}]}),
    refresh() {}, send: async () => true, control: async () => true,
  };
  const baseProps = {
    controller: {openPlayOn() {}, closePanel() {}, startAirPlay() {}, startCast: async () => {}},
    snapshot: {panel: 'play-on', disposed: false, airPlayAvailable: true, cast: {available: true}},
    anchorRef: {current: null}, reportError() {}, receivers,
    linkTv: {preview: async () => ({requestId: 'r1', deviceName: 'TV'}), decide: async () => {}},
  };

  // Phone: BottomSheet (dialog, not menu) -> ZERO role="menuitem"
  const phoneTree = tree(h.render(() => mod.PlayOnPanel({...baseProps, phone: true})));
  assert.equal(phoneTree.filter((n: any) => n.props?.role === 'menuitem').length, 0, 'phone BottomSheet has no orphaned role="menuitem"');

  // Desktop closed Link TV -> Popover role="menu" with menuitem rows
  const desktopTree = tree(h.render(() => mod.PlayOnPanel({...baseProps, phone: false})));
  const pop = desktopTree.find((n: any) => n.type === 'Popover')!;
  assert.equal(pop.props.role, 'menu');
  assert.ok(desktopTree.filter((n: any) => n.props?.role === 'menuitem').length >= 4);

  // Desktop open Link TV -> Popover role="dialog" with ZERO menuitem roles and Home/End not intercepted
  const linkBtn = desktopTree.find((n: any) => n.type === 'button' && n.props?.onClick && JSON.stringify(n).includes(defaultI18n.t('next.cast.linkTv')))!;
  linkBtn.props.onClick();
  const linkTree = tree(h.render(() => mod.PlayOnPanel({...baseProps, phone: false})));
  const linkPop = linkTree.find((n: any) => n.type === 'Popover')!;
  assert.equal(linkPop.props.role, 'dialog');
  assert.equal(linkTree.filter((n: any) => n.props?.role === 'menuitem').length, 0, 'Link TV dialog mode has no orphaned role="menuitem"');
  const home = keyEvent('Home', {currentTarget: new FakeNode('div')});
  linkPop.props.onContentKeyDown(home);
  assert.equal(home.prevented, false, 'Link TV form allows Home/End in input');
  h.dispose();
});

test('keyboard & ARIA: PeopleMemberProfiles radiogroup roving tabindex, AudioSubtitleLanguageList listbox arrows/empty status, GuideScreen Home/End, Shelf & Hero modifier safety', async () => {
  // 1. GuideScreen Home/End
  const row = new FakeNode('div');
  const c1 = new FakeNode('button', {'data-kind': 'program'});
  const c2 = new FakeNode('button', {'data-kind': 'program'});
  const c3 = new FakeNode('button', {'data-kind': 'program'});
  row.append(c1, c2, c3);
  const handlers = {rows: [], onSelect() {}, onNow() {}};
  const homeEv = keyEvent('Home', {target: c2});
  handleGuideGridKeyDown(homeEv as never, handlers);
  assert.equal(homeEv.prevented, true);
  assert.equal(c1.focused, 1);
  const endEv = keyEvent('End', {target: c1});
  handleGuideGridKeyDown(endEv as never, handlers);
  assert.equal(endEv.prevented, true);
  assert.equal(c3.focused, 1);

  // 2. AudioSubtitleLanguageList: ArrowDown from search, listbox ArrowDown/End, empty state outside listbox
  const hLang = createRenderer();
  const langMod = await componentModule(new URL('../src/screens/settings/audio-subtitles-rows.tsx', import.meta.url), {
    react: hLang.react, '@i18n': {defaultI18n},
    '../../kit/controls': {Button: 'Button', TextField: 'TextField'},
    '../../kit/overlays': {Dialog: ({children, ...props}: any) => ({type: 'Dialog', props: {...props, children}})},
    '../../kit/settings': {SettingsOrderedList: 'SettingsOrderedList'},
    './audio-subtitles.module.css': css,
    './audio-subtitles-model': {
      maxPreferredLanguages: 10,
      preferredLanguageChoices: () => [{code: 'en', label: 'English'}, {code: 'fr', label: 'French'}, {code: 'ja', label: 'Japanese'}],
      preferredLanguageEntryName: (c: string) => c,
    },
  });
  const langProps = {row: {id: 'audioSubtitles.preferredAudio', label: 'settings.row.preferredAudio'}, state: {value: []}, locale: 'en-US', appLocale: 'en-US', onChange() {}, onError() {}};
  const t1 = tree(hLang.render(() => langMod.AudioSubtitleLanguageList(langProps)));
  const lb = t1.find((n: any) => n.props?.role === 'listbox')!;
  assert.ok(lb, 'renders role="listbox" when choices match');
  const doc = new FakeDoc();
  const o1 = new FakeNode('button', {role: 'option'}); o1.ownerDocument = doc;
  const o2 = new FakeNode('button', {role: 'option'}); o2.ownerDocument = doc;
  const o3 = new FakeNode('button', {role: 'option'}); o3.ownerDocument = doc;
  const box = new FakeNode('div'); box.ownerDocument = doc; box.append(o1, o2, o3);
  doc.body.append(box);
  const oldDoc = globalThis.document;
  globalThis.document = doc as unknown as Document;
  try {
    doc.activeElement = o1;
    lb.props.onKeyDown(keyEvent('ArrowDown', {currentTarget: box}));
    assert.equal(doc.activeElement, o2);
    lb.props.onKeyDown(keyEvent('End', {currentTarget: box}));
    assert.equal(doc.activeElement, o3);
    lb.props.onKeyDown(keyEvent('Home', {currentTarget: box}));
    assert.equal(doc.activeElement, o1);
  } finally {
    globalThis.document = oldDoc;
  }
  // Search with no match: role="listbox" removed, role="status" empty message shown
  const field = all(t1, 'TextField')[0]!;
  field.props.onChange({currentTarget: {value: 'zzzzz'}});
  const tEmpty = tree(hLang.render(() => langMod.AudioSubtitleLanguageList(langProps)));
  assert.equal(tEmpty.filter((n: any) => n.props?.role === 'listbox').length, 0, 'no empty role="listbox" wrapping <p>');
  assert.ok(tEmpty.some((n: any) => n.type === 'p' && n.props?.role === 'status'), 'empty state uses role="status"');
  hLang.dispose();

  // 3. PeopleMemberProfiles radiogroup roving tabindex + Arrow/Home/End
  const hProf = createRenderer();
  const profile = {id: 'p1', name: 'Alex', primary: true, art: PROFILE_ART[2]!, avatar: null, pinRequired: false, restrictions: {ratingSystem: 'US', maximumAgeRating: '', allowUnrated: true, blockedLabels: [], allowDownloads: true, allowLiveTv: true, allowDvr: true, allowWatchTogether: true}};
  const profMod = await componentModule(new URL('../src/screens/settings/PeopleMemberProfiles.tsx', import.meta.url), {
    react: hProf.react, '@i18n': {defaultI18n},
    '@design': {profileArtColors: Object.fromEntries(PROFILE_ART.map((art, i) => [art, `#00${i}`]))},
    '../../kit/controls': {Button: 'Button', RichSelect: 'RichSelect', Switch: 'Switch', TextField: 'TextField'},
    '../../kit/overlays/Dialog': {Dialog: ({children, ...props}: any) => ({type: 'Dialog', props: {...props, children}})},
    '../../kit/settings': {SettingsAction: 'SettingsAction', SettingsStringList: 'SettingsStringList'},
    '../../kit/artwork': {Artwork: 'Artwork'},
    '../../kit/Icon': {Icon: 'Icon'},
    './account-profile/profile.module.css': css, './people-member-profiles.module.css': css,
  });
  const profProps = {accountId: 'a1', api: {forPerson: () => ({list: async () => [profile]}), picture: () => undefined, ratingSystems: async () => []}, canEdit: true, serverOwner: true};
  hProf.render(() => profMod.PeopleMemberProfiles(profProps));
  await new Promise(resolve => setTimeout(resolve, 0));
  const listTree = tree(hProf.render(() => profMod.PeopleMemberProfiles(profProps)));
  const manageBtn = all(listTree, 'Button')[0]!;
  manageBtn.props.onClick();
  const pTree = tree(hProf.render(() => profMod.PeopleMemberProfiles(profProps)));
  const radios = pTree.filter((n: any) => n.props?.role === 'radio');
  assert.equal(radios.filter((r: any) => r.props.tabIndex === 0).length, 1, 'exactly one radio in radiogroup has tabIndex=0');
  assert.equal(radios.find((r: any) => r.props['aria-checked'] === true)!.props.tabIndex, 0);
  const radioParent = new FakeNode('div');
  const radioEls = radios.map(() => { const n = new FakeNode('button', {role: 'radio'}); radioParent.append(n); return n; });
  const checkedIdx = radios.findIndex((r: any) => r.props['aria-checked'] === true);
  const nextEv = keyEvent('ArrowRight', {currentTarget: radioEls[checkedIdx]});
  radios[checkedIdx]!.props.onKeyDown(nextEv);
  assert.equal(nextEv.prevented, true);
  assert.equal(radioEls[(checkedIdx + 1) % radios.length]!.focused, 1);
  hProf.dispose();

  // 4. Shelf & Hero modifier-key safety
  assert.match(src('kit/layout/Row.tsx'), /event\.altKey \|\| event\.ctrlKey \|\| event\.metaKey/);
  assert.match(src('kit/layout/Row.tsx'), /event\.key === 'Home'/);
  assert.match(src('kit/layout/Hero.tsx'), /event\.altKey \|\| event\.ctrlKey \|\| event\.metaKey/);
});

test('ARIA parity: SettingsNav live count outside list, ChoiceMatrix group, CardBadges img role, setup steps, player/dock/reader/activity roles', async () => {
  // SettingsNav & ChoiceMatrix
  const {SettingsNav, ChoiceMatrix} = await import('../src/kit/shell/SettingsSurfaces.tsx');
  const navHtml = renderToStaticMarkup(createElement(SettingsNav, {
    accountName: 'Alex', serverName: 'Home', viewerRole: 'owner',
    account: [{id: 'playback', label: 'Playback', icon: 'play'}], server: [],
    selectedId: 'playback', query: 'skip', onQueryChange() {}, onNavigate() {}, onSearchResult() {},
    matches: [{id: 'playback', label: 'Playback', icon: 'play', area: 'account', rows: [{id: 'skip', label: 'Skip intro'}]}],
  }));
  assert.match(navHtml, /role="status"[^>]*aria-live="polite"[^>]*>.*<\/div><div role="list"/, 'matchCount is a polite status region outside role="list"');

  const matrixHtml = renderToStaticMarkup(createElement(ChoiceMatrix, {
    label: 'Quality', choices: [{value: 'auto', label: 'Auto'}],
    rows: [{id: 'r1', label: 'Home', value: 'auto'}], onChange() {},
  }));
  assert.match(matrixHtml, /role="group"[^>]*aria-label="Quality"/);

  // CardBadges
  const {CardBadges} = await import('../src/kit/cards/CardFrame.tsx');
  assert.match(renderToStaticMarkup(createElement(CardBadges, {watched: true})), /role="img"[^>]*aria-label=/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(CardBadges, {watched: true, completionLabel: 'Read'})), /role="img"/);

  // PlayerControl, PlayerPill, PlayerVolume, PlayerPrompt, QueueRow
  const {PlayerControl, PlayerPill, PlayerVolume, PlayerPrompt} = await import('../src/kit/player/parts.tsx');
  assert.doesNotMatch(renderToStaticMarkup(createElement(PlayerControl, {icon: 'i-play', label: 'Play', onPress() {}})), /aria-expanded=/, 'transport PlayerControl omits aria-expanded');
  assert.match(renderToStaticMarkup(createElement(PlayerControl, {icon: 'i-cc', label: 'Subtitles', open: false, onPress() {}})), /aria-expanded="false"/, 'panel toggle PlayerControl emits aria-expanded="false"');
  assert.match(renderToStaticMarkup(createElement(PlayerPill, {value: '1x', label: 'Speed', open: false, onPress() {}})), /aria-expanded="false"/);
  assert.match(renderToStaticMarkup(createElement(PlayerVolume, {value: 0.75, muted: false, label: 'Volume', muteLabel: 'Mute', onChange() {}, onMute() {}})), /aria-valuetext="75%"/);
  assert.match(renderToStaticMarkup(createElement(PlayerPrompt, {label: 'Undo', note: 'Skipped intro', onPress() {}})), /role="status"[^>]*aria-live="polite"/);

  const {QueueRow} = await import('../src/kit/player/Queue.tsx');
  assert.match(renderToStaticMarkup(createElement(QueueRow, {lead: 'playing', title: 'Ch 1', progress: 0.4, onPress() {}})), /class="[^"]*progress[^"]*"[^>]*aria-hidden="true"/);

  // Dock EndControls volume valuetext & mute aria-pressed
  const {EndControls} = await import('../src/kit/dock/parts.tsx');
  const dockHtml = renderToStaticMarkup(createElement(EndControls, {
    view: {
      mode: 'video',
      playback: {playing: true, positionSeconds: 10},
      presentation: {
        identity: {title: 'Film', subtitle: []}, controls: ['volume'], volume: 0.5, muted: true,
        durationSeconds: 100, skipBackSeconds: 10, skipForwardSeconds: 30,
      },
    } as never,
    binding: {dispatch: async () => {}, reportError() {}} as never,
  }));
  assert.match(dockHtml, /aria-pressed="true"/, 'dock mute control exposes aria-pressed when muted');
  assert.match(dockHtml, /aria-valuetext="0%"/, 'dock muted volume slider announces 0%');

  // ActivityPanel error role="alert"
  const {ActivityPanel} = await import('../src/kit/shell/Activity.tsx');
  const actHtml = renderToStaticMarkup(createElement(ActivityPanel, {
    viewerRole: 'owner',
    view: {serverName: 'Home', phase: 'error', streams: [], scans: [], tasks: [], onRetry() {}, onDashboard() {}},
  }));
  assert.match(actHtml, /role="alert"/);

  // ReaderPanel RowMore fallback aria-label & reduced-motion presence duration
  const {ReaderBookmarks} = await import('../src/kit/reader/ReaderPanel.tsx');
  const bmHtml = renderToStaticMarkup(createElement(ReaderBookmarks, {
    entries: [{id: 'b1', place: 'Page 12', onNavigate() {}, onMore() {}}],
  }));
  assert.match(bmHtml, new RegExp(`aria-label="${defaultI18n.t('next.controls.more')}"`));
  assert.match(src('kit/reader/ReaderPanel.tsx'), /usePresence\(open,\s*Math\.max\(motion\.quick,\s*reducedMotion\.durationMs\)\)/);

  // AppliedFilterChips, ChosenServerFolders, HostedSetupApproval, SetupScreen, Dashboard roles
  assert.match(src('kit/browse/BrowseToolbar.tsx'), /role="group" aria-label=\{t\('next\.browse\.applied'\)\}/);
  assert.match(src('kit/settings/ServerDirectoryExplorer.tsx'), /role="group" aria-label=\{t\('next\.ownerLibraries\.explorer\.chosen'\)\}/);
  assert.match(src('screens/setup/HostedSetupApproval.tsx'), /role="list" aria-label=\{t\('web\.setup\.stepsLabel'\)\}/);
  assert.match(src('screens/setup/HostedSetupApproval.tsx'), /role="listitem" aria-current=\{state === 'current' \? 'step' : undefined\}/);
  assert.match(src('screens/setup/SetupScreen.tsx'), /role="list" aria-label=\{label\}/);
  assert.match(src('screens/setup/SetupScreen.tsx'), /role="listitem" aria-current=\{step\.state === 'current' \? 'step' : undefined\}/);
  assert.match(src('screens/dashboard/Dashboard.tsx'), /role="region" aria-label=\{t\('next\.dashboard\.now'\)\}/);
});

test('reduced-motion: useLayoutMotion and useDockReducedMotion read preference synchronously on first render (no motion flash)', async () => {
  const doc = new FakeDoc();
  doc.documentElement.dataset.reduceMotion = 'true';
  const oldWin = globalThis.window, oldDoc = globalThis.document, oldMM = globalThis.matchMedia;
  globalThis.document = doc as unknown as Document;
  const fakeMatchMedia = () => ({matches: false, addEventListener() {}, removeEventListener() {}});
  globalThis.matchMedia = fakeMatchMedia as unknown as typeof matchMedia;
  globalThis.window = {matchMedia: fakeMatchMedia} as unknown as Window & typeof globalThis;
  try {
    // Render WITHOUT running effects: initial useState must already be reduced=true
    const makeInitOnly = () => ({
      useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => {}],
      useEffect() {}, useLayoutEffect() {}, useRef: (v: unknown) => ({current: v}),
    });
    const layoutMod = await componentModule(new URL('../src/kit/layout/motion.ts', import.meta.url), {
      react: makeInitOnly(), '@design': {motion},
    });
    assert.equal(layoutMod.useLayoutMotion().reduced, true, 'useLayoutMotion reads data-reduce-motion synchronously on initial render');

    const dockMod = await componentModule(new URL('../src/kit/dock/use-motion.ts', import.meta.url), {
      react: makeInitOnly(), '@design': {easings: {out: 'ease-out'}}, './dock-words': {dockWordsOwner: () => false},
    });
    assert.equal(dockMod.useDockReducedMotion({current: null}), true, 'useDockReducedMotion reads data-reduce-motion synchronously on initial render');

    // Also check prefers-reduced-motion media query
    doc.documentElement.dataset.reduceMotion = 'false';
    const reducedMM = () => ({matches: true, addEventListener() {}, removeEventListener() {}});
    globalThis.matchMedia = reducedMM as unknown as typeof matchMedia;
    globalThis.window = {matchMedia: reducedMM} as unknown as Window & typeof globalThis;
    assert.equal(layoutMod.useLayoutMotion().reduced, true, 'useLayoutMotion reads prefers-reduced-motion synchronously');
    assert.equal(dockMod.useDockReducedMotion({current: null}), true, 'useDockReducedMotion reads prefers-reduced-motion synchronously');
  } finally {
    globalThis.window = oldWin;
    globalThis.document = oldDoc;
    globalThis.matchMedia = oldMM;
  }
});

test('CSS a11y & reduced-motion: focus-within ring on reader search, searchHero hover specificity, and dual reduced-motion coverage', () => {
  // Reader search field focus indicator (replaces outline: 0 on nested input)
  assert.match(src('kit/reader/search.module.css'), /\.field:focus-within\s*\{[^}]*var\(--color-focus\)/);

  // title-parts.module.css hover transform specificity under both reduced-motion forms
  const titleParts = src('kit/title/title-parts.module.css');
  assert.match(titleParts, /@media\(prefers-reduced-motion:reduce\)\s*\{[^}]*\.searchHero:hover \[data-foreground-art\][^}]*transform:\s*none/);
  assert.match(titleParts, /:global\(\[data-reduce-motion="true"\]\)\s*\.searchHero:hover \[data-foreground-art\][^}]*transform:\s*none/);

  // Feedback.tsx honors [data-reduce-motion="true"]
  assert.match(src('kit/overlays/Feedback.tsx'), /dataset\?\.reduceMotion === 'true'/);

  // Every audited animated CSS module handles both @media (prefers-reduced-motion: reduce) and :global([data-reduce-motion=...])
  const cssModules = [
    'kit/accounts/directory-status.module.css',
    'kit/accounts/services-auth.module.css',
    'screens/accounts/mweb-chooser.module.css',
    'kit/frames/player-frames.module.css',
    'kit/media/equalizer.module.css',
    'kit/media/media.module.css',
    'kit/player/parts.module.css',
    'kit/selection/selection.module.css',
    'kit/settings/settings.module.css',
    'screens/browse/recent-tiles.module.css',
    'screens/detail/show.module.css',
    'screens/live/live.module.css',
    'screens/read/fixed-page.module.css',
    'screens/saved/saved.module.css',
    'screens/watch/version-chooser.module.css',
    'shell/shell.module.css',
    'kit/layout/layout.module.css',
  ];
  for (const file of cssModules) {
    const cssText = src(file);
    assert.match(cssText, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/, `${file} must have @media (prefers-reduced-motion: reduce)`);
    assert.match(cssText, /:global\(\[data-reduce-motion=["']true["']\]\)/, `${file} must have :global([data-reduce-motion="true"])`);
  }
  assert.match(src('screens/watch/version-chooser.module.css'), /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.play\s*\{[^}]*transform:\s*none/);
});
