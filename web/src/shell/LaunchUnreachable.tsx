import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {defaultI18n} from '@i18n';
import {restoreFocus, trapFocusTab} from '../kit/overlays/focus-trap';
import {StateLayout} from '../kit/states';
import type {LaunchUnreachable} from './bootstrap';
import {retryProgress, retrySeconds} from './connection-retry';
import {useShellWidth} from './viewport';
import {useOfflineDownloads, type LocalAudioControlsPort, type LocalAudioState, type OfflineDownloadRow, type OfflineDownloadsPort} from './offline-downloads';
import {LocalAudioControls} from './LocalAudioControls';
import wordmark from './wordmark.svg';
import bootStyles from './boot.module.css';
import styles from './states.module.css';

const t = defaultI18n.t;
const OFFLINE_READING_PREFERENCES: import('@portico/client-core').ReadingPreferences = Object.freeze({
  theme: 'dark',
  font: 'publisher',
  textSize: 4,
  lineSpacing: 'normal',
  margins: 'normal',
  alignment: 'left',
  layout: 'pages',
  twoPages: false,
  tapToTurn: true,
  hyphenation: true,
  highlightColour: 'yellow',
  pdfView: 'automatic',
  comicFit: 'auto',
  comicDirection: 'file',
  firstPageAlone: true,
});

type ExtendedRow = OfflineDownloadRow & Readonly<{
  parentId?: string;
  parentTitle?: string;
  groupId?: string;
  groupNumber?: number | null;
  number?: number | null;
  mediaKind?: 'video' | 'audio' | 'book';
}>;

type OfflineBookHandle = Readonly<{
  id: string;
  itemId: string;
  title: string;
  author?: string;
  format: 'epub' | 'pdf' | 'cbz' | 'cbr' | 'cb7';
  revision: string;
  size: number;
  readRange: (start: number, end: number) => Promise<Uint8Array>;
  recordProgress: (progression: number, ended: boolean) => Promise<void>;
}>;

type ExtendedOfflinePort = OfflineDownloadsPort & Readonly<{
  snapshot: () => Readonly<{phase: 'loading' | 'ready' | 'unavailable'; items: readonly ExtendedRow[]}>;
  playback?: () => LocalAudioState;
  getArtwork?: (id: string) => Promise<Blob | null>;
  openBook?: (id: string) => Promise<OfflineBookHandle>;
  controls?: LocalAudioControlsPort;
}>;

type OfflineGroup = Readonly<{key: string; title: string; items: readonly ExtendedRow[]}>;

function groupOfflineRows(items: readonly ExtendedRow[]): readonly OfflineGroup[] {
  const buckets = new Map<string, {title: string; items: ExtendedRow[]}>();
  for (const row of items) {
    let key: string;
    let title: string;
    if (row.kind === 'episode' && (row.parentId || row.parentTitle)) {
      key = `show:${row.parentId ?? row.parentTitle}`;
      title = row.parentTitle || t('library.tab.shows');
    } else if ((row.kind === 'song' || row.kind === 'track') && (row.parentId || row.parentTitle)) {
      key = `album:${row.parentId ?? row.parentTitle}`;
      title = row.parentTitle || t('library.tab.albums');
    } else if (row.mediaKind === 'book' || ['ebook', 'book', 'comic', 'issue'].includes(row.kind)) {
      key = 'kind:books';
      title = t('library.tab.books');
    } else if (row.mediaKind === 'audio' || ['song', 'track', 'audiobook', 'audiobook_file'].includes(row.kind)) {
      key = 'kind:audio';
      title = t('library.tab.songs');
    } else {
      key = 'kind:movies';
      title = t('library.tab.movies');
    }
    let group = buckets.get(key);
    if (!group) {
      group = {title, items: []};
      buckets.set(key, group);
    }
    group.items.push(row);
  }
  const order = (row: ExtendedRow) => (row.groupNumber ?? 0) * 100_000 + (row.number ?? 0);
  return [...buckets.entries()].map(([key, group]) => ({
    key,
    title: group.title,
    items: key.startsWith('show:') || key.startsWith('album:')
      ? [...group.items].sort((a, b) => order(a) - order(b))
      : group.items,
  }));
}

