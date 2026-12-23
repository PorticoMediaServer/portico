import React, {useEffect, useRef} from 'react';
import {registerBack} from '../navigation/back';
import {createReaderBack} from './reader-back';
import {copySelection, hiddenSelectionMenu, readerPageMessage, readerSelectionScript, type ReaderTheme} from './reader-selection';
import WebView from 'react-native-webview';
import {createReadingHost, readingPreferences, type PreferenceSnapshot} from '../../../../../packages/client-core/src';
import {routeBase64} from '../../../../../packages/client-core/src/route-identity';
import {nativeRouteCrypto} from '../../platform/server-connections';
import {readingHighlightsSavePort} from '../../platform/reading-highlights-save';
import {readerDelivery, readerNavigationAllowed} from '../../screens/read/asset-origin';
import {readerStartupDiagnostic, readerStartupProbe} from '../../screens/read/startup-diagnostics';

const READER_THEME_BACKGROUNDS = {dark: '#0c151d', black: '#000000', sepia: '#f1e6d1', light: '#fbf9f5'} as const;
const READER_THEME_INKS = {dark: '#d4dde4', black: '#c9cfd3', sepia: '#443629', light: '#1d252c'} as const;

/** Maps the user's `reading.theme` preference to its matching canvas background color. */
export function readingThemeBackground(snapshot?: PreferenceSnapshot): string {
  if (!snapshot) return READER_THEME_BACKGROUNDS.dark;
  try {
    const theme = readingPreferences(snapshot).theme;
    return READER_THEME_BACKGROUNDS[theme] ?? READER_THEME_BACKGROUNDS.dark;
  } catch {
    return READER_THEME_BACKGROUNDS.dark;
  }
}

/** Whether a page in this theme is a light one, which the system's status icons must be dark to show on. */
export const readingThemeIsLight = (theme: ReaderTheme): boolean => theme === 'light' || theme === 'sepia';

/** The same for the viewer's saved theme, which a book opens in. */
export function readingPageIsLight(snapshot: PreferenceSnapshot): boolean {
  const background = readingThemeBackground(snapshot);
  return background === READER_THEME_BACKGROUNDS.light || background === READER_THEME_BACKGROUNDS.sepia;
}

function readingThemeInk(backgroundColor: string): string {
  for (const key of Object.keys(READER_THEME_BACKGROUNDS) as (keyof typeof READER_THEME_BACKGROUNDS)[]) {
    if (READER_THEME_BACKGROUNDS[key] === backgroundColor) return READER_THEME_INKS[key];
  }
  return READER_THEME_INKS.dark;
}

type Reader = ReturnType<typeof createReadingHost> & Readonly<{themeBackground?: string;
  /** The page offers its own bar for marked words: colours, a note, Copy and Search. */ marksWords?: boolean;
  /** The page is drawn in the viewer's reading theme. A PDF's or a comic's stays dark around its pages. */ themed?: boolean;
  /** Told the theme the page is drawn in, at its start and whenever it changes there. */ onTheme?: (theme: ReaderTheme) => void}>;

/** Sets the guest document's initial background and ink before first paint so WebView never flashes white. */
export function nativeThemeStyle(backgroundColor: string) {
  const safeBg = /^#[0-9a-fA-F]{3,8}$/.test(backgroundColor) ? backgroundColor : READER_THEME_BACKGROUNDS.dark;
  const safeInk = readingThemeInk(safeBg);
  return `(function(){var d=document.documentElement;if(d){d.style.background='${safeBg}';d.style.color='${safeInk}';}if(document.body){document.body.style.background='${safeBg}';document.body.style.color='${safeInk}';}})();true;`;
}

/** Credential-free native view. The captured reader must still own this view
 * when a message or an error arrives; an old view cannot address its successor. */
