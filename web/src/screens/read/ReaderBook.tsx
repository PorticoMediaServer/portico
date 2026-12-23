import {ReaderHighlightsExport} from './ReaderHighlightsExport';
import type {ReadingAnnotationPort} from '@core/reading-annotations.ts';
import {randomId} from '@core/random-id.ts';
import {isReaderComicFormat, readingLocationFromReader, readerErrorCode, readerLocationFromReading} from '@portico/reader-core';
import {changeAnnotation, ReaderAnnotationActions, ReaderAnnotationList, useReaderAnnotations, useAnnotationLease, usePlaceEarlierCopies} from './ReaderAnnotations';
import {readingSearchStepIndex} from './search-step';
import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {defaultI18n} from '@i18n';
import type {ReadingPreferences, ReadingProgress} from '@portico/client-core';
import type {ReadingController, ReadingPublication, ReaderErrorCode, ReaderLocation, ReaderContentsTarget, ReaderSearchResult, ReaderTocItem} from '@portico/reader-core';
import {useShellWidth} from '../../shell/viewport';
import {useWindowHeight} from '../../kit/theme';
import {Skeleton, StateView} from '../../kit/states';
import {ReaderContents, ReaderPanel, ReaderPanelEmpty, type ReaderContentsEntry} from '../../kit/reader/ReaderPanel';
import {ReaderDisplayMark} from '../../kit/reader/ReaderDisplayMark';
import {ReaderSearch, type ReaderSearchHit} from '../../kit/reader/ReaderSearch';
import {readerToolbarOrder, readingDirection, type ReadDirection} from '../../kit/reader/interaction';
import {ReadReader} from './ReadReader';
import {ReadingDisplay} from './ReadingDisplay';
import {ReaderFirstRunHint} from './ReaderFirstRunHint';
import {ComicPageFooter, FixedPageFooter, FixedPageMenus, FixedPageZoom, FixedPageStrip, FixedPagesPanel, fixedPageZoomLabel} from './fixed-page';
import {readingDisplayCopy} from './display-copy';
import {readerBookPresentation, type ReaderEnvironment} from './native/tablet-presentation';
import type {ReaderMountAuthority} from './mount';
import type {ReaderChapterMark} from '../../kit/reader/ReaderChrome';
import fixedStyles from './fixed-page.module.css';
import {ReaderMatchNavigation} from './ReaderMatchNavigation';
import {ReaderBrowserHint} from './ReaderBrowserHint';
import {isImplicitJump, jumpBackPlace, nextJumpBack, sameReaderPlace, type ReaderJumpBack, type ReaderJumpKind} from './jump-back';
import {Menu, ToastHost, type ToastData} from '../../kit/overlays';
import {ReaderTitleItems, ReaderVersionDialog, useReaderTitleMark, type ReaderTitle} from './ReaderTitleMenu';
import {readingDuration} from '@core/reading-manifest-facts.ts';
const {t} = defaultI18n;
const directionIcon = (direction: ReadDirection): 'i-rtl' | 'i-ltr' | 'i-vscroll' => direction === 'rtl' ? 'i-rtl' : direction === 'vertical' ? 'i-vscroll' : 'i-ltr';
/** Real outline boundaries, including nested chapters; coincident starts draw one tick. */
export function readerChapterMarks(items: readonly ReaderTocItem[], location?: ReaderLocation): readonly ReaderChapterMark[] {
  const outline: ReaderTocItem[] = [];
  const visit = (entries: readonly ReaderTocItem[]) => {for (const entry of entries) {
    const start = entry.location.progression;
    if (Number.isFinite(start) && start >= 0 && start <= 1) outline.push(entry);
    if (entry.children) visit(entry.children);
  }};
  visit(items);
  outline.sort((left, right) => left.location.progression - right.location.progression);
  const boundaries = outline.filter((entry, index) => index === 0 || entry.location.progression !== outline[index - 1].location.progression);
  return boundaries.map((item, index) => {
    const start = item.location.progression, end = boundaries[index + 1]?.location.progression ?? 1;
    return {id: item.id, start, end, current: location && location.format === item.location.format
      ? location.progression >= start && location.progression < end : undefined};
  });
}
/** Fixed page ordinals/counts are actual renderer facts, never inferred EPUB pages. */
export function readerPagePosition(location: ReaderLocation | null, count: number | undefined): string | undefined {
  if (!location) return;
  if (location.format !== 'epub' && count !== undefined && Number.isSafeInteger(count) && count > 0) {
    return t('next.reader.pageOf', {page: location.pageLabel ?? defaultI18n.number(location.page + 1), count: defaultI18n.number(count)});
  }
  return location.pageLabel ? t('next.reader.pageLabel', {page: location.pageLabel}) : undefined;
}
/** Use actual ordered outline positions and the live location, without inventing read/completion facts. */
export function readerCurrentContentsId(items: readonly ReaderTocItem[], location: ReaderLocation | null): string | undefined {
  if (!location || !Number.isFinite(location.progression)) return;
  const flat: ReaderTocItem[] = [];
  const visit = (entries: readonly ReaderTocItem[]) => {for (const entry of entries) {flat.push(entry); if (entry.children) visit(entry.children);}};
  visit(items);
  let current: ReaderTocItem | undefined;
  for (const item of flat) {
    if (item.location.format !== location.format || !Number.isFinite(item.location.progression)) return;
    if (item.location.progression <= location.progression && (!current || item.location.progression > current.location.progression)) current = item;
  }
  // Equal starts are ambiguous (for example a parent and its first child).
  if (!current) return;
  const start = current.location.progression;
  if (flat.filter(item => item.location.progression === start).length === 1) return current.id;
}
/** The pause in typing after which a book is searched. */
const searchPauseMs = 250;
type ReaderSearchScope = Readonly<{query: string; active: boolean; abort: AbortController}>;
export type ReaderBookState = Readonly<{publication: ReadingPublication; controller: ReadingController; authority: ReaderMountAuthority; location?: ReaderLocation; contentsTarget?: ReaderContentsTarget; annotations?: ReadingAnnotationPort;
  /** The book behind the reader, for its ⋯ More. */
  title?: ReaderTitle;
  /** The whole book's reading time at one ordinary pace, for the time left in it. */
  estimatedSeconds?: number;
  /** How far through the person was in another file of this book (a replaced file, another version). */
  near?: number;
  /** Told when the book has landed near that place, so moving on from there is saved. */
  landed?: () => void}>;