function OfflineThumb({id, revision, port}: {id: string; revision: number; port?: ExtendedOfflinePort}) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!port?.getArtwork || revision <= 0) { setUrl(undefined); return; }
    let alive = true;
    let objectUrl: string | undefined;
    void port.getArtwork(id).then(blob => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => {});
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, revision, port]);
  if (!url) return null;
  return <img src={url} alt="" width={40} height={40} loading="lazy" decoding="async" />;
}

/** In-app reader overlay for Desktop offline books using a byte-range ReaderSource (never shelling out to OS viewer). */
function OfflineBookReader({handle, onClose}: {handle: OfflineBookHandle; onClose: () => void}) {
  const [ready, setReady] = useState<Readonly<{
    ReadReader: typeof import('../screens/read/ReadReader').ReadReader;
    controller: import('@portico/reader-core').ReaderController<import('@portico/client-core').ReadingPreferences>;
    source: import('@portico/reader-core').ReaderSource;
    authority: import('../screens/read/mount').ReaderMountAuthority;
    signal: AbortSignal;
  }>>();
  const [failed, setFailed] = useState(false);
  const lastProgression = useRef(0);
  const dialogRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const doc = dialogRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
    const opener = doc?.activeElement instanceof HTMLElement ? doc.activeElement : null;
    return () => { restoreFocus(opener, doc); };
  }, []);

  useLayoutEffect(() => {
    if (!failed && ready) return;
    const target = dialogRef.current?.querySelector<HTMLButtonElement>('button') ?? dialogRef.current;
    target?.focus({preventScroll: true});
  }, [failed, ready]);

  useEffect(() => {
    const life = new AbortController();
    let alive = true;
    let cleanup: (() => void) | undefined;
    void (async () => {
      const [core, readerMod, fontsMod, pdfMod] = await Promise.all([
        import('@portico/reader-core'),
        import('../screens/read/ReadReader'),
        import('../screens/read/fonts'),
        import('../screens/read/pdf-worker'),
      ]);
      if (!alive || life.signal.aborted) return;
      const source: import('@portico/reader-core').ReaderSource = {
        id: handle.id,
        revision: handle.revision,
        size: handle.size,
        read: range => handle.readRange(range.start, range.endExclusive),
      };
      let fonts: import('../screens/read/fonts').ReadFonts | undefined;
      if (handle.format === 'epub') {
        fonts = await fontsMod.loadReadFonts({document, signal: life.signal});
        if (!alive || life.signal.aborted) { fonts.dispose(); return; }
      }
      const adapter: import('@portico/reader-core').ReaderAdapter<import('@portico/client-core').ReadingPreferences> = handle.format === 'epub'
        ? core.createEpubAdapter({fonts: fonts!.fonts, unreadable: t('next.reader.unreadableSection')})
        : handle.format === 'pdf'
          ? core.createPdfAdapter(pdfMod.readerPdfAdapterOptions)
          : core.createComicAdapter({format: handle.format, localArchive: true, unreadable: t('next.reader.unreadablePage')});
      const controller = new core.ReaderController<import('@portico/client-core').ReadingPreferences>({
        adapters: [adapter],
        preferences: OFFLINE_READING_PREFERENCES,
      });
      const unsub = controller.subscribe(() => {
        const loc = controller.getSnapshot().location;
        if (loc && Number.isFinite(loc.progression) && Math.abs(loc.progression - lastProgression.current) > 0.002) {
          lastProgression.current = loc.progression;
          void handle.recordProgress(loc.progression, loc.progression >= 0.98);
        }
      });
      const authority: import('../screens/read/mount').ReaderMountAuthority = {
        isCurrent: () => alive && !life.signal.aborted,
        subscribe: listener => {
          const onAbort = () => listener();
          life.signal.addEventListener('abort', onAbort, {once: true});
          return () => life.signal.removeEventListener('abort', onAbort);
        },
      };
      cleanup = () => {
        unsub();
        void controller.close().catch(() => {});
        fonts?.dispose();
      };
      setReady({ReadReader: readerMod.ReadReader, controller, source, authority, signal: life.signal});
    })().catch(() => {
      if (alive) setFailed(true);
    });
    return () => {
      alive = false;
      life.abort();
      cleanup?.();
    };
  }, [handle]);

  const handleClose = () => {
    void handle.recordProgress(lastProgression.current, lastProgression.current >= 0.98);
    onClose();
  };

  const onFallbackKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') { trapFocusTab(event, dialogRef.current); return; }
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); handleClose(); }
  };

  if (failed) {
    return <div ref={dialogRef} tabIndex={-1} data-offline-book-reader role="dialog" aria-modal="true" aria-label={handle.title} onKeyDown={onFallbackKeyDown}>
      <p>{t('next.reader.unreadableSection')}</p>
      <button type="button" onClick={handleClose}>{t('action.close')}</button>
    </div>;
  }
  if (!ready) {
    return <div ref={dialogRef} tabIndex={-1} data-offline-book-reader role="dialog" aria-modal="true" aria-label={handle.title} aria-busy="true" onKeyDown={onFallbackKeyDown}>
      <button type="button" onClick={handleClose}>{t('action.close')}</button>
    </div>;
  }
  const {ReadReader, controller, source, authority, signal} = ready;
  return <div ref={dialogRef} data-offline-book-reader role="dialog" aria-modal="true" aria-label={handle.title} onKeyDown={event => { if (event.key === 'Tab') trapFocusTab(event, dialogRef.current); }}>
    <ReadReader<import('@portico/client-core').ReadingPreferences>
      controller={controller}
      source={source}
      format={handle.format}
      metadata={{title: handle.title, ...(handle.author ? {author: handle.author} : {})}}
      signal={signal}
      authority={authority}
      reportError={() => setFailed(true)}
      presentation={value => ({
        copy: {
          back: t('next.reader.back'),
          previous: t('next.reader.previous'),
          next: t('next.reader.next'),
          progress: t('next.reader.position'),
          showControls: t('next.reader.hintShowControls'),
        },
        direction: value.metadata?.direction ?? 'ltr',
        tapTurnEnabled: true,
        showPageArrows: true,
        actions: [],
        chapter: value.location?.chapter,
        percent: value.location ? defaultI18n.percent(value.location.progression) : undefined,
      })}
      onBack={handleClose}
    />
  </div>;
}

