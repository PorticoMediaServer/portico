import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {defaultI18n} from '@i18n';
import {randomId} from '@core/random-id.ts';
import {ReadingAnnotationService, type ReadingAnnotationState} from '@core/reading-annotation-service.ts';
import type {ReadingAnnotation, ReadingAnnotationContent, ReadingAnnotationPort} from '@core/reading-annotations.ts';
import {isReaderComicFormat, readingLocationFromReader, readerLocationFromReading, type ReadingController, type ReaderLocation, type ReaderSnapshot, type ReaderSelection, type ReaderTocItem} from '@portico/reader-core';
import type {ReadingPreferences} from '@portico/client-core';
import type {ReaderMountAuthority} from './mount';
import {Button} from '../../kit/controls';
import {Dialog} from '../../kit/overlays/Dialog';
import {Menu, MenuItem} from '../../kit/overlays';
import {ReaderAnnotations, ReaderBookmarks, ReaderPanelEmpty, ReaderPanelSection} from '../../kit/reader/ReaderPanel';
import styles from '../../kit/reader/annotations.module.css';
const t = defaultI18n.t;
const blank: ReadingAnnotationState = Object.freeze({entries: [], nextCursor: '', loading: false, saving: false});
const noSubscribe = () => () => {}, noSnapshot = () => blank;

export function useReaderAnnotations(port: ReadingAnnotationPort | undefined, controller: ReadingController, authority: ReaderMountAuthority, active: boolean, ready: boolean) {
  const [owned, setOwned] = useState<Readonly<{port: ReadingAnnotationPort; service: ReadingAnnotationService}>>();
  if (owned && (owned.port !== port || !active)) owned.service.dispose();
  useLayoutEffect(() => {
    if (!port || port.manifest.canAnnotate !== true || !active) return;
    const service = new ReadingAnnotationService(port, () => {
      const state = controller.getSnapshot();
      return authority.isCurrent() && state.sourceId === port.manifest.sourceId && state.sourceRevision === port.manifest.revision && state.status === 'ready';
    });
    setOwned({port, service});
    return () => service.dispose();
  }, [port, controller, authority, active]);
  const service = owned && owned.port === port && active ? owned.service : undefined;
  const state = useSyncExternalStore(service?.subscribe ?? noSubscribe, service?.getSnapshot ?? noSnapshot, noSnapshot);
  useEffect(() => {if (service && ready) void service.load();}, [service, ready]);
  // Without the list nothing can be marked, and only an open panel says so: read it again by itself for a while.
  const lost = !!service && ready && !!state.error && !state.loading && !state.saving && state.revision === undefined;
  const attempts = useRef<Readonly<{service: object; count: number}> | undefined>(undefined);
  useEffect(() => {
    if (!service) return;
    if (state.revision !== undefined) {attempts.current = undefined; return;}
    if (!lost) return;
    const count = attempts.current?.service === service ? attempts.current.count : 0, wait = reloadWaits[count];
    if (wait === undefined) return;
    const timer = setTimeout(() => {attempts.current = {service, count: count + 1}; void service.load();}, wait);
    return () => clearTimeout(timer);
  }, [service, lost, state.revision]);
  return {service, state};
}
/** How long to wait before each quiet reading of a list that could not be read. */
const reloadWaits: readonly number[] = [2000, 8000, 30_000, 60_000];
/** The annotations once nothing is loading or saving, or undefined when the book closes first. */
function settled(service: ReadingAnnotationService, signal: AbortSignal): Promise<ReadingAnnotationState | undefined> {
  return new Promise(resolve => {
    const check = () => {
      const state = service.getSnapshot();
      if (signal.aborted || !service.current()) {off(); resolve(undefined);}
      else if (!state.loading && !state.saving && state.revision !== undefined) {off(); resolve(state);}
    };
    const off = service.subscribe(check); signal.addEventListener('abort', check, {once: true}); check();
  });
}
/** The search reads at most this many matches; words found this often or more are not placed. */
const placeLimit = 200;
type Remembered = Record<string, ReadingAnnotation['location'] | null>;
const remembered = (key: string): Remembered => {try {const value = JSON.parse(globalThis.localStorage?.getItem(key) ?? '{}'); return value && typeof value === 'object' ? value : {};} catch {return {};}};
const remember = (key: string, value: Remembered) => {try {globalThis.localStorage?.setItem(key, JSON.stringify(value));} catch { /* without storage the next open searches again */ }};
/**
 * A highlight from an earlier copy of this book is looked for by its words in
 * this copy. It is placed only when the search returned every match (fewer than 200), at the one
 * nearest where it was. While the copy it was made on is still kept (another version), it is drawn
 * here for this open only, never saved, so it stays where it was in that copy. When that copy is
 * gone (its file replaced or removed), it is moved here by saving it on this copy. One not placed
 * stays listed under "From an earlier copy of this book". What each search found is remembered in
 * this browser per copy and highlight, so a book is searched once per copy, not on every open.
 * The search reads up to 1,024 characters, so a longer highlight stays listed.
 */
