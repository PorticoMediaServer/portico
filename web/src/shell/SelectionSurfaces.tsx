import {Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject} from 'react';
import {lazy} from './lazy-part';
import {defaultI18n} from '@i18n';
import type {HomeSelectionController, HomeSelectionSnapshot} from '@core/home-selection/index.ts';
import {summarizeSelection} from '@core/selection-model/index.ts';
import {presentError} from '@core/presentation/errors.ts';
import {homeEntryCapabilities} from '@core/home-selection.ts';
import {Artwork} from '../kit/artwork';
import {Button} from '../kit/controls';
import {Banner, Dialog, Menu, ToastHost, useRetained, type ToastData} from '../kit/overlays';
import {OwnerTag, ServerAudienceTag, ServerMark, type EditorAudience} from '../kit/shell';
import {artworkDpr, type ShellArtwork} from './artwork';
import {retryEditorRead, runSelectionCommand, selectionCallbacks} from './selection-actions';
import {editorCoreDraft, editorResultView, editorUiDraft, editorValues, selectionMemberDisplay} from './selection-presentation';
import {titleMenuEntries} from './title-menu-entries';
import {useShellWidth} from './viewport';
import type {MetadataEditor} from '../screens/metadata/MetadataEditor';
import styles from './selection.module.css';

const LazyOpenedMetadataDialog = lazy(() => import('./OpenedMetadataDialog').then(module => ({default: module.OpenedMetadataDialog})));
const LazyBulkEditor = lazy(() => import('../kit/selection/BulkEditor').then(module => ({default: module.BulkEditor})));
const LazyDeleteMediaDialog = lazy(() => import('../kit/selection/DeleteMediaDialog').then(module => ({default: module.DeleteMediaDialog})));
const LazyMixedEditExplainer = lazy(() => import('../kit/selection/MixedEditExplainer').then(module => ({default: module.MixedEditExplainer})));
const LazySelectionBar = lazy(() => import('../kit/selection/SelectionBar').then(module => ({default: module.SelectionBar})));
const LazyPhoneActionBar = lazy(() => import('../kit/selection/SelectionBar').then(module => ({default: module.PhoneActionBar})));
const LazySelectionPickerSurface = lazy(() => import('./SelectionPickerSurface').then(module => ({default: module.SelectionPickerSurface})));
const LazyRatingDialog = lazy(() => import('./RatingDialog').then(module => ({default: module.RatingDialog})));

export type SelectionRendererSource = Readonly<{
  controller: HomeSelectionController;
  metadata?: Readonly<{api: Parameters<typeof MetadataEditor>[0]['api']; scope: Parameters<typeof MetadataEditor>[0]['scope']; current: (snapshot: HomeSelectionSnapshot) => boolean}>;
  anchor: RefObject<HTMLElement | null>;
  artwork: ShellArtwork;
  owner: boolean;
  editorAudience: EditorAudience;
  dockVisible: () => boolean;
  reportError: (error: unknown) => void;
}>;
const t = defaultI18n.t;
const errorText = (error: unknown) => error ? presentError(error, 'home', {operation: 'action'}).body : undefined;
/** The selection editor's words: a selection that moved on under it (stale preview, whole selection no longer
 * available) is said as such, with its own Try again, never as a page to refresh. */
const editorErrorText = (error: unknown) => {
  if (!error) return undefined;
  const presented = presentError(error, 'home', {operation: 'action'});
  return presented.category === 'changed' ? t('next.selection.editorChanged') : presented.body;
};
function run(source: SelectionRendererSource, action: () => void | Promise<unknown>) {
  runSelectionCommand(action, source.reportError);
}
function actionsFor(source: SelectionRendererSource, snapshot: HomeSelectionSnapshot) {
  return {...selectionCallbacks(snapshot, source.controller, element => { source.anchor.current = element; }, source.reportError),
    ...(snapshot.actions.delete.state === 'disabled' && snapshot.actions.delete.reason === 'one-library-required' ? {deleteDisabledReason: t('next.selection.oneLibrary')} : {}),
    ownerMark: <ServerMark size={22} />};
}

