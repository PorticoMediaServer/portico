import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {Library} from '@core/index.ts';
import type {ShellIdentity} from '../src/shell/Shell';
import {transformTsx} from './transform-tsx.mjs';

type CapturedMenu = {
  title?: string;
  trigger: unknown;
  items: ReadonlyArray<{id: string; label: string; selected?: boolean; onSelect: () => void}>;
};

const state = {
  sizeClass: 'medium' as 'compact' | 'medium' | 'expanded',
  coarse: false,
  pathname: '/',
  navigated: [] as unknown[],
  menus: [] as CapturedMenu[],
};
Object.assign(globalThis, {__shellRailNavTest: state});

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tanstack/react-router' && ['/src/shell/Shell.tsx', '/src/shell/LibraryNavigation.tsx', '/src/shell/DesktopNavigation.tsx'].some(path => context.parentURL?.endsWith(path))) {
      return {url: 'shell-rail-nav:router', shortCircuit: true};
    }
    if (specifier === '../kit/theme' && context.parentURL?.endsWith('/src/shell/Shell.tsx')) {
      return {url: 'shell-rail-nav:theme', shortCircuit: true};
    }
    if (specifier === './viewport' && context.parentURL?.endsWith('/src/shell/Shell.tsx')) {
      return {url: 'shell-rail-nav:viewport', shortCircuit: true};
    }
    if (specifier === '../kit/shell' && context.parentURL?.endsWith('/src/shell/Shell.tsx')) {
      return {url: 'shell-rail-nav:account', shortCircuit: true};
    }
    if (specifier === '../kit/overlays' && context.parentURL?.endsWith('/src/shell/DesktopNavigation.tsx')) {
      return {url: 'shell-rail-nav:overlays', shortCircuit: true};
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === 'shell-rail-nav:router') {
      return {
        format: 'module',
        source: `
          import {createElement} from ${JSON.stringify(import.meta.resolve('react'))};
          export const Link = ({children, to, activeProps, activeOptions, params, search, ...props}) => {
            const href = to === '/library/$libraryId' && params?.libraryId ? '/library/' + encodeURIComponent(params.libraryId) : to;
            return createElement('a', {...props, href}, children);
          };
          export const useNavigate = () => value => { globalThis.__shellRailNavTest.navigated.push(value); };
          export const useRouterState = ({select}) => select({location: {pathname: globalThis.__shellRailNavTest.pathname, search: {}}});
        `,
        shortCircuit: true,
      };
    }
    if (url === 'shell-rail-nav:theme') {
      return {
        format: 'module',
        source: 'export const useSizeClass = () => globalThis.__shellRailNavTest.sizeClass; export const useCoarsePointer = () => globalThis.__shellRailNavTest.coarse; export const useWindowScrollAnchor = () => {};',
        shortCircuit: true,
      };
    }
    if (url === 'shell-rail-nav:viewport') {
      return {format: 'module', source: 'export const useShellScrolled = () => false;', shortCircuit: true};
    }
    if (url === 'shell-rail-nav:account') {
      return {
        format: 'module',
        source: `
          import {createElement} from ${JSON.stringify(import.meta.resolve('react'))};
          export const AccountMenu = props => props.trigger;
          export const ProfileAvatarFace = ({initial}) => createElement('span', {}, initial);
          export const ProfileAvatar = ({initial, name, art, size, notificationDot, ...props}) => createElement('button', props, initial);
        `,
        shortCircuit: true,
      };
    }
    if (url === 'shell-rail-nav:overlays') {
      return {
        format: 'module',
        source: `
          export const Menu = props => { globalThis.__shellRailNavTest.menus.push(props); return props.trigger; };
        `,
        shortCircuit: true,
      };
    }
    if (url.endsWith('.module.css')) return {format: 'module', source: 'export default new Proxy({}, {get: (_, key) => String(key)});', shortCircuit: true};
    if (url.endsWith('.svg')) return {format: 'module', source: 'export default "/wordmark.svg";', shortCircuit: true};
    if (url.endsWith('.tsx')) return {format: 'module', source: transformTsx(url), shortCircuit: true};
    return next(url, context);
  },
});

const {Shell} = await import('../src/shell/Shell.tsx');