export function usePlaceEarlierCopies(service: ReadingAnnotationService | undefined, controller: ReadingController, ready: boolean, copy: string): ReadonlyMap<string, ReadingAnnotation['location']> {
  const [placed, setPlaced] = useState<ReadonlyMap<string, ReadingAnnotation['location']>>(new Map());
  useEffect(() => {
    if (!service || !ready) return;
    const life = new AbortController(), key = 'portico.reader.earlierCopy.v1:' + copy, memory = remembered(key), shown = new Map<string, ReadingAnnotation['location']>(), tried = new Set<string>();
    setPlaced(new Map());
    void (async () => {
      for (;;) {
        const state = await settled(service, life.signal);
        const next = state?.entries.find(entry => entry.earlierCopy && entry.kind === 'highlight' && entry.colour && entry.location.format === 'epub'
          && entry.text.trim() && entry.text.length <= 1024 && !tried.has(entry.id));
        if (!state || !next) return;
        tried.add(next.id);
        const memoryKey = next.id + '@' + next.updatedAt;
        let found = memory[memoryKey];
        if (found === undefined) {
          let best: ReaderLocation | undefined, count = 0;
          for await (const hit of controller.search(next.text, {signal: life.signal, limit: placeLimit})) {
            count++;
            if (hit.location?.format === 'epub' && (!best || Math.abs(hit.location.progression - next.location.progression) < Math.abs(best.progression - next.location.progression))) best = hit.location;
          }
          if (life.signal.aborted) return;
          found = best && count < placeLimit ? readingLocationFromReader(best) : null;
          memory[memoryKey] = found; remember(key, memory);
        }
        if (!found) continue;
        if (next.earlierCopyGone) await service.write({id: next.id, kind: 'highlight', location: found, text: next.text, note: next.note, colour: next.colour},
          {revision: state.revision, signal: life.signal, isCurrent: () => !life.signal.aborted});
        else {shown.set(next.id, found); setPlaced(new Map(shown));}
      }
    })().catch(() => { /* a search or save that fails leaves the highlight listed from the earlier copy */ });
    return () => life.abort();
  }, [service, controller, ready, copy]);
  return placed;
}
const colours = ['yellow','green','blue','pink'] as const;
const colourLabels = {yellow:'next.reader.annotationYellow',green:'next.reader.annotationGreen',blue:'next.reader.annotationBlue',pink:'next.reader.annotationPink'} as const;
function selectedContent(selection: ReaderSelection, colour: typeof colours[number]): ReadingAnnotationContent | undefined {
  if (!selection.text.trim() || new TextEncoder().encode(selection.text).length > 8192 || isReaderComicFormat(selection.location.format)
    || selection.location.format === 'pdf' && (!selection.pageRects?.length || selection.rects.length > 128)) return;
  return Object.freeze({id: randomId(), kind:'highlight', location:readingLocationFromReader(selection.location), text:selection.text, note:'', colour,
    ...(selection.location.format === 'pdf' ? {rects:selection.pageRects} : {})});
}
type AnnotationLease = {owner: object; life: AbortController; retired: boolean};
function retire(lease: AnnotationLease | undefined) {if (lease) {lease.retired=true;lease.life.abort();}}
export function useAnnotationLease(owner: object | undefined) {
  const [lease,setLease]=useState<AnnotationLease>();
  if (lease && lease.owner!==owner) retire(lease);
  useLayoutEffect(()=>{
    if (!owner) return;
    const next={owner,life:new AbortController(),retired:false};setLease(next);
    return ()=>retire(next);
  },[owner]);
  return lease&&lease.owner===owner&&!lease.retired?lease:undefined;
}
const live = (lease: AnnotationLease | undefined) => !!lease&&!lease.retired&&!lease.life.signal.aborted;
type NoteOpening = Readonly<{id:string; /** A note on words just selected, not a change to a saved one. */ added?:boolean; owner:ReadingAnnotationService; life:AbortController; content:ReadingAnnotationContent}>;
function useNoteOpening() {
  const [opening,setOpening]=useState<NoteOpening>();
  const current=useRef<NoteOpening | undefined>(undefined);
  const open=(next:NoteOpening)=>{current.current?.life.abort();current.current=next;setOpening(next);};
  const close=(original:NoteOpening)=>{original.life.abort();if(current.current===original){current.current=undefined;setOpening(undefined);}};
  return {opening,open,close};
}
/** Reports a change that was not made. One refused because the page had moved on has no error, and nothing to say. */
export async function changeAnnotation(service: ReadingAnnotationService, ...write: Parameters<ReadingAnnotationService['write']>): Promise<boolean> {
  const saved = await service.write(...write);
  if (!saved && service.current()) {const {error} = service.getSnapshot(); if (error) throw error;}
  return saved;
}
const holds = (service: ReadingAnnotationService, id: string) => service.getSnapshot().entries.find(entry => entry.id === id);
/** An on-screen keyboard covers the lower part of the window without resizing it, so a centred dialog is centred in, and no
 * taller than, the part still visible. The phone's sheet already follows it. Android's web view may not report the
 * keyboard at all: there the app hands its height over as --native-keyboard, which the styles take into account. */