export function SelectionPhoneBar({source}: {source: SelectionRendererSource}) {
  const snapshot = useSyncExternalStore(source.controller.subscribe, source.controller.getSnapshot, source.controller.getSnapshot);
  const {summary} = snapshot.selection;
  return <Suspense fallback={null}><LazyPhoneActionBar selection={{count: summary.count, kind: summary.types.length === 1 ? summary.types[0].kind : undefined}}
    actions={actionsFor(source, snapshot)} episodeSelection={summary.types.length === 1 && summary.types[0].kind === 'episode'} /></Suspense>;
}

/** The canonical controller owns membership, grants, commands and all operation identities. */
export function SelectionSurfaces({source}: {source: SelectionRendererSource}) {
  const {controller} = source;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const width = useShellWidth(), summary = snapshot.selection.summary;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || !controller.getSnapshot().selection.active) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input,textarea,select,[contenteditable="true"],[role="dialog"],[role="alertdialog"],[role="menu"]')) return;
      const state = controller.getSnapshot();
      if (state.menu || state.picker || state.editor || state.deletion || state.rating || state.mixedEdit) return;
      if (event.key === 'Escape') { event.preventDefault(); controller.clear(); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault(); run(source, () => { const result = controller.selectRow(); if (!result.ok) throw Object.assign(new Error(result.reason), {code: result.reason}); });
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [controller, source]);
  const menu = snapshot.menu;
  const rating = menu?.member.entry && homeEntryCapabilities(menu.member.entry, {platform: 'web', playbackAvailable: true, queueAvailable: true}).rating;
  // Remove from Continue Watching leaves a note with Undo for 8 s.
  const [toast, setToast] = useState<ToastData | null>(null);
  const entries = menu ? titleMenuEntries(menu.groups, {rating, onSelect: id => run(source, async () => {
    const outcome = await controller.executeMenu(id);
    if (!outcome) return;
    const toastId = crypto.randomUUID();
    setToast({id: toastId, durationMs: 8000, message: t('next.home.removedFromContinue', {title: outcome.title}),
      action: {label: t('action.undo'), onAction: () => {setToast(null); run(source, outcome.undo);}}});
  })}) : [];
  const dialogSummary = summarizeSelection(snapshot.displayMembers.map(member => member.item));
  const editor = snapshot.editor, deletion = snapshot.deletion;
  const editorResult = editor && editorResultView(editor.receipts);
  const targets = snapshot.displayMembers.map(member => {
    const display = selectionMemberDisplay(member);
    return {...display, artwork: <Artwork alt="" source={source.artwork.foreground(display.posterUrl, 100 * artworkDpr(), 2 / 3, {group: 'home-selection', priority: 'high'})} />};
  });
  const editorBusy = editor?.phase === 'loading' || editor?.phase === 'saving';
  const singleEditor = source.metadata && editor?.phase === 'ready' && editor.preview?.total === 1 && editor.preview.targets.length === 1 && snapshot.displayMembers.length === 1 && source.metadata.current(snapshot);
  const mixedEditData = snapshot.mixedEdit ? {types: dialogSummary.types, reason: snapshot.editExplanation === 'no-bulk-fields' ? 'no-bulk-fields' as const : 'mixed-types' as const} : undefined;
  const shownMixedEdit = useRetained(mixedEditData);
  const bulkEditorData = !singleEditor && editor?.preview && editor.phase !== 'uncertain' && editor.phase !== 'error' && dialogSummary.types.length === 1
    ? {editor, count: dialogSummary.count, kind: dialogSummary.types[0].kind, targets, result: editorResult, busy: editorBusy} : undefined;
  const shownBulkEditor = useRetained(bulkEditorData);
  const editorStatusData = !singleEditor && !bulkEditorData && editor ? {editor, result: editorResult, busy: editorBusy} : undefined;
  const shownEditorStatus = useRetained(editorStatusData);
  const deleteDialogData = deletion && deletion.phase !== 'uncertain' ? {deletion, count: dialogSummary.count, targets} : undefined;
  const shownDeleteDialog = useRetained(deleteDialogData);
  const uncertainDeleteData = deletion?.phase === 'uncertain' ? deletion : undefined;
  const shownUncertainDelete = useRetained(uncertainDeleteData);
  return <>
    <ToastHost toast={toast} onDismiss={id => setToast(current => current?.id === id ? null : current)} />
    {snapshot.selection.active && <div className={styles.bar}><Suspense fallback={null}><LazySelectionBar selection={{count: summary.count, kind: summary.types.length === 1 ? summary.types[0].kind : undefined}}
      actions={actionsFor(source, snapshot)} typeCount={summary.types.length} selectAll={{kind: 'row'}}
      onSelectAll={() => run(source, () => { const result = controller.selectRow(); if (!result.ok) throw Object.assign(new Error(result.reason), {code: result.reason}); })}
      onExit={() => controller.clear()} /></Suspense></div>}
    <Menu open={!!menu} onOpenChange={open => { if (!open) controller.closeMenu(); }} title={t('next.home.moreFor', {title: menu ? selectionMemberDisplay(menu.member).title : ''})}
      anchorRef={source.anchor} items={entries} width={300} />
    {shownMixedEdit && <Suspense fallback={null}><LazyMixedEditExplainer open={!!mixedEditData} onOpenChange={open => { if (!open) controller.closeEditor(); }} anchorRef={source.anchor}
      types={shownMixedEdit.types} reason={shownMixedEdit.reason} onKeepOnly={kind => { controller.keepOnly(kind); }} /></Suspense>}
    {singleEditor && <SingleMetadataEditor source={source} snapshot={snapshot}/>}
    {shownBulkEditor && <Suspense fallback={null}><LazyBulkEditor open={!!bulkEditorData} onOpenChange={open => { if (!open && !shownBulkEditor.busy) controller.closeEditor(); }} returnFocusRef={source.anchor}
      selection={{count: shownBulkEditor.count, kind: shownBulkEditor.kind}} schema={shownBulkEditor.editor.preview!.schema} singleItemFields={shownBulkEditor.editor.preview!.singleItemFields} values={editorValues(shownBulkEditor.editor.preview!)} draft={editorUiDraft(shownBulkEditor.editor.draft)}
      onDraftChange={draft => controller.setEditorDraft(editorCoreDraft(draft))}
      onSave={draft => run(source, async () => { controller.setEditorDraft(editorCoreDraft(draft)); await controller.saveEditor(); })}
      onRetry={(failedIds, draft) => run(source, () => controller.retryEditor(editorCoreDraft(draft), failedIds))}
      targets={shownBulkEditor.targets} result={shownBulkEditor.result ?? undefined} busy={shownBulkEditor.busy} error={editorErrorText(shownBulkEditor.editor.error)}
      ownerTag={<ServerAudienceTag audience={source.editorAudience} layout={width < 600 ? 'phone' : 'desktop'} />} /></Suspense>}
    {shownEditorStatus && <Dialog open={!!editorStatusData}
      onOpenChange={open => { if (!open && !shownEditorStatus.busy) controller.closeEditor(); }} title={t('next.home.editSelection')} returnFocusRef={source.anchor} placement="right" width={600}
      dismissOnOutsidePress={!shownEditorStatus.busy} dismissOnBack={!shownEditorStatus.busy}
      footer={shownEditorStatus.editor.error && <Button onClick={() => run(source, () => retryEditorRead(controller, shownEditorStatus.editor.phase))}>{t('next.states.tryAgain')}</Button>}>
      <p role={shownEditorStatus.editor.error ? 'alert' : 'status'}>{editorErrorText(shownEditorStatus.editor.error) ?? t('next.selection.checking')}</p>
      {shownEditorStatus.result && <p role="status">{t('next.selection.bulkResult', {updated: shownEditorStatus.result.updated, failed: shownEditorStatus.result.failed})}</p>}
    </Dialog>}
    {shownDeleteDialog && <Suspense fallback={null}><LazyDeleteMediaDialog open={!!deleteDialogData} onOpenChange={open => { if (!open && shownDeleteDialog.deletion.phase !== 'deleting') controller.closeDelete(); }} returnFocusRef={source.anchor}
      owner={source.owner} selectionCount={shownDeleteDialog.count} preview={shownDeleteDialog.deletion.preview} confirmation={shownDeleteDialog.deletion.confirmation}
      onConfirmationChange={value => controller.setDeleteConfirmation(value)} removeFiles={shownDeleteDialog.deletion.removeFiles} onRemoveFilesChange={value => controller.setDeleteRemoveFiles(value)}
      onDelete={() => run(source, () => controller.confirmDelete())} busy={shownDeleteDialog.deletion.phase === 'loading' || shownDeleteDialog.deletion.phase === 'deleting'} result={shownDeleteDialog.deletion.result ?? undefined}
      error={errorText(shownDeleteDialog.deletion.error)} ownerTag={<OwnerTag />} artwork={Object.fromEntries(shownDeleteDialog.targets.map(target => [target.id, target.artwork]))} /></Suspense>}
    {shownUncertainDelete && <Dialog open={!!uncertainDeleteData} onOpenChange={open => { if (!open) controller.closeDelete(); }} title={t('next.selection.delete')} returnFocusRef={source.anchor}
      footer={<Button variant="primary" onClick={() => run(source, () => controller.confirmDelete())}>{t('next.states.tryAgain')}</Button>}><p role="alert">{errorText(shownUncertainDelete.error)}</p></Dialog>}
    {snapshot.picker && <Suspense fallback={null}><LazySelectionPickerSurface source={source} snapshot={snapshot} /></Suspense>}
    {snapshot.rating && <RatingSurface source={source} snapshot={snapshot} />}
    {!editor && !deletion && !snapshot.picker && !snapshot.rating && (snapshot.action.error || snapshot.action.phase === 'partial') && <Banner className={styles.status} icon="i-warn"
      action={snapshot.action.error?.retryable || snapshot.action.phase === 'partial' ? {label: t('next.states.tryAgain'), onAction: () => run(source, () => controller.retryAction())} : undefined}>
      {errorText(snapshot.action.error) ?? t('next.home.someActionsFailed')}
    </Banner>}
  </>;
}