const sampleLibraries: readonly Library[] = [
  {id: 'movies', name: 'Movies', kind: 'movie'},
  {id: 'shows', name: 'TV Shows', kind: 'tv'},
  {id: 'music', name: 'Music', kind: 'music'},
];

function makeIdentity(libraries: readonly Library[], liveAvailable: boolean): ShellIdentity {
  return {
    viewer: {serverId: 'srv', accountId: 'acc', profileId: 'prof', authority: 'local', role: 'owner'},
    username: 'owner',
    profileName: 'Owner',
    serverName: 'Home Server',
    primaryProfile: true,
    profiles: [],
    capabilities: {manageAccount: true, managePeople: true, manageServer: true, manageSignIn: true},
    canManageProfiles: true,
    accountFacts: [],
    libraries,
    liveAvailable,
    unread: 2,
    showNotificationDot: true,
  };
}

function renderShell(options: {
  sizeClass: 'medium' | 'expanded';
  coarse: boolean;
  libraries: readonly Library[];
  liveAvailable: boolean;
  pathname?: string;
}) {
  Object.assign(state, {
    sizeClass: options.sizeClass,
    coarse: options.coarse,
    pathname: options.pathname ?? '/',
    navigated: [],
    menus: [],
  });
  return renderToStaticMarkup(createElement(Shell, {
    identity: makeIdentity(options.libraries, options.liveAvailable),
    OwnerActivity: ({className}) => createElement('button', {type: 'button', className, 'data-nav-activity': 'true'}, 'Activity'),
    dockVisible: false,
    onSignOut() {},
  }, null));
}