export function ReadingGuestView({url, view, reader, currentReader, backgroundColor, observeBridge, onFailure, onBack, active = true, safeTop: top = 0, typing = false, onTyping}: {
  url: string; view: React.RefObject<WebView | null>; reader: Reader;
  currentReader: () => Reader | undefined; backgroundColor: string;
  observeBridge: (direction: 'guest-to-host' | 'host-to-guest', message: string) => void;
  onFailure: (event?: {nativeEvent?: {code?: number | string; description?: string; didCrash?: boolean}}) => void;
  /** Android's Back with no panel open inside the book. Only the visible reader answers Back. */
  onBack?: () => void; active?: boolean;
  /** The app's top inset in points, which the page runs under. */
  safeTop?: number;
  /** A note or the search field in the page is being typed in, as the page last said through `onTyping`. */
  typing?: boolean; onTyping?: (typing: boolean) => void;
}) {
  // The page runs under the status bar. Android's WebView gives env(safe-area-inset-top) only for a display cutout, so a tablet
  // without one drew the reader's bar under the status bar: the page is told the app's own top inset (reader.module.css).
  const leave = useRef(onBack), shown = useRef(active); leave.current = onBack; shown.current = active;
  const hardwareBack = useRef<ReturnType<typeof createReaderBack> | undefined>(undefined);
  useEffect(() => {
    const owned = createReaderBack(script => {if (!view.current) return false; view.current.injectJavaScript(script); return true;}, () => {if (shown.current) leave.current?.();});
    hardwareBack.current = owned;
    const release = registerBack(() => {if (!leave.current) return false; owned.back(); return true;}, {scope: 'page', active: () => shown.current});
    return () => {release(); owned.dispose(); if (hardwareBack.current === owned) hardwareBack.current = undefined;};
  }, [view]);
  const surfaceColor = reader.themeBackground ?? backgroundColor;
  const safeTop = nativeSafeTop(top);
  const themeInit = nativeThemeStyle(surfaceColor);
  // Setting style.backgroundColor to transparent makes WKWebView non-opaque (isOpaque = false) so
  // containerStyle's theme-matched background shows immediately with zero startup white flash.
  return <WebView ref={view} source={{uri: url}} containerStyle={{flex: 1, backgroundColor: surfaceColor}} style={{flex: 1, backgroundColor: 'transparent'}}
    originWhitelist={['*']} onShouldStartLoadWithRequest={request => readerNavigationAllowed(url, request.url, request.isTopFrame)}
    injectedJavaScriptBeforeContentLoaded={(__DEV__ ? readerStartupProbe : '') + readerSelectionScript + themeInit + safeTop}
    injectedJavaScriptBeforeContentLoadedForMainFrameOnly
    injectedJavaScript={safeTop}
    injectedJavaScriptForMainFrameOnly
    {...(reader.marksWords && !typing ? hiddenSelectionMenu() : {})}
    onMessage={event => {if (currentReader() === reader && readerNavigationAllowed(url, event.nativeEvent.url, true)) {
      if (__DEV__) {const diagnostic = readerStartupDiagnostic(event.nativeEvent.url, event.nativeEvent.data);
        if (diagnostic) {console.warn('portico_reader_startup', JSON.stringify(diagnostic)); return;}}
      if (hardwareBack.current?.receive(event.nativeEvent.url, event.nativeEvent.data)) return;
      const said = readerPageMessage(event.nativeEvent.url, event.nativeEvent.data);
      if (said?.kind === 'reader-typing') {onTyping?.(said.typing); return;}
      if (said?.kind === 'reader-theme') {reader.onTheme?.(said.theme); return;}
      if (said) {if (shown.current) copySelection(said.text); return;}
      observeBridge('guest-to-host', event.nativeEvent.data); reader.receive(event.nativeEvent.data);
    }}}
    renderError={() => <></>} incognito cacheEnabled={false} sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} domStorageEnabled={false}
    allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} mixedContentMode="never"
    javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false} onOpenWindow={() => {}}
    onError={onFailure} onContentProcessDidTerminate={() => onFailure()} onRenderProcessGone={onFailure}/>;
}

/** Sets the page's --native-safe-top to the app's top inset: a whole number of points, never page text. */
export function nativeSafeTop(top: number) {
  return `document.documentElement&&document.documentElement.style.setProperty('--native-safe-top','${Math.max(0, Math.round(top))}px');true;`;
}

/** Sets the page's --native-keyboard to the height of the on-screen keyboard over it, in whole points. */
export function nativeKeyboard(height: number) {
  return `document.documentElement&&document.documentElement.style.setProperty('--native-keyboard','${Math.max(0, Math.round(height))}px');true;`;
}

/** Build the credential-free bridge for the exact session supplied by its owner.
 * The owner retains admission, authority, activity and session close. */
export function createReadingGuestBridge({onTheme, ...options}: Omit<Parameters<typeof createReadingHost>[0], 'channel' | 'send' | 'saveHighlights'> & Pick<Reader, 'onTheme'>,
  view: React.RefObject<WebView | null>, observe: (direction: 'host-to-guest', message: string) => void): Reader {
  const host = createReadingHost({...options, channel: routeBase64(nativeRouteCrypto.random(24)), saveHighlights: readingHighlightsSavePort(),
    send: message => {observe('host-to-guest', message); view.current?.injectJavaScript(readerDelivery(message));}});
  let themeBackground: string | undefined;
  try {themeBackground = readingThemeBackground(options.preferences());} catch {themeBackground = READER_THEME_BACKGROUNDS.dark;}
  const {manifest, annotations, mutateAnnotation} = options.session, themed = manifest.format === 'epub';
  const marksWords = manifest.canAnnotate === true && !!annotations && !!mutateAnnotation && (themed || manifest.format === 'pdf');
  return Object.freeze({...host, themeBackground, marksWords, themed, onTheme});
}
