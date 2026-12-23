import {useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {NativeModules, Platform, useWindowDimensions} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import type WebView from 'react-native-webview';
import type {PreferenceSnapshot} from '../../../../../../packages/client-core/src/preferences';
import type {ReadingHostContentsTarget} from '../../../../../../packages/client-core/src/reading-host';
import {useKeyboardHeight} from '../../../platform/keyboard';
import {usePlatformPosture} from '../../../platform/platformPosture';
import type {ReaderHintMemory} from '../../../platform/reader-hint-memory';
import {readerAssetEntry} from '../../../screens/read/asset-origin';
import {createReadingGuestBridge, nativeKeyboard, nativeSafeTop, readingPageIsLight, readingThemeIsLight} from '../../../kit/reading/ReadingGuestView';
import type {ReaderTheme} from '../../../kit/reading/reader-selection';
import type {createReadingSessionOwner} from '../../../screens/read/reading-session-owner';

type Owner = ReturnType<typeof createReadingSessionOwner>;
type Reader = ReturnType<typeof createReadingGuestBridge>;

/** The chapter choices whose place the reader has already saved. A choice made on the book's page is
 * one jump: a guest built again later (its web view was reclaimed, or the session was opened again)
 * starts from the saved place, not from that chapter. Until a place is saved the choice still stands. */
const spentContentsTargets = new WeakSet<ReadingHostContentsTarget>();

/** One disposable rendering ticket over an already accepted logical session. */
export type ReaderGuestProps = {
  owner: Owner; active: boolean; preferences: Readonly<{getSnapshot: () => PreferenceSnapshot; subscribe: (listener: () => void) => () => void}>;
  onBack: () => void; onSettings: () => void; contentsTarget?: ReadingHostContentsTarget; onGuestState?: (mounted: boolean, incarnation: object) => void; activeCurrent?: () => boolean;
  /** The first-run hint, remembered on this device (the guest's own storage is off): read when the guest starts. */
  hint?: ReaderHintMemory;
};

export function useReaderGuest({owner, active, preferences, onBack, onSettings, contentsTarget, onGuestState, activeCurrent, hint}: ReaderGuestProps) {
  const view = useRef<WebView>(null), reader = useRef<Reader | undefined>(undefined);
  const dimensions = useWindowDimensions(), posture = usePlatformPosture();
  const crease = posture.status === 'available' && posture.window?.width === dimensions.width && posture.window.height === dimensions.height
    ? posture.folds.find(value => value.orientation === 'vertical' && value.bounds.left > 0 && value.bounds.left <= value.bounds.right && value.bounds.right <= dimensions.width)?.bounds : undefined;
  const creaseRef = useRef(crease); creaseRef.current = crease;
  const disposeGuest = useRef<(() => void) | undefined>(undefined);
  const callbacks = useRef({active, onBack, onSettings, hint}); callbacks.current = {active, onBack, onSettings, hint};
  const [state, setState] = useState<Readonly<{url?: string; reader?: Reader; failed?: boolean}>>({});
  const [attempt, setAttempt] = useState(0);
  // The theme the open page last said it is drawn in; a page built again starts from the saved one.
  const [shown, setShown] = useState<Readonly<{reader?: Reader; theme?: ReaderTheme}>>({});
  const mounted = useRef(false);
  const latest = useRef({owner, state, attempt, active, activeCurrent}); latest.current = {owner, state, attempt, active, activeCurrent};
  const retryTicket = useMemo(() => ({owner, state, attempt, spent: false}), [owner, state, attempt]);
  useLayoutEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  /** Owner-intent port: the committed observer for this layout turn. It is published in the
   * layout phase before the guest setup below, and its cleanup clears only its own port. */
  const guestObserver = useRef<{report?: (mounted: boolean, incarnation: object) => void} | undefined>(undefined);
  useLayoutEffect(() => {
    const port = {report: onGuestState};
    guestObserver.current = port;
    return () => {if (guestObserver.current === port) guestObserver.current = undefined;};
  }, [onGuestState]);
  const retryDisabled = (() => {
    if (!active) return true;
    try {return !owner.current() || (activeCurrent ? !activeCurrent() : false);} catch {return true;}
  })();
  const retryOriginal = () => {
    const same = () => mounted.current && !retryTicket.spent && latest.current.owner === owner && latest.current.state === state
      && latest.current.attempt === attempt && latest.current.active && latest.current.activeCurrent === activeCurrent
      && callbacks.current.active && state.failed === true;
    if (!same()) return;
    try {if (!owner.current() || (activeCurrent && !activeCurrent()) || !owner.current()) return;} catch {return;}
    if (!same()) return; retryTicket.spent = true; setAttempt(value => value + 1);
  };
  useLayoutEffect(() => {
    let alive = true, owned: Reader | undefined, ticket: ReturnType<Owner['attach']> | undefined, offPreferences = () => {};
    const current = () => {if (!alive || !ticket?.current()) return false;
      return owner.current() && alive && !!ticket?.current();};
    const dispose = () => {if (!alive) return; alive = false; offPreferences(); owned?.dispose();
      if (reader.current === owned) reader.current = undefined; ticket?.release();};
    const report = guestObserver.current?.report, incarnation = {}; report?.(true, incarnation);
    disposeGuest.current = dispose; setState({});
    void (async () => {
      ticket = owner.attach(); ticket.onRetire(dispose); if (!current()) throw new Error('reading_retired');
      const bundle: unknown = await NativeModules.PorticoReaderAssets?.bundle();
      const url = bundle && typeof bundle === 'object' && 'url' in bundle ? bundle.url : undefined;
      if (!readerAssetEntry(url) || !current()) throw new Error('reader_assets_unavailable');
      const jump = contentsTarget && !spentContentsTargets.has(contentsTarget) ? contentsTarget : undefined, attached = ticket.session;
      const session = !jump ? attached : {...attached, saveProgress: async (...args: Parameters<typeof attached.saveProgress>) => {
        const result = await attached.saveProgress(...args);
        if (result.saved) spentContentsTargets.add(jump);
        return result;
      }};
      owned = createReadingGuestBridge({session, initialProgress: ticket.initialProgress,
        preferences: preferences.getSnapshot, current, initialContentsTarget: jump,
        ...(creaseRef.current ? {crease: {left: creaseRef.current.left, right: creaseRef.current.right}} : {}),
        onBack: () => {if (current() && callbacks.current.active) callbacks.current.onBack();},
        onSettings: () => {if (current() && callbacks.current.active) callbacks.current.onSettings();},
        onTheme: theme => {if (current()) setShown({reader: owned, theme});},
        onUnavailable: () => {if (current()) setState({failed: true}); dispose();},
        ...(callbacks.current.hint ? {hintSeen: callbacks.current.hint.seen(), onHintSeen: () => {if (current()) callbacks.current.hint?.markSeen();}} : {}),
      }, view, () => {});
      if (!current()) {owned.dispose(); throw new Error('reading_retired');}
      reader.current = owned; owned.setActive(callbacks.current.active);
      offPreferences = preferences.subscribe(() => {if (current()) owned?.confirm();});
      if (!current()) throw new Error('reading_retired');
      setState({url, reader: owned});
    })().catch(() => {if (current()) setState({failed: true}); dispose();});
    return () => {if (disposeGuest.current === dispose) disposeGuest.current = undefined; dispose(); report?.(false, incarnation);};
  }, [owner, preferences, attempt, contentsTarget]);
  useLayoutEffect(() => {reader.current?.setActive(active);}, [active, state.reader]);
  useLayoutEffect(() => {reader.current?.setCrease(crease ? {left: crease.left, right: crease.right} : undefined);}, [crease, state.reader]);
  const failure = () => {if (!state.reader || reader.current !== state.reader) return; setState({failed: true}); disposeGuest.current?.();};
  const back = () => {if (callbacks.current.active) onBack();};
  // The reader page runs under the status bar; the guest view hands its height to the page (ReadingGuestView).
  const safeTop = useSafeAreaInsets().top;
  // The inset can change while the page is open (split screen, a fold's posture): the open page is told again.
  const toldTop = useRef(safeTop);
  useLayoutEffect(() => {if (toldTop.current === safeTop) return; toldTop.current = safeTop; view.current?.injectJavaScript(nativeSafeTop(safeTop));}, [safeTop, view]);
  // Android's window is edge to edge and is not resized for the keyboard, and its WebView need not report one, so the page is
  // told how much of it is covered. Apple's web view moves its own visual viewport.
  const keyboard = useKeyboardHeight(Platform.OS === 'android' && active), toldKeyboard = useRef(keyboard);
  useLayoutEffect(() => {if (toldKeyboard.current === keyboard) return; toldKeyboard.current = keyboard; view.current?.injectJavaScript(nativeKeyboard(keyboard));}, [keyboard, view]);
  // The theme can change while the book is open, and only the book on screen speaks for the status bar. The page's own word
  // goes first: a theme chosen inside the book is for this opening, and the saved one never hears of it.
  // Preferences refuse to be read once their viewer has left, a moment before this page is taken down.
  const savedLight = useSyncExternalStore(preferences.subscribe, () => {try {return readingPageIsLight(preferences.getSnapshot());} catch {return false;}});
  const lightTheme = shown.theme && shown.reader === state.reader ? readingThemeIsLight(shown.theme) : savedLight;
  const lightPage = lightTheme && active && !!state.reader?.themed;
  // What the open page last said about its fields; a page built again starts with none in use.
  const [typed, setTyped] = useState<Readonly<{reader?: Reader; typing: boolean}>>({typing: false});
  const typing = typed.typing && typed.reader === state.reader, onTyping = (now: boolean) => setTyped({reader: state.reader, typing: now});
  return {state, view, lightPage, typing, onTyping, currentReader: () => reader.current, onFailure: failure, back, retryDisabled, retryOriginal, safeTop};
}