function useVisibleDialog(field: HTMLElement | null) {
  useLayoutEffect(()=>{
    const dialog=field?.closest<HTMLElement>('[role="dialog"]'),visual=dialog?window.visualViewport:null;
    if(!visual||!dialog)return;
    const place=()=>{dialog.style.setProperty('--visible-top',`${visual.offsetTop}px`);dialog.style.setProperty('--visible-height',`${visual.height}px`);
      dialog.style.setProperty('--visible-inset',`${Math.max(0,window.innerHeight-visual.offsetTop-visual.height)}px`);};
    place();visual.addEventListener('resize',place);visual.addEventListener('scroll',place);
    return ()=>{visual.removeEventListener('resize',place);visual.removeEventListener('scroll',place);};
  },[field]);
}
function AnnotationNoteEditor({opening,service,state,signal,onClose,onSaved}: {opening:NoteOpening;service:ReadingAnnotationService;state:ReadingAnnotationState;signal:AbortSignal;onClose:()=>void;onSaved?:()=>void}) {
  const lease=useAnnotationLease(opening);
  const [note,setNote]=useState(opening.content.note),field=useRef<HTMLTextAreaElement>(null),[mounted,setMounted]=useState<HTMLTextAreaElement|null>(null);
  const attach=useCallback((element:HTMLTextAreaElement|null)=>{field.current=element;setMounted(element);},[]);
  useVisibleDialog(mounted);
  const open=()=>live(lease)&&!opening.life.signal.aborted&&!signal.aborted;
  const close=()=>{if(!live(lease))return;retire(lease);onClose();};
  const save=()=>{
    const {revision,loading,saving}=service.getSnapshot();
    if(!lease||!open()||!service.current()||loading||saving||revision===undefined)return;
    // The list may have been read again since this opened: the note goes on the entry as it is now.
    const {id,kind,location,text,colour,rects}=holds(service,opening.content.id)??opening.content;
    // What was typed stays here until it is saved, so a save that failed can simply be pressed again.
    void service.write({id,kind,location,text,colour,...(rects?{rects}:{}),note},{revision,signal:AbortSignal.any([signal,opening.life.signal,lease.life.signal]),isCurrent:open})
      .then(saved=>{if(saved){close();onSaved?.();}});
  };
  return <Dialog footerDismisses open={open()} onOpenChange={next=>{if(!next)close();}} title={t(opening.added?'next.reader.addNote':'next.reader.annotationEdit')} size="sm" initialFocusRef={field} className={styles.noteDialog}
    footer={<><Button onClick={close}>{t('action.cancel')}</Button><Button variant="primary" disabled={state.loading||state.saving||state.revision===undefined} onClick={save}>{t('next.reader.annotationSave')}</Button></>}>
    <blockquote className={styles.noteQuote} data-colour={opening.content.colour||'yellow'}>{opening.content.text}</blockquote>
    <label className={styles.noteField}><span>{t('next.reader.note')}</span><textarea ref={attach} rows={4} value={note} maxLength={4096} disabled={state.saving} onChange={event=>setNote(event.currentTarget.value)}/></label>
    {!!state.error&&<div className={styles.noteError}><p role="alert">{t('next.reader.annotationFailed')}</p><Button disabled={state.loading||state.saving} onClick={()=>{if(open())void service.load();}}>{t('next.reader.annotationReload')}</Button></div>}
  </Dialog>;
}
/** iOS's selection menu with its gap to the words, in px. */
const SYSTEM_MENU_ROOM = 68;
/** Where the selection's toolbar goes: centred on the words, above them where it fits and otherwise below, and always
 * whole inside what can be seen. `viewport` may start away from the origin (a pinched or keyboard-panned window, or
 * the room under the reader's bar). `below` puts it under the words first, and leaves room on either side of them for
 * the selection handles and the menu a touch system draws there: a browser's cannot be turned off, and iOS puts it
 * under the words as readily as over them. */