/** A place saved in another file of this book cannot be used exactly; the book opens as far
 * through as it was instead. */
export const readerNear = (saved: ReadingProgress): number | undefined => saved.progress?.stale ? saved.progress.location.progression : undefined;

export function ReaderBook({book, active, reportError, onBack, onOpenSettings, environment = 'web', crease, saveHighlights, hintSeen, onHintSeen}: {/** The app's own memory of the first-run hint, where this page's storage is off. */ hintSeen?: boolean; onHintSeen?: () => void; saveHighlights?: (revision: number, signal: AbortSignal) => Promise<'saved' | 'cancelled'>; environment?: ReaderEnvironment; book: ReaderBookState; active: boolean; reportError: (error: unknown) => void; onBack: () => void; onOpenSettings: () => void; /** Actual vertical book fold for this window, or absent. */ crease?: Readonly<{left: number; right: number}>}) {
  const {controller, publication, authority, title} = book;
  const mark = useReaderTitleMark(title, () => authority.isCurrent(), reportError), [versions, setVersions] = useState(false);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot), width = useShellWidth(), height = useWindowHeight();
  // In the app, a book the engine can't read hands the reader back to the app's own page (clear of the status bar, Back and
  // Try again); the page below has neither, and its bar is hidden while the book fails.
  useEffect(() => {if (environment === 'native' && snapshot.status === 'error') reportError({code: 'reading_unavailable'});}, [environment, snapshot.status, reportError]);
  const [panel, updatePanel] = useState<'display' | 'contents' | 'search'>(), [query, setQuery] = useState('');
  const [fixedMenu, setFixedMenu] = useState<'zoom' | 'direction' | 'more'>();
  const [fixedPane, updateFixedPane] = useState<'contents' | 'pages' | 'bookmarks' | 'highlights'>('contents');
  const annotationPanel=useRef(new AbortController());
  const setPanel=(next:typeof panel)=>{annotationPanel.current.abort();annotationPanel.current=new AbortController();updatePanel(next);};
  const setFixedPane=(next:typeof fixedPane)=>{annotationPanel.current.abort();annotationPanel.current=new AbortController();updateFixedPane(next);};
  const zoomAnchor = useRef<HTMLButtonElement>(null), directionAnchor = useRef<HTMLButtonElement>(null), moreAnchor = useRef<HTMLButtonElement>(null);
  const fixed = publication.format !== 'epub', comic = isReaderComicFormat(publication.format);
  const notes = useReaderAnnotations(book.annotations, controller, authority, active, snapshot.status === 'ready');
  const annotationLease=useAnnotationLease(notes.service);
  // Earlier-copy highlights whose words are found in this copy, for this open.
  const placed = usePlaceEarlierCopies(notes.service, controller, active && snapshot.status === 'ready', publication.source.id + ':' + publication.source.revision);
  // The profile's highlights made in this file are drawn in the page, and
  // those from an earlier copy where their words were found.
  useEffect(() => {
    controller.setMarks(notes.state.entries.flatMap(entry => {
      const at = entry.earlierCopy ? placed.get(entry.id) : entry.location;
      if (entry.kind !== 'highlight' || !entry.colour || !at) return [];
      try {return [{id: entry.id, colour: entry.colour, location: readerLocationFromReading(at), ...(entry.rects && !entry.earlierCopy ? {rects: entry.rects} : {})}];}
      catch {return [];}
    }));
  }, [controller, notes.state.entries, placed]);
  const listSignal=annotationPanel.current.signal;
  if(!active)annotationPanel.current.abort();
  useLayoutEffect(()=>{const original=annotationPanel.current;return()=>original.abort();},[]);
  const [hits, setHits] = useState<readonly ReaderSearchResult[]>([]), [searching, setSearching] = useState(false), [currentHit, setCurrentHit] = useState<string>();
  // Taught once per browser, never re-shown after Got it.
  const hintKey = 'portico.reader.tapZonesHint.v1';
  const [hint, setHint] = useState(() => {if (hintSeen !== undefined) return !hintSeen; try {return !globalThis.localStorage?.getItem(hintKey);} catch {return true;}});
  const hintDone = useRef(onHintSeen); hintDone.current = onHintSeen;
  const dismissHint = useCallback(() => {
    setHint(false); hintDone.current?.();
    try {globalThis.localStorage?.setItem(hintKey, '1');} catch { /* Disabled storage simply keeps the hint dismissed for this mount. */ }
  }, []);
  const [hitsQuery, setHitsQuery] = useState('');
  const queryRef = useRef(query); queryRef.current = query;
  const searchMove = useRef<object | undefined>(undefined);
  const activeRef = useRef(active); activeRef.current = active;
  const [searchScope, setSearchScope] = useState<ReaderSearchScope>();
  // A search that failed belongs to the scope it ran in; Try again makes a fresh scope for the same words.
  const [searchFailed, setSearchFailed] = useState<ReaderSearchScope>(), [searchRetry, setSearchRetry] = useState(0);
  const searchScopeRef = useRef<ReaderSearchScope | undefined>(undefined);
  const [hitsScope, setHitsScope] = useState<ReaderSearchScope>();
  const visibleHits = hitsQuery === query && hitsScope === searchScope ? hits : [];
  // While other words are being looked for, the last matches stay on screen; they cannot be opened.
  const updating = hits.length > 0 && !!query.trim() && hitsScope !== searchScope && searchFailed !== searchScope;
  useLayoutEffect(() => {
    const scope: ReaderSearchScope = Object.freeze({query, active, abort: new AbortController()});
    searchScopeRef.current = scope; setSearchScope(scope);
    return () => {scope.abort.abort(); if (searchScopeRef.current === scope) searchScopeRef.current = undefined;};
  }, [query, active, controller, authority, publication, searchRetry]);
  const changeQuery = (next: string) => {
    const scope = searchScope;
    if (!scope || searchScopeRef.current !== scope || !activeRef.current || queryRef.current !== query || next === query) return;
    // Retire queued/in-flight commands before the input state can be replaced.
    scope.abort.abort(); setQuery(next);
  };
  const anchor = useRef<HTMLButtonElement>(null);
  const contentsError = useRef(reportError); contentsError.current = reportError;
  const [jumpBack, setJumpBack] = useState<ReaderJumpBack | null>(null);
  const jumpIdRef = useRef(0);
  const lastLocationRef = useRef<Readonly<{sourceId?: string; sourceRevision?: string; location: ReaderLocation}> | null>(null);
  const pendingJumpRef = useRef<Readonly<{from: ReaderLocation; kind: ReaderJumpKind}> | null>(null);
  const suppressJumpRef = useRef(false);
  const normalTurnUntilRef = useRef(0);
  const markNormalTurn = useCallback(() => {
    pendingJumpRef.current = null;
    normalTurnUntilRef.current = Date.now() + 1500;
  }, []);
  const recordJump = useCallback((from: ReaderLocation | null | undefined, kind: ReaderJumpKind = 'jump') => {
    if (!from) return;
    pendingJumpRef.current = {from, kind};
  }, []);
  useEffect(() => controller.subscribeSurfaceInput(input => {
    if (input.kind === 'turned') markNormalTurn();
  }), [controller, markNormalTurn]);
  useEffect(() => {
    lastLocationRef.current = null;
    pendingJumpRef.current = null;
    suppressJumpRef.current = false;
    setJumpBack(null);
  }, [publication.source.id, publication.source.revision]);
  useEffect(() => {
    if (snapshot.status !== 'ready' || !snapshot.location || snapshot.sourceId !== publication.source.id || snapshot.sourceRevision !== publication.source.revision) return;
    const next = snapshot.location, previous = lastLocationRef.current;
    const sameSource = previous?.sourceId === snapshot.sourceId && previous?.sourceRevision === snapshot.sourceRevision;
    lastLocationRef.current = {sourceId: snapshot.sourceId, sourceRevision: snapshot.sourceRevision, location: next};
    if (suppressJumpRef.current) {suppressJumpRef.current = false; pendingJumpRef.current = null; return;}
    const pending = pendingJumpRef.current;
    if (pending) {
      if (!sameReaderPlace(pending.from, next)) {
        pendingJumpRef.current = null;
        setJumpBack(current => nextJumpBack(current, pending.from, pending.kind, ++jumpIdRef.current));
      }
      return;
    }
    if (sameSource && previous && Date.now() > normalTurnUntilRef.current && isImplicitJump(previous.location, next)) {
      setJumpBack(current => nextJumpBack(current, previous.location, 'link', ++jumpIdRef.current));
    }
  }, [snapshot.status, snapshot.location, snapshot.sourceId, snapshot.sourceRevision, publication.source.id, publication.source.revision]);
  const returnToPreviousLocation = useCallback(() => {
    const target = jumpBack?.location, current = controller.getSnapshot();
    setJumpBack(null);
    if (!target || !active || !authority.isCurrent() || publication.signal.aborted || current.status !== 'ready'
      || current.sourceId !== publication.source.id || current.sourceRevision !== publication.source.revision) return;
    suppressJumpRef.current = true;
    pendingJumpRef.current = null;
    void controller.navigate({kind: 'location', location: target}).catch(error => {
      suppressJumpRef.current = false;
      if (authority.isCurrent()) reportError(error);
    });
  }, [jumpBack, controller, active, authority, publication, reportError]);
  useEffect(() => {
    const target = book.contentsTarget;
    if (!target) return;
    const operation = new AbortController(); let applied = false;
    const apply = () => {
      if (applied || operation.signal.aborted || controller.getSnapshot().status !== 'ready' || !authority.isCurrent()) return;
      applied = true;
      try {
        const current = publication.contentsTarget(target.index);
        if (current.sourceId !== target.sourceId || current.sourceRevision !== target.sourceRevision) throw new Error('source_changed');
        suppressJumpRef.current = true;
        void controller.navigateContents(current, operation.signal).catch(error => {
          suppressJumpRef.current = false;
          if (!operation.signal.aborted && authority.isCurrent()) contentsError.current(error);
        });
      } catch (error) {if (authority.isCurrent()) contentsError.current(error);}
    };
    const off = controller.subscribe(apply); apply();
    return () => {operation.abort(); off();};
  }, [book.contentsTarget, publication, authority, controller]);
  // A place from another file of this book opens as far through this one, and says so.
  const [nearNotice, setNearNotice] = useState<ToastData | null>(null);
  const {near, landed} = book;
  useEffect(() => {
    if (near === undefined) return;
    const operation = new AbortController(); let applied = false;
    const apply = () => {
      if (applied || operation.signal.aborted || controller.getSnapshot().status !== 'ready' || !authority.isCurrent()) return;
      applied = true;
      suppressJumpRef.current = true;
      void controller.navigate({kind: 'progression', value: near}, operation.signal)
        .then(() => {if (!operation.signal.aborted && authority.isCurrent()) setNearNotice({id: 'near', message: t('next.reader.openedNear')});})
        .catch(error => {suppressJumpRef.current = false; if (!operation.signal.aborted && authority.isCurrent()) contentsError.current(error);})
        .finally(() => {if (!operation.signal.aborted) landed?.();});
    };
    const off = controller.subscribe(apply); apply();
    return () => {operation.abort(); off();};
  }, [near, landed, authority, controller]);
  const engineError = useCallback((code: ReaderErrorCode) => reportError({code}), [reportError]);
  const layout = readerBookPresentation(width, environment, height), {presentation} = layout;
  const compactDocument = publication.format === 'pdf' && presentation === 'phone';
  useEffect(() => {if (!active) {setPanel(undefined); setFixedMenu(undefined); pendingJumpRef.current = null; suppressJumpRef.current = false; setJumpBack(null);}}, [active]);
  const navigate = (location: ReaderLocation) => {
    const current = controller.getSnapshot();
    if (!active || !authority.isCurrent() || publication.signal.aborted || current.status !== 'ready'
      || current.sourceId !== publication.source.id || current.sourceRevision !== publication.source.revision) return;
    if (current.location && !sameReaderPlace(current.location, location)) recordJump(current.location, 'jump');
    void controller.navigate({kind: 'location', location}).catch(reportError);
    if (presentation === 'phone') setPanel(undefined);
  };
  useEffect(() => {
    const scope = searchScope;
    const accept = (found: readonly ReaderSearchResult[]) => {setHits(found); setHitsQuery(query); setHitsScope(scope);};
    setCurrentHit(undefined);
    // The words have just changed: their own scope arrives in this same commit.
    if (active && query.trim() && scope && searchScopeRef.current !== scope) return;
    if (!scope || searchScopeRef.current !== scope || scope.query !== query || !scope.active || scope.abort.signal.aborted || !active || !query.trim()
      || snapshot.status !== 'ready' || snapshot.sourceId !== publication.source.id || snapshot.sourceRevision !== publication.source.revision) {accept([]); setSearching(false); return;}
    const life = new AbortController(), signal = AbortSignal.any([life.signal, scope.abort.signal]); let queryCurrent = true;
    setSearching(true);
    // Each letter typed would otherwise start a reading of the whole book and throw the last one away.
    const timer = setTimeout(() => void (async () => {
      const found: ReaderSearchResult[] = [];
      for await (const hit of controller.search(query, {signal, limit: 100})) {
        if (!queryCurrent || searchScopeRef.current !== scope || signal.aborted || queryRef.current !== query || !authority.isCurrent()) return;
        found.push(hit); accept([...found]);
      }
      if (queryCurrent && searchScopeRef.current === scope && !found.length) accept([]);
      // Iterator exhaustion can be a bounded indexed-search stop. It does not
      // establish a complete book-wide count or a no-matches claim.
    // A search that can't finish (the bridge busy with the book's own reads, a page that wouldn't load) says so in the
    // search panel with Try again. It never ends the reader: the book open behind it is still fine.
    })().catch(() => {if (queryCurrent && searchScopeRef.current === scope && !signal.aborted && authority.isCurrent()) setSearchFailed(scope);})
      .finally(() => {if (queryCurrent && searchScopeRef.current === scope) setSearching(false);}), searchPauseMs);
    return () => {queryCurrent = false; clearTimeout(timer); life.abort();};
  }, [searchScope, controller, authority, active, query, reportError, snapshot.status, snapshot.sourceId, snapshot.sourceRevision, publication]);
  const openSearchHit = (hit: ReaderSearchResult) => {
    const scope = searchScope, current = controller.getSnapshot();
    if (!hit.location || !scope || searchScopeRef.current !== scope || scope.abort.signal.aborted || !activeRef.current || searchMove.current || queryRef.current !== query || !visibleHits.includes(hit) || !active || !authority.isCurrent()
      || publication.signal.aborted || current.status !== 'ready' || current.sourceId !== publication.source.id
      || current.sourceRevision !== publication.source.revision) return;
    const operation = {}; searchMove.current = operation;
    if (current.location && !sameReaderPlace(current.location, hit.location)) recordJump(current.location, 'jump');
    void controller.navigateSearchResult(hit, scope.abort.signal).then(() => {
      const accepted = controller.getSnapshot();
      if (searchScopeRef.current !== scope || scope.abort.signal.aborted || searchMove.current !== operation || queryRef.current !== query || !activeRef.current || !authority.isCurrent() || publication.signal.aborted
        || accepted.status !== 'ready' || accepted.sourceId !== publication.source.id || accepted.sourceRevision !== publication.source.revision) return;
      setCurrentHit(hit.id);
      if (presentation === 'phone') setPanel(undefined);
    }).catch(error => {if (searchScopeRef.current === scope && !scope.abort.signal.aborted && queryRef.current === query && activeRef.current && authority.isCurrent() && !publication.signal.aborted) reportError(error);})
      .finally(() => {if (searchMove.current === operation) searchMove.current = undefined;});
  };
  const stepSearch = (direction: 'previous' | 'next') => {
    if (queryRef.current !== query) return;
    // Display-only indexed excerpts stay visible, but stepping can only choose
    // hits whose exact source/quote mapping produced a real location.
    const navigable = visibleHits.filter(hit => hit.location !== undefined);
    const index = readingSearchStepIndex(navigable.length, navigable.findIndex(hit => hit.id === currentHit), direction);
    const next = index === undefined ? undefined : navigable[index];
    if (next) openSearchHit(next);
  };
  const currentContentsId = snapshot.status === 'ready' && snapshot.sourceId === publication.source.id && snapshot.sourceRevision === publication.source.revision
    ? readerCurrentContentsId(snapshot.toc, snapshot.location) : undefined;
  const contents = (items: readonly ReaderTocItem[]): readonly ReaderContentsEntry[] => items.map(item => ({id: item.id, label: item.label,
    page: item.location.pageLabel, current: item.id === currentContentsId,
    remaining: item.id === currentContentsId && snapshot.location?.pagesLeftInSection !== undefined
      ? t('next.reader.sectionRemaining', {count: snapshot.location.pagesLeftInSection}) : undefined, onNavigate: () => navigate(item.location), children: item.children ? contents(item.children) : undefined}));
  const searchHits: ReaderSearchHit[] = (updating ? hits : visibleHits).map(hit => {
    const match = hit.match;
    const context = !match ? [{text: hit.excerpt}] : [{text: hit.excerpt.slice(0, match.start)},
      {text: hit.excerpt.slice(match.start, match.start + match.length), match: true}, {text: hit.excerpt.slice(match.start + match.length)}];
    return {id: hit.id, chapter: hit.chapter, page: hit.location?.pageLabel, context, ...(hit.location && !updating ? {onNavigate: () => openSearchHit(hit)} : {})};
  });
  const annotationPane = notes.service && (fixedPane === 'bookmarks' || fixedPane === 'highlights') ? fixedPane : undefined;
  const panelContent = !active ? undefined : panel === 'contents' ? <ReaderPanel label={t('next.reader.contents')} returnFocusRef={anchor}
    tabs={[...(!fixed || snapshot.toc.length > 0 ? [{id:'contents',label:t('next.reader.contents')}] : []), ...(fixed ? [{id:'pages',label:t('next.reader.pagesStrip')}] : []),
      ...(notes.service ? [{id:'bookmarks',label:t('next.reader.bookmarks')},{id:'highlights',label:t('next.reader.highlights')}] : [])]}
    selected={annotationPane ?? (fixed && !snapshot.toc.length ? 'pages' : fixedPane === 'pages' ? 'pages' : 'contents')}
    onSelect={selected => {if (selected === 'bookmarks' || selected === 'highlights' || selected === 'pages' || selected === 'contents') setFixedPane(selected);}} onClose={() => setPanel(undefined)} footer={(environment === 'web' || !!saveHighlights) && annotationPane === 'highlights' && notes.service ? <ReaderHighlightsExport key={publication.source.id + publication.source.revision} service={notes.service} signal={listSignal} nativeSave={environment === 'native' ? saveHighlights : undefined} title={publication.metadata.title} author={publication.metadata.author} reportError={reportError}/> : undefined}>
    {annotationPane && notes.service ? <ReaderAnnotationList key={fixedPane} placed={placed} signal={listSignal} kind={annotationPane === 'bookmarks' ? 'bookmark' : 'highlight'} service={notes.service} state={notes.state} controller={controller} reportError={reportError} onJump={from => recordJump(from, 'jump')}/>
      : !fixed || snapshot.toc.length > 0 && fixedPane === 'contents' ? snapshot.toc.length > 0 || snapshot.status !== 'ready' ? <ReaderContents entries={contents(snapshot.toc)}/>
        : <ReaderPanelEmpty>{t('next.reader.contentsEmpty')}</ReaderPanelEmpty>
        : <FixedPagesPanel controller={controller} authority={authority} format={publication.format} reportError={engineError} onJump={recordJump} onNavigate={() => {if (presentation === 'phone') setPanel(undefined);}}/>}
  </ReaderPanel>
    : panel === 'search' ? <ReaderPanel label={t('next.reader.search')} returnFocusRef={anchor} tabs={[{id: 'search', label: t('next.reader.search')}]}
      selected="search" onSelect={() => {}} onClose={() => setPanel(undefined)}><ReaderSearch query={query} onQuery={changeQuery} hits={searchHits} current={currentHit} loading={searching || updating}
        resultSummary={searchFailed && searchFailed === searchScope && !searching ? t('next.reader.searchFailed')
          : hitsQuery === query && query.trim() && !searching && visibleHits.length > 0 ? t('next.reader.matchesShown', {count: visibleHits.length}) : undefined}
        retry={searchFailed && searchFailed === searchScope && !searching ? {label: t('next.states.tryAgain'), onPress: () => {
          if (searchScopeRef.current === searchFailed && activeRef.current && authority.isCurrent()) {setSearchFailed(undefined); setSearchRetry(value => value + 1);}
        }} : undefined}
        onStep={visibleHits.some(hit => hit.location !== undefined) ? stepSearch : undefined}
        copy={{search: t('next.reader.search'), clear: t('next.reader.clear'), move: t('next.reader.move'), wholeWords: t('next.reader.wholeWords')}}/></ReaderPanel>
      : panel === 'display' ? <ReadingDisplay controller={controller} authority={authority} copy={readingDisplayCopy(defaultI18n, presentation, 7)}
        scale={{min: 1, max: 7, step: 1, ticks: [1, 2, 3, 4, 5, 6, 7]}} presentation={presentation} popover={layout.displayPopover} label={t('next.reader.display')}
        open onOpenChange={open => {if (!open) setPanel(undefined);}} anchorRef={anchor} reportError={code => reportError({code})}
        onOpenSettings={() => {setPanel(undefined); onOpenSettings();}}/> : undefined;
  const activeToast: ToastData | null = jumpBack
    ? {id: `jump-back-${jumpBack.id}`, message: t('next.reader.returnToPlace', {place: jumpBackPlace(jumpBack.location, page => t('next.reader.pageLabel', {page}), value => defaultI18n.percent(value), value => defaultI18n.number(value))}),
      action: {label: t('next.reader.goBack'), icon: 'i-left', onAction: returnToPreviousLocation}, durationMs: 10_000}
    : nearNotice;
  return <><ReadReader<ReadingPreferences> controller={controller} source={publication.source} format={publication.format} initialLocation={book.location} crease={crease}
    metadata={publication.metadata} signal={publication.signal} authority={authority} reportError={engineError} onBack={onBack}
    onBeforeTurn={markNormalTurn} onBeforeSeek={from => recordJump(from, 'scrub')}
    state={state => state.status === 'error' ? <StateView title={t('next.states.pageFailed')} body={t('next.states.pageFailedBody')}/> : <Skeleton height="100%"/>}
    presentation={value => ({copy: {back: t('next.reader.back'), previous: t('next.reader.previous'), next: t('next.reader.next'), progress: t('next.reader.position'), showControls: t('next.reader.hintShowControls')},
      holdOpen: fixedMenu !== undefined, presentation,
      direction: readingDirection(comic, value.preferences.comicDirection, value.metadata?.direction), tapTurnEnabled: value.preferences.tapToTurn, showPageArrows: layout.showPageArrows,
      chapters: readerChapterMarks(value.toc, value.location ?? undefined),
      chapter: value.location?.chapter, pages: readerPagePosition(value.location, value.metadata?.pageCount),
      remainingInSection: value.location?.pagesLeftInSection === undefined ? undefined : t('next.reader.sectionRemaining', {count: value.location.pagesLeftInSection}),
      hint: presentation === 'phone' && hint && !panel && value.status === 'ready' && value.preferences.tapToTurn && value.selection === null ? <ReaderFirstRunHint onDone={dismissHint} swipe={publication.format === 'epub' && value.preferences.layout === 'pages'}
        direction={readingDirection(comic, value.preferences.comicDirection, value.metadata?.direction) === 'rtl' ? 'rtl' : 'ltr'}/> : undefined,
      percent: value.location ? defaultI18n.percent(value.location.progression) : undefined,
      remainingInBook: value.location && book.estimatedSeconds ? t('next.reader.leftInBook', {duration: defaultI18n.duration(readingDuration(book.estimatedSeconds * (1 - value.location.progression)))}) : undefined,
      searchNavigation: active && value.status === 'ready' && value.sourceId === publication.source.id && value.sourceRevision === publication.source.revision && presentation === 'phone' && currentHit && visibleHits.some(hit => hit.id === currentHit)
        ? <ReaderMatchNavigation query={query} onStep={stepSearch} onClose={() => changeQuery('')}/> : undefined, panel: panelContent, panelReflows: layout.panelReflows(panel),
      fixedPageFooter: comic ? <ComicPageFooter controller={controller} authority={authority} format={publication.format} reportError={engineError} onJump={recordJump} crease={crease} presentation={presentation}/>
        : compactDocument ? <FixedPageFooter controller={controller} authority={authority} format={publication.format} reportError={engineError} onJump={recordJump}
        pages={readerPagePosition(value.location, value.metadata?.pageCount)} chapters={readerChapterMarks(value.toc, value.location ?? undefined)}
        onPages={() => {setFixedPane('pages'); setPanel('contents');}} onContents={() => {setFixedPane('contents'); setPanel('contents');}}
        onFit={element => {zoomAnchor.current = element; setFixedMenu(fixedMenu === 'zoom' ? undefined : 'zoom');}}/> : undefined,
      fixedPageZoom: publication.format === 'pdf' && value.location && value.location.format !== 'epub' && value.location.viewport
        ? <FixedPageZoom controller={controller} authority={authority} format={publication.format} reportError={engineError} viewport={value.location.viewport} presentation={presentation}/> : undefined,
      fixedPageStrip: publication.format === 'pdf' && !compactDocument ? <FixedPageStrip controller={controller} authority={authority} format={publication.format} reportError={engineError} onJump={recordJump}/> : undefined,
      onPanelDismiss: () => setPanel(undefined), actions: readerToolbarOrder([
        ...(compactDocument ? [{id: 'search', label: t('next.reader.search'), icon: 'i-search' as const, expanded: panel === 'search', onPress: (element: HTMLButtonElement) => {anchor.current = element; setPanel(panel === 'search' ? undefined : 'search');}}] : []),
        ...(notes.service ? [{id:'bookmark',label:t('next.reader.addBookmark'),icon:'i-bookmark' as const,
          disabled:notes.state.loading || notes.state.saving || notes.state.revision === undefined || !value.location,
          onPress:()=>{if (!notes.service?.current() || controller.getSnapshot() !== value || !value.location) return;
            if(annotationLease&&!annotationLease.retired)void changeAnnotation(notes.service,{id:randomId(),kind:'bookmark',location:readingLocationFromReader(value.location),text:'',note:'',colour:''},{revision:notes.state.revision,signal:annotationLease.life.signal,isCurrent:()=>!annotationLease.retired&&authority.isCurrent()&&controller.getSnapshot()===value}).catch(error=>{if(!annotationLease.retired)reportError(error);});}}] : []),
        ...(!compactDocument ? [{id: 'contents', label: t('next.reader.contents'), icon: 'i-chapters' as const, expanded: panel === 'contents', onPress: (element: HTMLButtonElement) => {anchor.current = element; setPanel(panel === 'contents' ? undefined : 'contents');}}] : []),
        ...(!comic && !compactDocument ? [{id: 'search', label: t('next.reader.search'), icon: 'i-search' as const, expanded: panel === 'search', onPress: (element: HTMLButtonElement) => {anchor.current = element; setPanel(panel === 'search' ? undefined : 'search');}}] : []),
        ...(publication.format === 'epub' ? [{id: 'display', label: t('next.reader.displayAction'), text: <ReaderDisplayMark sample={t('next.reader.sample')}/>, expanded: panel === 'display', onPress: (element: HTMLButtonElement) => {anchor.current = element; setPanel(panel === 'display' ? undefined : 'display');}}] : []),
        ...(compactDocument || title ? [{id: 'more', label: t('next.controls.more'), icon: 'i-more' as const, expanded: fixedMenu === 'more',
          onPress: (element: HTMLButtonElement) => {moreAnchor.current = element; setFixedMenu(fixedMenu === 'more' ? undefined : 'more');}}] : []),
        ...(fixed && presentation !== 'phone' ? [...(comic ? [] : [{id: 'pages', label: t('next.reader.pagesStrip'), icon: 'i-thumbs' as const, disabled: value.status !== 'ready' || !value.metadata?.pageCount,
          expanded: panel === 'contents' && fixedPane === 'pages', onPress: () => {setFixedPane('pages'); setPanel('contents');}},
          {id: 'zoom-out', label: t('next.reader.zoomOut'), text: <span className={fixedStyles.zoomStep}>−</span>, disabled: value.status !== 'ready' || !value.zoom || value.zoom.scale <= .05,
            onPress: () => {if (value.status === 'ready' && value.zoom && authority.isCurrent() && controller.getSnapshot() === value) void controller.setZoom({kind: 'scale', value: Math.max(.05, Math.round(value.zoom.scale / 1.25 * 100) / 100)}).catch(error => {if (authority.isCurrent()) engineError(readerErrorCode(error));});}},
          {id: 'zoom-in', label: t('next.reader.zoomIn'), text: <span className={fixedStyles.zoomStep}>+</span>, disabled: value.status !== 'ready' || !value.zoom || value.zoom.scale >= 8,
            onPress: () => {if (value.status === 'ready' && value.zoom && authority.isCurrent() && controller.getSnapshot() === value) void controller.setZoom({kind: 'scale', value: Math.min(8, Math.round(value.zoom.scale * 1.25 * 100) / 100)}).catch(error => {if (authority.isCurrent()) engineError(readerErrorCode(error));});}},
          ]),
          {id: 'layout', label: t(value.preferences.twoPages ? 'next.reader.onePage' : 'next.reader.twoPages'), icon: 'i-spread' as const, pressed: value.preferences.twoPages, disabled: value.status !== 'ready' || !value.zoom,
            onPress: () => {if (value.status === 'ready' && value.zoom && authority.isCurrent() && controller.getSnapshot() === value) void controller.setOverride({twoPages: !value.preferences.twoPages}).catch(error => {if (authority.isCurrent()) engineError(readerErrorCode(error));});}}] : []),
        ...(fixed && !compactDocument ? [{id: 'zoom', label: t('next.reader.zoom'), text: <span className={fixedStyles.zoomLabel}>{fixedPageZoomLabel(value.zoom)}</span>, disabled: value.status !== 'ready' || !value.zoom,
          expanded: fixedMenu === 'zoom', onPress: (element: HTMLButtonElement) => {zoomAnchor.current = element; setFixedMenu(fixedMenu === 'zoom' ? undefined : 'zoom');}},
          ...(comic ? [{id: 'direction', label: t('next.reader.direction'), icon: directionIcon(readingDirection(comic, value.preferences.comicDirection, publication.metadata.direction)),
            expanded: fixedMenu === 'direction', onPress: (element: HTMLButtonElement) => {directionAnchor.current = element; setFixedMenu(fixedMenu === 'direction' ? undefined : 'direction');}}] : [])] : []),
        ...(layout.fullscreen && document.fullscreenEnabled ? [{id: 'fullscreen', label: t('next.reader.fullscreen'), icon: 'i-fs' as const, separatorBefore: true,
          onPress: (element: HTMLButtonElement) => {const root = element.closest<HTMLElement>('[data-reader-root]'); void (document.fullscreenElement ? document.exitFullscreen() : root?.requestFullscreen())?.catch(reportError);}}] : []),
      ], publication.format === 'epub' ? 'epub' : comic ? 'comic' : 'pdf')})}/>
    {active && <ReaderAnnotationActions service={notes.service} snapshot={snapshot} controller={controller} onSearch={!comic ? text => {changeQuery(text);setPanel('search');} : undefined} reportError={reportError}/>}
    {active && <ToastHost toast={activeToast} onDismiss={id => {if (id.startsWith('jump-back-')) setJumpBack(null); else setNearNotice(null);}}/>}
    {active && environment === 'web' && snapshot.status === 'ready' && <ReaderBrowserHint visible={presentation === 'phone' && !panel && !fixedMenu && !currentHit && snapshot.selection === null && !hint}/>}
    {active && fixed && <FixedPageMenus controller={controller} authority={authority} format={publication.format} reportError={engineError}
      open={fixedMenu} onOpenChange={setFixedMenu} anchorRef={zoomAnchor} directionRef={directionAnchor} moreRef={moreAnchor}
      titleItems={title ? <ReaderTitleItems title={title} mark={mark} onVersions={() => setVersions(true)} onClose={() => setFixedMenu(undefined)}/> : undefined} zoomInMore={compactDocument}/>}
    {/* A fixed-page book's More is the fixed-page menu above; a reflowable book's is this one. One menu either way. */}
    {active && title && !fixed && <Menu open={fixedMenu === 'more'} onOpenChange={open => setFixedMenu(open ? 'more' : undefined)} title={t('next.controls.more')} anchorRef={moreAnchor}>
      <ReaderTitleItems title={title} mark={mark} onVersions={() => setVersions(true)} onClose={() => setFixedMenu(undefined)}/></Menu>}
    {active && title && <ReaderVersionDialog title={title} open={versions} onOpenChange={setVersions} returnFocusRef={moreAnchor}/>}
  </>;
}