/** -in points at is not answering. The
 * page waits on the bootstrap's own retries, so the countdown is the real one
 * and Try again now asks immediately. Identity, access and version failures
 * never reach this page; they keep the ordinary error path. */
export function LaunchUnreachableScreen({facts, connected, onContinue, onOfflineUse, onRetry, onSwitchServer, now: fixedNow}: {
  facts: LaunchUnreachable;
  /** The server answers again, and this page stays only for what is playing or open on it. */
  connected?: boolean;
  onContinue?: () => void;
  /** Told when a download starts or stops playing here, or a book is opened or closed. */
  onOfflineUse?: (using: boolean) => void;
  onRetry: () => void;
  onSwitchServer: () => void;
  /** Test seam only; the app always reads the real clock. */
  now?: number;
}) {
  const width = useShellWidth(), [tick, setTick] = useState(() => Date.now());
  const offlinePort = useOfflineDownloads() as ExtendedOfflinePort | undefined;
  const [offline, setOffline] = useState(() => offlinePort?.snapshot());
  const [playing, setPlaying] = useState<LocalAudioState | undefined>(() => offlinePort?.playback?.());
  const [openBook, setOpenBook] = useState<OfflineBookHandle | undefined>();
  // One stable callback: an inline ref would release and retire the host on every render.
  const attachSurface = offlinePort?.attachSurface;
  const surfaceRef = useCallback((element: HTMLVideoElement | null) => { attachSurface?.(element); }, [attachSurface]);
  useEffect(() => {
    if (!offlinePort) { setOffline(undefined); setPlaying(undefined); setOpenBook(undefined); return; }
    const sync = () => { setOffline(offlinePort.snapshot()); setPlaying(offlinePort.playback?.()); };
    sync();
    return offlinePort.subscribe(sync);
  }, [offlinePort]);
  const now = fixedNow ?? tick, waiting = !facts.retrying;
  const computerOffline = facts.category === 'offline' || globalThis.navigator?.onLine === false;
  useEffect(() => {
    if (!waiting || fixedNow !== undefined) return;
    const timer = setInterval(() => setTick(Date.now()), 250);
    return () => clearInterval(timer);
  }, [waiting, fixedNow]);
  const groups = useMemo(() => groupOfflineRows(offline?.items ?? []), [offline?.items]);
  const openItem = (row: ExtendedRow) => {
    const isBook = row.mediaKind === 'book' || ['ebook', 'book', 'comic', 'issue'].includes(row.kind);
    if (isBook && offlinePort?.openBook) {
      void offlinePort.openBook(row.id).then(handle => setOpenBook(handle), () => {
        void offlinePort.play?.(row.id).catch(() => {});
      });
      return;
    }
    void offlinePort?.play?.(row.id).catch(() => {});
  };
  const activeAudio = playing && playing.phase !== 'idle';
  const using = !!openBook || playing?.phase === 'loading' || playing?.phase === 'playing' || playing?.phase === 'paused';
  useEffect(() => { onOfflineUse?.(using); }, [using, onOfflineUse]);
  // The page is going away: it can no longer keep anything open.
  useEffect(() => () => onOfflineUse?.(false), [onOfflineUse]);
  const controls = offlinePort?.controls;
  return <>
    {openBook && <OfflineBookReader handle={openBook} onClose={() => setOpenBook(undefined)} />}
    {offline && offline.items.length > 0 && <section className={styles.offlineDownloads} data-offline-downloads aria-label={t('next.shell.downloads')}>
      <h2>{t('next.shell.downloads')}</h2>
      {groups.map(group => <div key={group.key} data-offline-group={group.key}>
        <h3>{group.title}</h3>
        <ul>{group.items.map(row => {
          const isBook = row.mediaKind === 'book' || ['ebook', 'book', 'comic', 'issue'].includes(row.kind);
          const epCode = row.kind === 'episode' && row.number != null
            ? (row.groupNumber != null ? t('next.kit.episodeCode', {season: row.groupNumber, episode: row.number}) : t('title.episodeOnly', {episode: row.number}))
            : undefined;
          return <li key={row.id} data-playing={playing?.phase === 'playing' && playing.itemId === row.itemId || undefined}>
            <OfflineThumb id={row.id} revision={row.revision} port={offlinePort} />
            <b>{row.title}</b>
            {epCode ? <span>{epCode}</span> : null}
            {row.artist ? <span>{row.artist}</span> : null}
            {(offlinePort?.play || (isBook && offlinePort?.openBook)) ? <button type="button" onClick={() => openItem(row)}>
              {isBook ? t('next.cards.read') : t('next.controls.play')}
            </button> : null}
          </li>;
        })}</ul>
      </div>)}
      <button type="button" onClick={() => { void offlinePort?.openFolder().catch(() => {}); }}>{t('next.saved.folder')}</button>
    </section>}
    {activeAudio && controls && <LocalAudioControls state={playing} controls={controls} />}
    {offlinePort?.attachSurface && <div className={styles.offlinePlayer} data-offline-playback data-offline-playing={playing?.phase === 'playing' || undefined} data-media-surface data-native-video-active="true">
      <video ref={surfaceRef} playsInline preload="none" aria-label={t('next.dock.nowPlaying')} />
    </div>}
    {connected ? <StateLayout className={styles.page} backdrop={{kind: 'colour', shape: width < 600 ? 'top' : 'side'}} tone="healthy" icon="i-check"
      chrome={<img className={bootStyles.stateBrand} src={wordmark} alt={t('next.platform.appName')} decoding="async"/>}
      contentStyle={{top: width >= 1024 ? 500 : 250}}
      title={t('web.claim.connectedTitle')}
      primary={{id: 'continue', label: t('next.states.goHome'), icon: 'i-home', onPress: () => onContinue?.()}} />
    : <StateLayout className={styles.page} backdrop={{kind: 'colour', shape: width < 600 ? 'top' : 'side'}} tone="warning" icon="i-srvoff"
      chrome={<img className={bootStyles.stateBrand} src={wordmark} alt={t('next.platform.appName')} decoding="async"/>}
      contentStyle={{top: width >= 1024 ? 500 : 250}}
      title={computerOffline ? t('next.boot.offline') : facts.serverName ? t('next.states.cantReach', {server: facts.serverName}) : t('next.states.cantReachServer')}
      retry={facts.retrying ? {progress: null, label: t('next.states.retrying')} : {progress: retryProgress(facts.startedAt, facts.nextRetryAt, now), label: t('next.states.retryIn', {seconds: retrySeconds(facts.nextRetryAt, now)})}}
      primary={{id: 'retry', label: t('next.states.tryNow'), icon: 'i-retry', onPress: onRetry, loading: facts.retrying}}
      secondary={width >= 600 ? {id: 'switch', label: t('next.states.switchServer'), icon: 'i-server', onPress: onSwitchServer} : undefined}
      links={width < 600 ? [{id: 'switch', label: t('next.states.switchServer'), onPress: onSwitchServer}] : undefined} />}
  </>;
}