export function selectionToolbarAnchor(
  rects: readonly Readonly<{x: number; y: number; width: number; height: number}>[],
  viewport: Readonly<{width: number; height: number; x?: number; y?: number}>,
  toolbar: Readonly<{width: number; height: number}> = {width: 280, height: 52},
  surfaceOffset: Readonly<{x: number; y: number}> = {x: 0, y: 0},
  below = false,
): Readonly<{left: number; top: number}> | undefined {
  const valid = rects.filter(r => Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height) && (r.width > 0 || r.height > 0));
  if (!valid.length || !(viewport.width > 0) || !(viewport.height > 0)) return undefined;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const r of valid) {
    minX = Math.min(minX, r.x + surfaceOffset.x);
    maxX = Math.max(maxX, r.x + r.width + surfaceOffset.x);
    minY = Math.min(minY, r.y + surfaceOffset.y);
    maxY = Math.max(maxY, r.y + r.height + surfaceOffset.y);
  }
  const margin = 12, gap = below ? SYSTEM_MENU_ROOM : 10, x = viewport.x ?? 0, y = viewport.y ?? 0;
  const halfW = Math.min(toolbar.width, Math.max(0, viewport.width - 2 * margin)) / 2;
  const left = Math.max(x + margin + halfW, Math.min(x + viewport.width - margin - halfW, (minX + maxX) / 2));
  const minTop = y + margin, maxTop = Math.max(minTop, y + viewport.height - toolbar.height - margin);
  const over = minY - toolbar.height - gap, under = maxY + gap;
  const choice = below ? under <= maxTop || over < minTop ? under : over : over >= minTop ? over : under;
  const top = Math.max(minTop, Math.min(choice, maxTop));
  return Object.freeze({left: Math.round(left), top: Math.round(top)});
}

const sameSelection = (left: ReaderSelection | null, right: ReaderSelection): boolean => left === right || !!left && left.text === right.text
  && (left.location.format === 'epub' ? right.location.format === 'epub' && left.location.cfi === right.location.cfi
    : right.location.format !== 'epub' && left.location.page === right.location.page && JSON.stringify(left.pageRects) === JSON.stringify(right.pageRects));