function hrefsIn(fragment: string): string[] {
  return [...fragment.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map(match => match[1]);
}

test('web left rail and collapsible sidebar share one unified scroll region with Search -> Home -> Saved, Live TV inside libraries, and bottom controls after libraries', () => {
  for (const mode of [
    {sizeClass: 'medium' as const, coarse: false, expected: 'rail'},
    {sizeClass: 'expanded' as const, coarse: true, expected: 'sidebar'},
  ]) {
    const html = renderShell({...mode, libraries: sampleLibraries, liveAvailable: true});
    assert.match(html, new RegExp(`data-navigation="${mode.expected}"`));

    // Unified scroller wraps primary, libraries, and bottom controls; no separate railFixed block.
    assert.doesNotMatch(html, /class="railFixed"/);
    const scrollMatch = html.match(/<div class="railScroll" data-rail-scroll="true"[^>]*>([\s\S]*?)<\/nav>/);
    assert.ok(scrollMatch, `${mode.expected} renders one unified data-rail-scroll region`);
    const scrollHtml = scrollMatch[1];

    const primaryMatch = scrollHtml.match(/<div class="railPrimary"[^>]*>([\s\S]*?)<\/div>/);
    assert.ok(primaryMatch);
    assert.deepEqual(hrefsIn(primaryMatch[1]), ['/search', '/', '/saved'], `${mode.expected}: Saved sits right after Search and Home`);

    const librariesMatch = scrollHtml.match(/<div class="railLibraries" data-navigation-libraries="true">([\s\S]*?)<\/div>/);
    assert.ok(librariesMatch);
    assert.deepEqual(hrefsIn(librariesMatch[1]), ['/library/movies', '/library/shows', '/library/music', '/live'],
      `${mode.expected}: Live TV renders as a peer library item inside data-navigation-libraries`);

    const bottomMatch = scrollHtml.match(/<div class="railBottom"[^>]*>([\s\S]*)$/);
    assert.ok(bottomMatch);
    assert.deepEqual(hrefsIn(bottomMatch[1]), ['/notifications', '/settings']);
    assert.match(bottomMatch[1], /data-nav-activity="true"/);

    // Order in the unified scroll list: primary -> libraries -> bottom.
    assert.ok(scrollHtml.indexOf('class="railPrimary"') < scrollHtml.indexOf('data-navigation-libraries="true"'));
    assert.ok(scrollHtml.indexOf('data-navigation-libraries="true"') < scrollHtml.indexOf('class="railBottom"'));
  }
});

test('web left rail omits Live TV when unavailable, omits empty libraries section, and renders live-only libraries section', () => {
  const noLive = renderShell({sizeClass: 'medium', coarse: false, libraries: sampleLibraries, liveAvailable: false});
  const libsNoLive = noLive.match(/<div class="railLibraries" data-navigation-libraries="true">([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.deepEqual(hrefsIn(libsNoLive), ['/library/movies', '/library/shows', '/library/music']);
  assert.doesNotMatch(noLive, /href="\/live"/);

  const empty = renderShell({sizeClass: 'medium', coarse: false, libraries: [], liveAvailable: false});
  assert.doesNotMatch(empty, /data-navigation-libraries/);

  const liveOnly = renderShell({sizeClass: 'expanded', coarse: true, libraries: [], liveAvailable: true});
  const libsLiveOnly = liveOnly.match(/<div class="railLibraries" data-navigation-libraries="true">([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.deepEqual(hrefsIn(libsLiveOnly), ['/live']);
});

test('shell.module.css assigns scrolling to .railScroll and bottom resting to .railBottom without a nested .railLibraries scroller', () => {
  const css = readFileSync(new URL('../src/shell/shell.module.css', import.meta.url), 'utf8');
  assert.match(css, /\.railScroll\s*\{[^}]*flex:\s*1 1 auto;[^}]*overflow-y:\s*auto;/);
  assert.doesNotMatch(css, /\.railLibraries\s*\{[^}]*overflow-y:\s*auto;/);
  assert.doesNotMatch(css, /\.railFixed\b/);
  assert.match(css, /\.railBottom\s*\{[^}]*margin-top:\s*auto;/);
});

test('web desktop top bar treats Live TV as a peer library item (directly visible when fitting, inside More when overflowing) and keeps Saved in tools', () => {
  // Typical 3-library server + Live TV: all peer library items fit directly, no More menu needed.
  const typical = renderShell({sizeClass: 'expanded', coarse: false, libraries: sampleLibraries, liveAvailable: true});
  assert.match(typical, /data-navigation="topbar"/);
  const typicalDest = typical.match(/<ul class="destinations" data-desktop-destinations="true">([\s\S]*?)<\/ul>/)?.[1] ?? '';
  assert.deepEqual(hrefsIn(typicalDest), ['/', '/library/movies', '/library/shows', '/library/music', '/live']);
  assert.equal(state.menus.length, 0);
  const tools = typical.match(/<div class="tools"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.deepEqual(hrefsIn(tools), ['/search', '/saved']);

  // Large 10-library server + Live TV: first 6 libraries show directly; remaining libraries + Live TV overflow into More.
  const manyLibraries: Library[] = Array.from({length: 10}, (_, index) => ({id: `lib-${index}`, name: `Library ${index}`, kind: 'movie'}));
  const overflowing = renderShell({sizeClass: 'expanded', coarse: false, libraries: manyLibraries, liveAvailable: true, pathname: '/live'});
  const overflowDest = overflowing.match(/<ul class="destinations" data-desktop-destinations="true">([\s\S]*?)<\/ul>/)?.[1] ?? '';
  assert.deepEqual(hrefsIn(overflowDest), ['/', '/library/lib-0', '/library/lib-1', '/library/lib-2', '/library/lib-3', '/library/lib-4', '/library/lib-5']);
  assert.doesNotMatch(overflowDest, /href="\/live"/, 'Live TV overflows into More instead of staying pinned outside More');
  assert.match(overflowDest, /class="more" data-active="true"/, 'More highlights when active Live TV is in overflow');
  assert.equal(state.menus.length, 1);
  assert.deepEqual(state.menus[0].items.map(item => item.label), ['Library 6', 'Library 7', 'Library 8', 'Library 9', 'Live TV']);
  const liveMenuItem = state.menus[0].items.at(-1)!;
  assert.equal(liveMenuItem.selected, true);
  liveMenuItem.onSelect();
  assert.deepEqual(state.navigated, [{to: '/live'}]);

  // Without Live TV: absent from both direct links and More overflow.
  const withoutLive = renderShell({sizeClass: 'expanded', coarse: false, libraries: manyLibraries, liveAvailable: false});
  assert.doesNotMatch(withoutLive, /href="\/live"/);
  assert.equal(state.menus.length, 1);
  assert.deepEqual(state.menus[0].items.map(item => item.label), ['Library 6', 'Library 7', 'Library 8', 'Library 9']);
});