function RatingSurface({source, snapshot}: {source: SelectionRendererSource; snapshot: HomeSelectionSnapshot}) {
  const rating = snapshot.rating!, controller = source.controller;
  const title = snapshot.displayMembers[0] && selectionMemberDisplay(snapshot.displayMembers[0]).title;
  return <Suspense fallback={null}><LazyRatingDialog title={title ?? ''} phase={rating.phase} value={rating.value} error={errorText(rating.error)} returnFocusRef={source.anchor}
    onClose={() => controller.closeRating()} onValue={value => controller.setRatingValue(value)}
    onSave={() => run(source, () => controller.submitRating())} onRetry={() => run(source, () => controller.retryRating())} /></Suspense>;
}

/** Open only after the controller has validated the concrete target and owner preview. */
function SingleMetadataEditor({source, snapshot}: {source: SelectionRendererSource; snapshot: HomeSelectionSnapshot}) {
  const grant = useRef(snapshot).current;
  const metadata = source.metadata!, preview = grant.editor!.preview!, target = preview.targets[0];
  const api = useMemo(() => ({async request<T>(path: string, method?: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const assert = () => {if (!metadata.current(grant) || source.controller.getSnapshot().editor?.preview !== preview) throw new DOMException('Metadata authority changed', 'AbortError');};
    assert();
    const value = await metadata.api.request<T>(path, method, body, signal);
    assert();
    return value;
  }, ...(metadata.api.requestRaw ? {async requestRaw(path: string, method: string, options: Parameters<NonNullable<typeof metadata.api.requestRaw>>[2]) {
    const assert = () => {if (!metadata.current(grant) || source.controller.getSnapshot().editor?.preview !== preview) throw new DOMException('Metadata authority changed', 'AbortError');};
    assert();
    const value = await metadata.api.requestRaw!(path, method, options);
    assert();
    return value;
  }} : {}), ...(metadata.api.requestMetadataUpload ? {async requestMetadataUpload<T>(path: string, body: Blob, signal?: AbortSignal): Promise<T> {
    const assert = () => {if (!metadata.current(grant) || source.controller.getSnapshot().editor?.preview !== preview) throw new DOMException('Metadata authority changed', 'AbortError');};
    assert();
    const value = await metadata.api.requestMetadataUpload!<T>(path, body, signal);
    assert();
    return value;
  }} : {})}), [metadata, source.controller, grant, preview]);
  return <Suspense fallback={null}>
    <LazyOpenedMetadataDialog artwork={source.artwork} api={api} scope={metadata.scope} target={target}
      returnFocusRef={source.anchor} showCloseButton={false} onClose={() => source.controller.closeEditor()}/>
  </Suspense>;
}