export function ReaderAnnotationActions({service, snapshot, controller, onSearch, reportError}: {
  service?: ReadingAnnotationService; snapshot: ReaderSnapshot<ReadingPreferences>; controller: ReadingController; onSearch?: (text: string) => void; reportError: (error: unknown) => void;
}) {
  const lease=useAnnotationLease(service);
  const {opening,open,close}=useNoteOpening();
  const [colour,setColour]=useState<typeof colours[number]>('yellow');
  const toolbarRef=useRef<HTMLDivElement>(null);
  const [anchor,setAnchor]=useState<Readonly<{left:number;top:number}>>();
  const state=useSyncExternalStore(service?.subscribe??noSubscribe,service?.getSnapshot??noSnapshot,noSnapshot);
  const selection=snapshot.selection;
  const noting=!!opening;
  // The words, the window or the toolbar itself can change size while it is up (turning the device, a keyboard, a
  // docked panel), so it is placed again on each, from where the page says the words are now.
  useLayoutEffect(()=>{
    const el=toolbarRef.current,view=el?.ownerDocument?.defaultView;
    if(!el||!view||!selection?.rects.length){setAnchor(undefined);return;}
    const root=el.ownerDocument.querySelector<HTMLElement>('[data-reader-root]'),surface=root?.querySelector<HTMLElement>('[data-reader-surface] > *');
    const visual=view.visualViewport,touch=view.matchMedia?.('(pointer: coarse)').matches===true;
    const place=()=>{
      const box=el.getBoundingClientRect(),origin=surface?.getBoundingClientRect();
      const y=Math.max(visual?.offsetTop??0,root?parseFloat(root.style.getPropertyValue('--reader-bar-bottom'))||0:0);
      const bottom=(visual?.offsetTop??0)+(visual?.height??view.innerHeight);
      const next=selectionToolbarAnchor(selection.rects,{x:visual?.offsetLeft??0,y,width:visual?.width??view.innerWidth,height:Math.max(1,bottom-y)},
        box.width>0&&box.height>0?{width:box.width,height:box.height}:undefined,origin?{x:origin.left,y:origin.top}:undefined,touch);
      setAnchor(previous=>previous&&next&&previous.left===next.left&&previous.top===next.top?previous:next);
    };
    place();
    const observer=typeof ResizeObserver==='undefined'?undefined:new ResizeObserver(place);
    observer?.observe(el);if(surface)observer?.observe(surface);
    view.addEventListener('resize',place);visual?.addEventListener('resize',place);visual?.addEventListener('scroll',place);
    return ()=>{observer?.disconnect();view.removeEventListener('resize',place);visual?.removeEventListener('resize',place);visual?.removeEventListener('scroll',place);};
  },[selection,noting]);
  const current=()=>live(lease)&&!!service?.current()&&controller.getSnapshot().sourceId===snapshot.sourceId&&controller.getSnapshot().sourceRevision===snapshot.sourceRevision;
  if(!service?.current())return null;
  const busy=state.loading||state.saving||state.revision===undefined;
  const selectionSupported=!!selection?.text.trim()&&new TextEncoder().encode(selection.text).length<=8192&&!isReaderComicFormat(selection.location.format)&&(selection.location.format!=='pdf'||!!selection.pageRects?.length&&selection.rects.length<=128);
  // The page reports the same words again as they move, so they are the same selection by their text and place.
  const ownsSelection=()=>current()&&!!selection&&sameSelection(controller.getSnapshot().selection,selection);
  const capture=()=>ownsSelection()&&selection?selectedContent(selection,colour):undefined;
  const used=()=>{if(ownsSelection())controller.clearSelection();};
  return <>
    {selection&&!noting&&<div ref={toolbarRef} className={styles.selection} data-anchored={anchor?'true':undefined}
      style={anchor?{top:`${anchor.top}px`,bottom:'auto',left:`${anchor.left}px`}:undefined}
      role="toolbar" aria-label={t('next.reader.selectionActions')} onContextMenu={event=>event.preventDefault()}>
      {!selectionSupported&&<span role="status">{t('next.reader.annotationUnsupportedSelection')}</span>}
      {colours.map(value=><button key={value} type="button" data-colour={value} aria-label={t(colourLabels[value])} aria-pressed={value===colour} onPointerDown={event=>event.preventDefault()} onMouseDown={event=>event.preventDefault()} onClick={()=>{if(current())setColour(value);}}/>)}
      <Button disabled={busy||!selectionSupported} onPointerDown={event=>event.preventDefault()} onMouseDown={event=>event.preventDefault()} onClick={()=>{const content=capture();if(content&&lease)void changeAnnotation(service,content,{revision:state.revision,signal:lease.life.signal,isCurrent:ownsSelection}).then(saved=>{if(saved)used();}).catch(error=>{if(live(lease))reportError(error);});}}>{t('next.reader.addHighlight')}</Button>
      <Button disabled={busy||!selectionSupported} onPointerDown={event=>event.preventDefault()} onMouseDown={event=>event.preventDefault()} onClick={()=>{const content=capture();if(content&&state.revision!==undefined)open({id:randomId(),added:true,owner:service,life:new AbortController(),content});}}>{t('next.reader.addNote')}</Button>
      {navigator.clipboard&&<Button onPointerDown={event=>event.preventDefault()} onMouseDown={event=>event.preventDefault()} onClick={()=>{if(ownsSelection())void navigator.clipboard.writeText(selection.text).catch(reportError);}}>{t('next.reader.copySelection')}</Button>}
      {onSearch&&selection.text.length<=1024&&<Button onPointerDown={event=>event.preventDefault()} onMouseDown={event=>event.preventDefault()} onClick={()=>{if(ownsSelection())onSearch(selection.text);}}>{t('next.reader.searchSelection')}</Button>}
    </div>}
    {opening?.owner===service&&lease&&<AnnotationNoteEditor key={opening.id} opening={opening} service={service} state={state} signal={lease.life.signal} onClose={()=>close(opening)} onSaved={used}/>}
  </>;
}
/** Where a text-less bookmark is: its chapter's title from the book's contents, else its page, else
 * how far through the book it is. An EPUB's saved section is a package path (OEBPS/chapter3.xhtml),
 * never shown. */
