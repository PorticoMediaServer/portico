import {dependsOn} from '@core/freshness-hub.ts';
import {useFreshness} from '../../../platform/freshness';
import {mountQuietInput, SettingsOpenContext} from '../../settings/quiet-refresh';
import {useContext, type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {defaultI18n} from '@i18n';
import {errorMessage} from '@core/presentation/errors.ts';
import {Button} from '../../../kit/controls';
import {Dialog} from '../../../kit/overlays';
import type {OwnerLiveSource} from './source-controller';
import {RemoteSourceDialog} from './RemoteSourceDialog';
import {UploadSourceDialog} from './UploadSourceDialog';
import {DiscoverTuners} from './DiscoverTuners';
import {openingActionAllowed, sourceAdmissionAllowed} from './dialog-lifetime';
import {SourceList} from './SourceList';
import {LiveDefaults} from './LiveDefaults';
import {SettingsAdvanced} from '../../../kit/settings/SettingsGroups';
import {RecordingAdvanced, RecordingPage} from '../../settings/server-livetv/recording/RecordingPage';
import {SourceSettingsController} from '../../settings/server-livetv/source-settings-controller';
import {SourceChoicesController} from '../../settings/server-livetv/source-choices-controller';
import {ChannelMapController} from '../../settings/server-livetv/channel-map-controller';
import {SourceSettingsDialog} from '../../settings/server-livetv/SourceSettingsDialog';
import {ChannelMapDialog} from '../../settings/server-livetv/ChannelMapDialog';
import {createOwnerSources, type OwnerSources, type OwnerSourcesOptions} from './owner-sources-factory';
import styles from './owner.module.css';

export {createOwnerSources, type OwnerSources, type OwnerSourcesOptions};
const t = defaultI18n.t;
type OpeningToken = {live: boolean};
type OpeningModal = {kind: 'remote'; id: string; token: OpeningToken; tuner?: string; close: () => void; saved: () => void} |
  {kind: 'upload'; id: string; token: OpeningToken; close: () => void; saved: () => void} |
  {kind: 'discover'; id: string; token: OpeningToken; close: () => void; useTuner: (tuner: string) => void};
type Modal = OpeningModal |
  {kind: 'settings'; source: OwnerLiveSource; controller: SourceSettingsController; choices: {groups: SourceChoicesController; channels: SourceChoicesController}} |
  {kind: 'channels'; source: OwnerLiveSource; controller: ChannelMapController} | {kind: 'remove'; source: OwnerLiveSource};
const isOpening = (modal: Modal | undefined): modal is OpeningModal => modal?.kind === 'remote' || modal?.kind === 'upload' || modal?.kind === 'discover';
export function OwnerSourcesPage({source, libraryChannels, tab}: {source: OwnerSources; libraryChannels?: ReactNode;
  /** The page's tab (live-owner 1: Sources, Recording, Library Channels); left out, the whole page. */
  tab?: string}) {
  const {hub}=useFreshness();
  const visibility=useContext(SettingsOpenContext);
  const snapshot = useSyncExternalStore(source.sources.subscribe, source.sources.getSnapshot, source.sources.getSnapshot);
  const defaults = useSyncExternalStore(source.defaults.subscribe, source.defaults.getSnapshot, source.defaults.getSnapshot);
  const recordingDefaults = useSyncExternalStore(source.recording.subscribe, source.recording.getSnapshot, source.recording.getSnapshot);
  const recordingStorage = useSyncExternalStore(source.storage.subscribe, source.storage.getSnapshot, source.storage.getSnapshot);
  const active = useSyncExternalStore(source.subscribe, source.current, () => false);
  const [modal, setModal] = useState<Modal>(), [advanced, setAdvanced] = useState(false);
  // Every actual selection is its own opening: a same-tick cancel/reopen of the same kind must not
  // reuse the spent layout effect, so the id keys each dialog and travels with its lease. The
  // parent mints the live token in the event and retires it synchronously before the child can act.
  const openings = useRef(0), modalRef = useRef<Modal | undefined>(undefined), loadedSource = useRef<object | undefined>(undefined);
  const [sourceAdmission, setSourceAdmission] = useState<Readonly<{token: object; source: OwnerSources}>>();
  const sourceToken = useRef<object | undefined>(undefined);
  const nextOpening = () => `live-source-opening-${++openings.current}`;
  const admittedSource = sourceAdmission && sourceAdmission.source === source && sourceToken.current === sourceAdmission.token ? sourceAdmission : undefined;
  const sourceCurrent = () => sourceAdmissionAllowed(admittedSource, sourceToken.current, source) && source.current();
  useLayoutEffect(() => {
    const token = {};
    sourceToken.current = token;
    setSourceAdmission({token, source});
    return () => {
      const current = modalRef.current;
      if (current && isOpening(current)) current.token.live = false;
      modalRef.current = undefined;setModal(undefined);
      if (sourceToken.current === token) sourceToken.current = undefined;
      setSourceAdmission(current => current?.token === token ? undefined : current);
    };
  }, [source]);
  const retireOpening = (value: Modal | undefined) => {if (isOpening(value)) value.token.live = false;};
  const replaceModal = (next: Modal | undefined) => {
    if (!sourceCurrent()) return;
    retireOpening(modalRef.current);modalRef.current = next;setModal(next);
  };
  const closeExact = (original: Modal) => {
    if (!sourceCurrent() || modalRef.current !== original || (isOpening(original) && !original.token.live)) return;
    retireOpening(original);modalRef.current = undefined;setModal(undefined);
  };
  useEffect(() => {
    if(!admittedSource?.token)return;
    const dependencies=[dependsOn.list('liveSources'),dependsOn.settings('server')];
    const inputs=[
      mountQuietInput(hub,'settings/live',dependencies,{id:'directory',refresh:source.sources.refreshQuietly,cancel:source.sources.invalidateQuiet,subscribe:source.sources.subscribe,
        blocked:()=>source.sources.getSnapshot().loading,settlement:()=>source.sources.getSnapshot().busy},visibility),
      ...([['defaults',source.defaults],['recording',source.recording]] as const).map(([id,form]) => mountQuietInput(hub,'settings/live',dependencies,
        {id,refresh:form.refresh,cancel:form.invalidateQuiet,subscribe:form.subscribe,blocked:form.quietBlocked,settlement:()=>form.getSnapshot().draft},visibility)),
    ];
    return () => {for(const input of inputs)input.dispose();};
  },[hub,source,admittedSource?.token,visibility]);
  useEffect(() => {
    if(modal?.kind!=='settings')return;
    const controller=modal.controller;
    const input=mountQuietInput(hub,'settings/live',[dependsOn.list('liveSources'),dependsOn.settings('server')],{
      id:`configuration/${controller.sourceId}`,refresh:controller.refreshQuietly,cancel:controller.invalidateQuiet,subscribe:controller.subscribe,blocked:controller.quietBlocked,
      settlement:()=>controller.getSnapshot().draft,
    },visibility);
    return () => input.dispose();
  },[hub,modal,visibility]);
  // Publish only at commit, then sample once for this setup's original lifetime.
  const setupPorts = useRef({sourceCurrent});
  useEffect(() => {setupPorts.current = {sourceCurrent};});
  useEffect(() => {
    const {sourceCurrent} = setupPorts.current;
    // The borrowed source is owned and disposed by Settings.route's layout cleanup, never here.
    const token = admittedSource?.token;
    if (!token || !sourceCurrent() || loadedSource.current === token) return;
    loadedSource.current = token;
    void source.sources.load();void source.defaults.load();
  }, [source, admittedSource?.token]);
  // Publish only at commit, then sample once for this setup's original lifetime.
  const setupPorts1 = useRef({admittedSource});
  useEffect(() => {setupPorts1.current = {admittedSource};});
  useEffect(() => {
    const {admittedSource} = setupPorts1.current;
    const exact = admittedSource;
    const current = () => sourceAdmissionAllowed(exact, sourceToken.current, source) && source.current();
    if (!exact || !current() || !snapshot.document?.sources.some(row => !row.paused && (row.state === 'new' || row.state === 'refreshing'))) return;
    const timer = setTimeout(() => {if (current() && document.visibilityState !== 'hidden') void source.sources.refreshQuietly();}, 5000);
    return () => clearTimeout(timer);
  }, [source, snapshot.document, admittedSource?.token]);
  useEffect(() => () => {
    if (modal?.kind === 'settings') {source.release(modal.controller);source.release(modal.choices.groups);source.release(modal.choices.channels);}
    else if (modal?.kind === 'channels') source.release(modal.controller);
  }, [modal, source]);
  if (!active || !sourceCurrent()) return null;
  const close = () => {if (modal && sourceCurrent()) closeExact(modal);};
  const openRemote = (tuner?: string) => {
    if (!sourceCurrent()) return;
    const token: OpeningToken = {live: true};let opening: Extract<OpeningModal, {kind: 'remote'}>;
    const closeRemote = () => closeExact(opening);
    const savedRemote = () => {if (!sourceCurrent() || !openingActionAllowed(opening, modalRef.current)) return;opening.token.live = false;modalRef.current = undefined;setModal(undefined);void source.sources.load();};
    opening = {kind: 'remote', id: nextOpening(), token, ...(tuner === undefined ? {} : {tuner}), close: closeRemote, saved: savedRemote};
    replaceModal(opening);
  };
  const openUpload = () => {
    if (!sourceCurrent()) return;
    const token: OpeningToken = {live: true};let opening: Extract<OpeningModal, {kind: 'upload'}>;
    const closeUpload = () => closeExact(opening);
    const savedUpload = () => {if (!sourceCurrent() || !openingActionAllowed(opening, modalRef.current)) return;opening.token.live = false;modalRef.current = undefined;setModal(undefined);void source.sources.load();};
    opening = {kind: 'upload', id: nextOpening(), token, close: closeUpload, saved: savedUpload};
    replaceModal(opening);
  };
  const openDiscover = () => {
    if (!sourceCurrent()) return;
    const token: OpeningToken = {live: true};let opening: Extract<OpeningModal, {kind: 'discover'}>;
    const closeDiscover = () => closeExact(opening);
    const useTuner = (tuner: string) => {
      // The use must belong to this exact discovery opening; open the remote as a new opening.
      if (!sourceCurrent() || !openingActionAllowed(opening, modalRef.current)) return;
      opening.token.live = false;modalRef.current = undefined;
      openRemote(tuner);
    };
    opening = {kind: 'discover', id: nextOpening(), token, close: closeDiscover, useTuner};
    replaceModal(opening);
  };
  const advancedSummary: string[] = [];
  const liveDraft = defaults.draft, recordingDraft = recordingDefaults.draft, storageDraft = recordingStorage.draft;
  // Each tab's Advanced names only its own changes.
  if (liveDraft && (!tab || tab === 'sources')) {
    if (liveDraft.bufferSeconds !== 8) advancedSummary.push(t('web.dvrSettings.buffer'));
    if (liveDraft.retrySeconds !== 60) advancedSummary.push(t('web.dvrSettings.retryWindow'));
    if (liveDraft.guideDays !== 7) advancedSummary.push(t('web.dvrSettings.guideDays'));
    if (liveDraft.userAgent) advancedSummary.push(t('web.dvrSettings.userAgent'));
    if (!liveDraft.discoveryEnabled) advancedSummary.push(t('web.dvrSettings.discovery'));
  }
  if (recordingDraft && (!tab || tab === 'recording')) {
    if (recordingDraft.beforeMs !== 60000 || recordingDraft.afterMs !== 180000) advancedSummary.push(t('next.settingsSpec.server.live.groups.6.rows.0.label'));
  }
  if (storageDraft && (!tab || tab === 'recording')) {
    if (storageDraft.keepDays || storageDraft.keepNewest) advancedSummary.push(t('next.settingsSpec.server.live.groups.6.rows.2.label'));
    if (storageDraft.floorBytes !== 10 * 1024**3 || storageDraft.capBytes) advancedSummary.push(t('next.settingsSpec.server.live.groups.7.rows.1.label'));
  }
  const show = (part: 'sources' | 'recording' | 'library') => !tab || tab === part;
  return <>
    {!!snapshot.error && <p role="alert" className={styles.error}>{errorMessage(snapshot.error)}</p>}
    {show('sources') && <SourceList snapshot={snapshot} refresh={() => {if (sourceCurrent()) void source.sources.load();}} add={kind => {
      if (!sourceCurrent()) return;
      if (kind === 'remote') openRemote();else if (kind === 'discover') openDiscover();else openUpload();
    }} configure={selected => {
      if (!sourceCurrent()) return;
      replaceModal({kind: 'settings', source: selected, controller: source.track(new SourceSettingsController(source.api, source.serverId, selected.id, source.current, source.reportError)), choices: {
        groups: source.track(new SourceChoicesController(source.api, selected.id, 'groups', source.current, source.reportError)), channels: source.track(new SourceChoicesController(source.api, selected.id, 'channels', source.current, source.reportError)),
      }});
    }} channels={selected => {if (sourceCurrent()) replaceModal({kind: 'channels', source: selected, controller: source.track(new ChannelMapController(source.api, source.serverId, selected.id, source.current, source.reportError))});}}
      act={(selected, action) => {if (!sourceCurrent()) return;if (action === 'remove') replaceModal({kind: 'remove', source: selected});else void source.sources.act(selected, action);}}/>}
    {show('sources') && !!defaults.loadError && <p role="alert" className={styles.error}>{errorMessage(defaults.loadError)}<Button size="small" onClick={() => {if (sourceCurrent()) void source.defaults.load();}}>{t('action.tryAgain')}</Button></p>}
    {show('sources') && !!defaults.saveError && <p role="alert" className={styles.error}>{errorMessage(defaults.saveError)}</p>}
    {show('sources') && <LiveDefaults form={source.defaults} isCurrent={sourceCurrent}/>}
    {show('recording') && <RecordingPage source={source} sources={snapshot.document?.sources ?? []}/>}
    {show('library') && libraryChannels}
    {(show('sources') || show('recording')) && <SettingsAdvanced open={advanced} onOpenChange={setAdvanced} summary={advancedSummary}>
      {show('sources') && <LiveDefaults form={source.defaults} isCurrent={sourceCurrent} advanced/>}
      {show('recording') && <RecordingAdvanced source={source}/>}
    </SettingsAdvanced>}
    {modal?.kind === 'remote' && <RemoteSourceDialog key={modal.id} openingId={modal.id} opening={modal.token} api={source.api} serverId={source.serverId} isCurrent={source.current} reportError={source.reportError} tuner={modal.tuner} close={modal.close} saved={modal.saved}/>}
    {modal?.kind === 'upload' && <UploadSourceDialog key={modal.id} openingId={modal.id} opening={modal.token} api={source.api} serverId={source.serverId} isCurrent={source.current} reportError={source.reportError} close={modal.close} saved={modal.saved}/>}
    {modal?.kind === 'discover' && <DiscoverTuners key={modal.id} openingId={modal.id} opening={modal.token} api={source.api} serverId={source.serverId} isCurrent={source.current} reportError={source.reportError} close={modal.close} onUseTuner={modal.useTuner}/>}
    {modal?.kind === 'settings' && <SourceSettingsDialog controller={modal.controller} choices={modal.choices} name={modal.source.name} guides={snapshot.document?.sources ?? []} acquisition={modal.source.acquisition} enabled={snapshot.document?.sources.some(row => row.id === modal.source.id) ? snapshot.document.sources.find(row => row.id === modal.source.id)!.paused === false : undefined} sourceBusy={!!snapshot.busy || snapshot.loading} setEnabled={enabled => {
      const latest = source.sources.getSnapshot(), selected = latest.document?.sources.find(row => row.id === modal.source.id);
      if (sourceCurrent() && modalRef.current === modal && !latest.busy && !latest.loading && selected && (!selected.paused) !== enabled) void source.sources.act(selected, 'toggle');
    }} close={close} changed={() => {if (sourceCurrent() && modalRef.current === modal) void source.sources.load();}}/>}
    {modal?.kind === 'channels' && <ChannelMapDialog controller={modal.controller} name={modal.source.name} close={close}/>}
    {modal?.kind === 'remove' && <Dialog footerDismisses open title={t('web.liveTv.removeTitle', {name: modal.source.name})} description={t('web.liveTv.removeBody')} onOpenChange={open => {if (!open) close();}}
      footer={<><Button size="small" variant="text" onClick={close}>{t('action.cancel')}</Button><Button size="small" variant="primary" loading={!!snapshot.busy} onClick={() => {if (sourceCurrent()) void source.sources.act(modal.source, 'remove').then(ok => {if (ok && sourceCurrent()) closeExact(modal);});}}>{t('web.liveTv.removeSource')}</Button></>}><></></Dialog>}
  </>;
}
