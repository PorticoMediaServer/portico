import {useCallback, useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {connectReadingHost, readingPreferences, type ReadingGuest, type ReadingPreferences} from '@portico/client-core';
import {createReadingPublication, createEpubAdapter, createPdfAdapter, createComicAdapter} from '@portico/reader-core';
import {defaultI18n} from '@i18n';
import '../../../kit/tokens.css';
import '../../../kit/fonts.css';
import '../../../bootstrap.css';
import {IconSprite} from '../../../kit/Icon';
import {StateView} from '../../../kit/states';
import {ReaderBook, readerNear, type ReaderBookState} from '../ReaderBook';
import {bindReadPreferences} from '../preferences';
import {bindReadingProgress} from '../progress';
import {loadReadFonts, type ReadFonts} from '../fonts';
import {readerPdfAdapterOptions} from '../pdf-worker';
import styles from '../entry.module.css';

/** Draws the document in the page's theme and tells the app, whose status bar runs over it. A theme chosen inside the book
 * lasts for this opening and is never saved, so the app cannot learn it from the viewer's preferences. */
function showTheme(read: () => ReadingPreferences['theme']) {
  try {
    const theme = read(), root = document.documentElement;
    if (root.dataset.readingTheme === theme) return;
    root.dataset.readingTheme = theme;
    nativeWindow.ReactNativeWebView?.postMessage(JSON.stringify({kind: 'reader-theme', theme}));
    // Clear pre-paint inline colors injected by the native WebView host so CSS rules for
    // html[data-reading-theme] govern live theme changes without hex literals in screen code.
    document.documentElement.style.removeProperty('background');
    document.documentElement.style.removeProperty('color');
    document.body.style.removeProperty('background');
    document.body.style.removeProperty('color');
  } catch { /* keep initial theme */ }
}

type NativeWindow = Window & {ReactNativeWebView?: {postMessage: (message: string) => void}; PorticoReader?: {receive: (message: string) => void; dispose: () => void}};
const nativeWindow = window as NativeWindow;
let root: ReturnType<typeof createRoot> | undefined;
const messages = new Set<(message: string) => void>();
// Defined before ready is sent. Native delivery calls this fixed app-owned port;
// it never executes selected-server JS or passes credentials into the document.
nativeWindow.PorticoReader = {receive(message) {for (const listener of [...messages]) listener(message);}, dispose() {connection.dispose(); root?.unmount();}};
const connection = connectReadingHost({
  send(message) {if (!nativeWindow.ReactNativeWebView) throw new Error('reader_host_unavailable'); nativeWindow.ReactNativeWebView.postMessage(message);},
  subscribe(listener) {messages.add(listener); return () => {messages.delete(listener);};},
});

function NativeReading({guest}: {guest: ReadingGuest}) {
  const [book, setBook] = useState<ReaderBookState>(), [failed, setFailed] = useState(false), [active, setActive] = useState(true), [crease, setCrease] = useState(guest.crease);
  // Any failure hands the reader back to the app's own page (Back, Try again); this page is only the fallback.
  const reportError = useCallback(() => {connection.failed(); setFailed(true);}, []);
  const progressRef = useRef<ReturnType<typeof bindReadingProgress>>(undefined);
  useEffect(() => {
    let alive = true, closing = false, fonts: ReadFonts | undefined;
    let publication: Awaited<ReturnType<typeof createReadingPublication>> | undefined;
    let reader: ReturnType<typeof bindReadPreferences> | undefined, progress: ReturnType<typeof bindReadingProgress> | undefined;
    const offActive = guest.onActive(setActive), offCrease = guest.onCrease(() => setCrease(guest.crease));
    // The saved theme until the book is open; from then on the controller's, which is the saved one under any choice made here.
    const syncTheme = () => showTheme(() => reader ? reader.controller.getSnapshot().preferences.theme : readingPreferences(guest.preferences.getSnapshot()).theme);
    syncTheme();
    let offTheme = guest.preferences.subscribe(syncTheme);
    const authority = {isCurrent: () => alive && !guest.session.signal.aborted,
      subscribe(listener: () => void) {guest.session.signal.addEventListener('abort', listener); return () => guest.session.signal.removeEventListener('abort', listener);}};
    // Keep progress authority live during unmount flush so hardware Back / swipe-back saves the last page turn.
    const progressAuthority = {isCurrent: () => (alive || closing) && !guest.session.signal.aborted, subscribe: authority.subscribe};
    void (async () => {
      publication = await createReadingPublication(guest.session);
      if (publication.format === 'epub') fonts = await loadReadFonts({document, signal: publication.signal});
      if (!authority.isCurrent()) return;
      const adapters = publication.format === 'epub' ? [createEpubAdapter({fonts: fonts!.fonts, unreadable: defaultI18n.t('next.reader.unreadableSection')})] : publication.format === 'pdf'
        ? [createPdfAdapter(readerPdfAdapterOptions)] : [createComicAdapter({format: publication.format, unreadable: defaultI18n.t('next.reader.unreadablePage'),
          // A comic downloaded to this device is read from its own file.
          ...(publication.comicPages ? {pages: publication.comicPages} : {localArchive: true})})];
      reader = bindReadPreferences({adapters, preferences: guest.preferences, authority, reportError: () => {if (alive) {connection.failed(); setFailed(true);}}});
      offTheme(); offTheme = reader.controller.subscribe(syncTheme); syncTheme();
      const near = guest.contentsTarget ? undefined : readerNear(guest.initialProgress);
      progress = bindReadingProgress({controller: reader.controller, session: guest.session, initial: guest.initialProgress, authority: progressAuthority, reportError: error => {
        // Transient or offline progress-save errors never tear down an already-open book.
        const status = (error as {status?: unknown} | null)?.status;
        if (alive && (status === 401 || status === 403 || status === 410)) {connection.failed(); setFailed(true);}
      }, held: near !== undefined});
      progressRef.current = progress;
      setBook({...(guest.session.manifest.canAnnotate === true && guest.session.annotations && guest.session.mutateAnnotation ? {annotations:{manifest:guest.session.manifest,signal:guest.session.signal,annotations:guest.session.annotations,mutateAnnotation:guest.session.mutateAnnotation}} : {}), publication, controller: reader.controller, authority, contentsTarget: guest.contentsTarget, location: publication.resumeLocation(guest.initialProgress) ?? undefined, near, landed: progress.landed});
    })().catch(() => {if (alive) {connection.failed(); setFailed(true);}});
    return () => {
      alive = false; closing = true; offActive(); offCrease(); offTheme(); progressRef.current = undefined;
      void (async () => {try {await progress?.stop();} finally {closing = false; try {await reader?.dispose();} finally {publication?.dispose(); fonts?.dispose(); guest.dispose();}}})();
    };
  }, [guest]);
  if (failed) return <StateView variant="page" title={defaultI18n.t('next.states.pageFailed')} body={defaultI18n.t('next.states.pageFailedBody')}/>;
  // Native ReaderFrame already owns the single startup loading skeleton; keep this surface matched
  // to the user's reading theme without flashing a second skeleton while the publication mounts.
  return <div className={styles.host} hidden={!active} aria-hidden={!active} inert={!active}>{book
    ? <ReaderBook environment="native" saveHighlights={guest.saveHighlights} hintSeen={guest.hintSeen}
      onHintSeen={guest.markHintSeen ? () => {void guest.markHintSeen?.().catch(() => {});} : undefined} book={book} active={active} crease={crease} reportError={reportError} onBack={() => {void (async () => {await progressRef.current?.stop(); await guest.back();})().catch(reportError);}} onOpenSettings={() => {void guest.openSettings();}}/>
    : null}</div>;
}
function NativeReaderEntry() {
  const [guest, setGuest] = useState<ReadingGuest>(), [failed, setFailed] = useState(false);
  useEffect(() => {let active = true; void connection.ready.then(value => {if (active) setGuest(value);}, () => {connection.failed(); if (active) setFailed(true);}); return () => {active = false; connection.dispose();};}, []);
  if (failed) return <StateView variant="page" title={defaultI18n.t('next.states.pageFailed')} body={defaultI18n.t('next.states.pageFailedBody')}/>;
  return guest ? <NativeReading guest={guest}/> : <div className={styles.host}/>;
}
root = createRoot(document.getElementById('root')!);
// The reader's icons are `<use href="#…">` into the one sprite each HTML document mounts (as App.tsx does on the web).
root.render(<><IconSprite/><NativeReaderEntry/></>);