/** The chapter a mark is in, when the contents name it. */
function bookmarkChapter(location:ReadingAnnotation['location'],toc:readonly ReaderTocItem[]):string|undefined {
  if(location.format!=='epub')return typeof location.pageIndex==='number'?t('next.reader.pageLabel',{page:defaultI18n.number(location.pageIndex+1)}):undefined;
  const find=(items:readonly ReaderTocItem[]):string|undefined=>{for(const item of items){if(item.location.format==='epub'&&location.section!==undefined&&item.location.section===location.section)return item.label;const inner=item.children&&find(item.children);if(inner)return inner;}return undefined;};
  return find(toc);
}
export function bookmarkPlace(location:ReadingAnnotation['location'],toc:readonly ReaderTocItem[]):string {
  return bookmarkChapter(location,toc)??(Number.isFinite(location.progression)?defaultI18n.percent(location.progression):t('next.reader.bookmarks'));
}
export function ReaderAnnotationList({kind,service,state,controller,reportError,signal,placed,onJump}: {kind:'bookmark'|'highlight';service:ReadingAnnotationService;state:ReadingAnnotationState;controller:ReadingController;reportError:(error:unknown)=>void;signal:AbortSignal;
  /** Earlier-copy highlights found in this copy for this open: listed with the others, not editable here. */ placed?:ReadonlyMap<string,ReadingAnnotation['location']>; onJump?:(from:ReaderLocation)=>void}) {
  const lease=useAnnotationLease(signal);
  const {opening,open,close}=useNoteOpening();
  const toc=useSyncExternalStore(controller.subscribe,()=>controller.getSnapshot().toc,()=>controller.getSnapshot().toc);
  const all=state.entries.filter(entry=>entry.kind===kind),entries=all.filter(entry=>!entry.earlierCopy||placed?.has(entry.id)),earlier=all.filter(entry=>entry.earlierCopy&&!placed?.has(entry.id)),busy=state.loading||state.saving||state.revision===undefined;
  const owns=(entry:ReadingAnnotation)=>live(lease)&&!signal.aborted&&service.current()&&!!holds(service,entry.id);
  const [menu,setMenu]=useState<Readonly<{entry:ReadingAnnotation;anchor:HTMLButtonElement}>>();
  const go=(entry:ReadingAnnotation)=>{if(owns(entry)&&lease){const from=controller.getSnapshot().location;if(from)onJump?.(from);void controller.navigate({kind:'location',location:readerLocationFromReading(placed?.get(entry.id)??entry.location)},AbortSignal.any([signal,lease.life.signal])).catch(error=>{if(owns(entry))reportError(error);});}};
  const more=(entry:ReadingAnnotation)=>({onMore:(anchor:HTMLButtonElement)=>{if(owns(entry))setMenu({entry,anchor});},moreLabel:t('card.more',{title:entry.text||bookmarkPlace(entry.location,toc)})});
  const when=(entry:ReadingAnnotation)=>defaultI18n.date(entry.updatedAt,'medium');
  const highlight=(entry:ReadingAnnotation,navigable:boolean)=>({id:entry.id,quote:entry.text||defaultI18n.percent(entry.location.progression),note:entry.note||undefined,
    chapter:bookmarkChapter(entry.location,toc),date:when(entry),colour:entry.colour||'yellow',...(navigable?{onNavigate:()=>go(entry)}:{}),...more(entry)} as const);
  const remove=(entry:ReadingAnnotation)=>{setMenu(undefined);if(owns(entry)&&lease)void service.write({id:entry.id,remove:true},{revision:state.revision,signal:AbortSignal.any([signal,lease.life.signal]),isCurrent:()=>owns(entry)});};
  return <div className={styles.list}>
    {!!state.error&&<ReaderPanelEmpty role="alert">{t('next.reader.annotationFailed')}</ReaderPanelEmpty>}
    {!!state.error&&<Button disabled={state.loading||state.saving} onClick={()=>{if(live(lease)&&!signal.aborted)void service.load();}}>{t('next.reader.annotationReload')}</Button>}
    {state.loading&&<ReaderPanelEmpty role="status">{t('status.loading')}</ReaderPanelEmpty>}
    {!state.loading&&!state.error&&state.revision!==undefined&&!all.length&&<ReaderPanelEmpty>{t('next.reader.annotationEmpty')}</ReaderPanelEmpty>}
    {kind==='bookmark'?<ReaderBookmarks entries={entries.map(entry=>({id:entry.id,place:bookmarkPlace(entry.location,toc),excerpt:entry.note||undefined,date:when(entry),onNavigate:()=>go(entry),...more(entry)}))}/>
      :<ReaderAnnotations entries={entries.map(entry=>highlight(entry,true))}/>}
    {/* One from an earlier copy whose words are not found in this one is kept here, with its words and note, and can only be removed. */}
    {earlier.length>0&&<ReaderPanelSection>{t('next.reader.earlierCopy')}</ReaderPanelSection>}
    {earlier.length>0&&<ReaderAnnotations entries={earlier.map(entry=>highlight(entry,false))}/>}
    {state.nextCursor&&<Button disabled={busy} onClick={()=>{if(live(lease)&&!signal.aborted)void service.load(true);}}>{t('next.reader.annotationMore')}</Button>}
    {menu&&<Menu open onOpenChange={open=>{if(!open)setMenu(undefined);}} anchorRef={{current:menu.anchor}} returnFocusRef={{current:menu.anchor}} title={menu.entry.text||bookmarkPlace(menu.entry.location,toc)}>
      {!menu.entry.earlierCopy&&<MenuItem icon="i-note2" disabled={busy} onSelect={()=>{const entry=menu.entry;setMenu(undefined);if(owns(entry)&&state.revision!==undefined)open({id:randomId(),owner:service,life:new AbortController(),content:entry});}}>{t('next.reader.annotationEdit')}</MenuItem>}
      <MenuItem icon="i-trash" disabled={busy} onSelect={()=>remove(menu.entry)}>{t('next.reader.annotationDelete')}</MenuItem>
    </Menu>}
    {opening?.owner===service&&lease&&<AnnotationNoteEditor key={opening.id} opening={opening} service={service} state={state} signal={AbortSignal.any([signal,lease.life.signal])} onClose={()=>close(opening)}/>}
  </div>;
}
