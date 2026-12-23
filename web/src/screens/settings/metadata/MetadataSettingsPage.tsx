import {refreshAllMetadata} from '@core/server-admin/metadata-refresh.ts';
import {useCallback, useEffect, useRef, useState, type ReactNode} from 'react';
import {useBlocker} from '@tanstack/react-router';
import {defaultI18n, type MessageId} from '@i18n';
import {artworkLimitBytes, artworkLimitText, metadataSettingsService, openSubtitlesSummary, type ArtworkMaxEdge, type ArtworkPreference, type ArtworkLanguage, type MetadataAdvanced, type MetadataSettings, type MetadataSettingsChange, type MetadataLibraryChange, type MetadataLibrarySettings} from '@core/metadata-settings.ts';
import type {LibraryContentApi} from '@core/library-content.ts';
import {rebaseDraft} from '@core/freshness-actions.ts';
import {settingsRowIndex} from '@core/presentation/settings-spec.ts';
import {presentError} from '@core/presentation/errors.ts';
import {Button, Select, Switch, TextField} from '../../../kit/controls';
import {SettingsAdvanced, SettingsGroup} from '../../../kit/settings';
import {Dialog} from '../../../kit/overlays';
import {Skeleton} from '../../../kit/states';
import {handleProfilePinManage, isProfilePinManageError} from '../pin-manage';
import {MetadataLibraries} from './MetadataLibraries';
import styles from './metadata-settings.module.css';
import {SettingsRow} from '../../../kit/shell/SettingsSurfaces';

const t = defaultI18n.t;
type SecretDraft = Readonly<{value: string; remove: boolean}>;
const emptySecret = (): SecretDraft => ({value: '', remove: false});
type Draft = {artworkLanguage?: ArtworkLanguage;artworkPreference?: ArtworkPreference;onlineLookups?: boolean;defaultLanguage?: string; defaultRegion?: string; libraries: Record<string, MetadataLibraryChange>; limit: string; adult: boolean; edge?: ArtworkMaxEdge; tmdb: SecretDraft; tvdb: SecretDraft; subtitleKey: SecretDraft; subtitleUser: string; subtitlePassword: string; advanced?: Partial<Pick<MetadataAdvanced, 'refreshPolicy' | 'fallbackLanguage' | 'animeTitles'>>; acoustid: SecretDraft};
const draftFor = (document: MetadataSettings): Draft => ({artworkLanguage: document.artworkLanguage, artworkPreference: document.artworkPreference, onlineLookups: document.onlineLookups, defaultLanguage: document.defaultLanguage, defaultRegion: document.defaultRegion, libraries: {}, limit: document.localArtworkLimitBytes === undefined ? '' : artworkLimitText(document.localArtworkLimitBytes), adult: document.includeAdult, edge: document.artworkMaxEdge,
  tmdb: emptySecret(), tvdb: emptySecret(), subtitleKey: emptySecret(), subtitleUser: document.openSubtitlesUsername, subtitlePassword: '', acoustid: emptySecret(),
  advanced: document.advanced && {refreshPolicy: document.advanced.refreshPolicy, fallbackLanguage: document.advanced.fallbackLanguage, animeTitles: document.advanced.animeTitles}});
/** Whether a failed save may have reached the server, or was refused because the settings had changed: either way the page's
 * copy, and the revisions a repeated save would name, are out of date. */
const staleAfter = (error: unknown): boolean => {
  const status = (error as {status?: unknown} | null)?.status;
  return typeof status !== 'number' || status === 409 || status === 412 || status >= 500;
};
/** The unsaved choices carried onto newer settings. A library's choices name the revision it has now; choices for a library
 * that is gone, or that it already has, are dropped. */
export function rebaseSettingsDraft(document: MetadataSettings, draft: Draft, fresh: MetadataSettings): Draft {
  const {merged} = rebaseDraft(draftFor(document), draft, draftFor(fresh));
  const libraries: Record<string, MetadataLibraryChange> = {};
  for (const row of fresh.libraries ?? []) {
    const change = draft.libraries[row.id];
    if (!change) continue;
    const {id: _id, expectedRevision: _revision, ...chosen} = change;
    const left = Object.entries(chosen).filter(([key, value]) => value !== (row as Readonly<Record<string, unknown>>)[key]);
    if (left.length) libraries[row.id] = {id: row.id, expectedRevision: row.revision, ...Object.fromEntries(left)};
  }
  return {...merged, libraries};
}
const advancedKeys = ['refreshPolicy', 'fallbackLanguage', 'animeTitles'] as const;
const secretValue = (draft: SecretDraft): string | undefined => draft.remove ? '' : draft.value.trim() || undefined;
const terminal = (error: unknown): boolean => {
  if (!error || typeof error !== 'object' || isProfilePinManageError(error)) return false;
  const value = error as {status?: number; statusCode?: number; code?: string};
  return value.status === 401 || value.status === 403 || value.statusCode === 401 || value.statusCode === 403 || ['unauthorized', 'forbidden', 'not_permitted'].includes(value.code ?? '');
};
function metadataDraftDiff(document: MetadataSettings, draft: Draft) {
  const hasLimit = document.localArtworkLimitBytes !== undefined;
  const bytes = hasLimit ? artworkLimitBytes(draft.limit) : undefined;
  const limitProblem = hasLimit && bytes === undefined;
  const subtitleChanges = {
    ...(secretValue(draft.subtitleKey) !== undefined ? {openSubtitlesApiKey: secretValue(draft.subtitleKey)} : {}),
    ...(draft.subtitleUser !== document.openSubtitlesUsername ? {openSubtitlesUsername: draft.subtitleUser.trim()} : {}),
    ...(draft.subtitlePassword ? {openSubtitlesPassword: draft.subtitlePassword} : {}),
  };
  const advancedChanges: Partial<MetadataSettingsChange> = {
    ...Object.fromEntries(advancedKeys.filter(key => draft.advanced && document.advanced && draft.advanced[key] !== document.advanced[key]).map(key => [key, draft.advanced![key]])),
    ...(secretValue(draft.acoustid) !== undefined ? {acoustidKey: secretValue(draft.acoustid)} : {}),
  };
  const advancedCount = Object.keys(advancedChanges).length;
  const dirty = advancedCount > 0 || draft.artworkLanguage !== document.artworkLanguage || draft.artworkPreference !== document.artworkPreference || draft.onlineLookups !== document.onlineLookups || draft.defaultLanguage !== document.defaultLanguage || draft.defaultRegion !== document.defaultRegion || bytes !== document.localArtworkLimitBytes || draft.adult !== document.includeAdult || draft.edge !== document.artworkMaxEdge || secretValue(draft.tmdb) !== undefined || secretValue(draft.tvdb) !== undefined || Object.keys(subtitleChanges).length > 0 || Object.keys(draft.libraries).length > 0;
  const pendingCount = Number(draft.artworkLanguage !== document.artworkLanguage) + Number(draft.artworkPreference !== document.artworkPreference) + Number(draft.onlineLookups !== document.onlineLookups) + Number(draft.defaultLanguage !== document.defaultLanguage) + Number(draft.defaultRegion !== document.defaultRegion) + Number(bytes !== document.localArtworkLimitBytes) + Number(draft.adult !== document.includeAdult) + Number(draft.edge !== document.artworkMaxEdge)
    + Number(secretValue(draft.tmdb) !== undefined) + Number(secretValue(draft.tvdb) !== undefined) + Object.keys(subtitleChanges).length
    + Object.values(draft.libraries).reduce((count, change) => count + Object.keys(change).length - 2, 0) + advancedCount;
  return {hasLimit, bytes, limitProblem, subtitleChanges, advancedChanges, dirty, pendingCount};
}
/** The Advanced summary names only what differs from the spec defaults, among the fields the server has. */
function advancedSummary(advanced: MetadataAdvanced): string[] {
  const parts: string[] = [];
  const named = (id: string, value: string | undefined, fallback: string) => {
    if (value === undefined || value === fallback) return;
    const option = settingsRowIndex.get(id)?.row.control.options?.find(candidate => String(candidate.value) === value);
    if (option) parts.push(t(option.label));
  };
  named('metadata.refresh', advanced.refreshPolicy, 'regular');
  named('metadata.fallbackLanguage', advanced.fallbackLanguage, 'en');
  named('metadata.animeTitles', advanced.animeTitles, 'language');
  if (advanced.acoustidKeyConfigured) parts.push(t('next.settingsSpec.server.metadata.advanced.groups.3.title'));
  return parts;
}
const retired = () => Object.assign(new Error('metadata_scope_ended'), {name: 'AbortError'});
type Owned = {service: ReturnType<typeof metadataSettingsService>; current: () => boolean; refreshAll: () => Promise<void>};

/** Only fields with real metadata-settings producers are offered. Credentials are local,
 * write-only drafts; neither a failed read nor a revision conflict silently resends them. */
/** `recommendations`: the spec's Recommendations group (the title dataset switch), rendered by the generic runtime rows. */
export function MetadataSettingsPage({api, isCurrent, onLibraries, recommendations, reportError}: {api: LibraryContentApi; isCurrent: () => boolean; onLibraries: () => void; recommendations?: ReactNode; reportError?: (error: unknown) => void}) {
  const active = useRef<{api: LibraryContentApi; isCurrent: () => boolean; reportError?: (error: unknown) => void}>({api, isCurrent, reportError}); active.current = {api, isCurrent, reportError};
  const [owned, setOwned] = useState<Owned>(), [document, setDocument] = useState<MetadataSettings>(), [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [denied, setDenied] = useState(false), [reload, setReload] = useState(0);
  const flight = useRef(false), refreshTrigger = useRef<HTMLButtonElement>(null);
  const [refreshStarted, setRefreshStarted] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false), [confirmRefresh, setConfirmRefresh] = useState(false);
  useEffect(() => {
    const lifetime = new AbortController(); let live = true;
    const current = () => live && !lifetime.signal.aborted && active.current.api === api && active.current.isCurrent === isCurrent && isCurrent();
    const clear = () => {live = false; lifetime.abort(); setDenied(true); setDocument(undefined); setDraft(undefined);};
    const request = async <T,>(path: string, method?: string, body?: unknown, _signal?: AbortSignal, options?: Readonly<{headers?: Readonly<Record<string, string>>}>): Promise<T> => {
      if (!current()) throw retired();
      try {
        const result = await api.request<T>(path, method, body, lifetime.signal, options);
        if (!current()) throw retired();
        return result;
      } catch (problem) {
        if (current() && handleProfilePinManage(problem, active.current.reportError)) throw problem;
        if (terminal(problem) && current()) clear();
        throw problem;
      }
    };
    const service = metadataSettingsService(request);
    const scope = {service, current, refreshAll: () => refreshAllMetadata({request}, lifetime.signal)}; setOwned(scope); setDenied(false); setDocument(undefined); setDraft(undefined); setError(undefined); setRefreshStarted(false); setBusy(true); flight.current = true;
    void service.read().then(next => {if (current()) {setDocument(next); setDraft(draftFor(next));}}, problem => {
      if (current()) setError(presentError(problem, 'server-console').body);
    }).finally(() => {if (current()) {flight.current = false; setBusy(false);}});
    return () => {live = false; lifetime.abort(); flight.current = false;};
  }, [api, isCurrent, reload]);
  const current = () => !denied && !!owned?.current();
  const diff = document && draft ? metadataDraftDiff(document, draft) : undefined;
  const unsaved = Boolean(!denied && isCurrent() && owned?.current() && diff?.dirty);
  const unsavedRef = useRef(unsaved); unsavedRef.current = unsaved;
  const shouldBlock = useCallback(() => unsavedRef.current, []);
  const leaveBlocker = useBlocker({shouldBlockFn: shouldBlock, enableBeforeUnload: unsaved, disabled: !unsaved, withResolver: true});
  if (!isCurrent() || denied) return <p role="alert">{t('next.remoteSources.error.forbidden')}</p>;
  const problem = error && <p role="alert">{error}</p>;
  if (!document || !draft || !diff || !owned || !owned.current()) return busy ? <div aria-busy="true"><Skeleton quiet height={72}/><Skeleton quiet height={96}/><Skeleton quiet height={96}/></div>
    : <>{problem}<Button size="small" onClick={() => setReload(value => value + 1)}>{t('action.tryAgain')}</Button></>;
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {if (!flight.current && current()) {setDraft({...draft, [key]: value}); setError(undefined);}};
  const setLibrary = (row: MetadataLibrarySettings, patch: Partial<Omit<MetadataLibraryChange, 'id' | 'expectedRevision'>>) => {
    if (flight.current || !current()) return;
    setDraft(previous => {
      if (!previous) return previous;
      const value: {-readonly [K in keyof MetadataLibraryChange]: MetadataLibraryChange[K]} = {...previous.libraries[row.id], id: row.id, expectedRevision: row.revision, ...patch};
      if (value.agent === 'local') delete value.lyricsSource;
      for (const key of ['agent', 'lyricsSource', 'episodeThumbnailMode', 'scrubPreviews'] as const) if (value[key] === row[key]) delete value[key];
      const libraries = {...previous.libraries};
      if (Object.keys(value).length > 2) libraries[row.id] = value; else delete libraries[row.id];
      return {...previous, libraries};
    });
    setError(undefined);
  };
  // The artwork limit is a row only on a server that has one; elsewhere nothing about it is sent.
  const {hasLimit, bytes, limitProblem, subtitleChanges, advancedChanges, dirty, pendingCount} = diff;
  const save = async () => {
    if (flight.current || !current() || limitProblem || !dirty) return;
    flight.current = true; setBusy(true); setError(undefined);
    const change: MetadataSettingsChange = {...(draft.artworkLanguage !== document.artworkLanguage ? {artworkLanguage: draft.artworkLanguage} : {}), ...(draft.artworkPreference !== document.artworkPreference ? {artworkPreference: draft.artworkPreference} : {}), ...(draft.onlineLookups !== document.onlineLookups ? {onlineLookups: draft.onlineLookups} : {}), ...(draft.defaultLanguage !== document.defaultLanguage ? {defaultLanguage: draft.defaultLanguage} : {}), ...(draft.defaultRegion !== document.defaultRegion ? {defaultRegion: draft.defaultRegion} : {}), libraries: Object.values(draft.libraries), expectedRevision: document.revision, ...(bytes !== undefined ? {localArtworkLimitBytes: bytes} : {}), includeAdult: draft.adult, ...(draft.edge !== undefined ? {artworkMaxEdge: draft.edge} : {}),
      ...(secretValue(draft.tmdb) !== undefined ? {tmdbReadToken: secretValue(draft.tmdb)} : {}), ...(secretValue(draft.tvdb) !== undefined ? {tvdbProjectKey: secretValue(draft.tvdb)} : {}), ...subtitleChanges, ...advancedChanges};
    // The explicit request owns these values from here. No retry draft retains a secret.
    const kept: Draft = {...draft, tmdb: emptySecret(), tvdb: emptySecret(), subtitleKey: emptySecret(), subtitlePassword: '', acoustid: emptySecret()};
    setDraft(kept);
    try {const next = await owned.service.save(change); if (current()) {setDocument(next); setDraft(draftFor(next));}}
    catch (reason) {
      if (!current()) return;
      setError(presentError(reason, 'server-console').body);
      const fresh = staleAfter(reason) ? await owned.service.read().catch(() => undefined) : undefined;
      if (fresh && current()) {setDocument(fresh); setDraft(rebaseSettingsDraft(document, kept, fresh));}
    }
    finally {if (current()) {flight.current = false; setBusy(false);}}
  };
  const refreshAll = async () => {
    if (flight.current || !current()) return;
    flight.current = true; setBusy(true); setError(undefined); setRefreshStarted(false); setConfirmRefresh(false);
    try {await owned.refreshAll(); if (current()) setRefreshStarted(true);}
    catch (reason) {if (current()) setError(presentError(reason, 'server-console').body);}
    finally {if (current()) {flight.current = false; setBusy(false);}}
  };
  const check = async () => {
    if (flight.current || !current() || Object.keys(subtitleChanges).length) return;
    flight.current = true; setBusy(true); setError(undefined);
    try {const next = await owned.service.checkOpenSubtitles(); if (current()) setDocument({...document, openSubtitles: next});}
    catch (reason) {if (current()) setError(presentError(reason, 'server-console').body);}
    finally {if (current()) {flight.current = false; setBusy(false);}}
  };
  const secret = (key: 'tmdb' | 'tvdb' | 'subtitleKey' | 'acoustid', label: MessageId, configured: boolean): ReactNode => {
    const value = draft[key];
    return <SettingsRow label={t(label)} help={key === 'subtitleKey' ? t('next.settingsSpec.server.metadata.groups.4.rows.1.help') : key === 'acoustid' ? t('next.settingsSpec.server.metadata.advanced.groups.3.rows.0.help') : t('server.metadata.keyHelp')} stacked>
      <div className={styles.keyControl}><p>{t(value.remove ? 'server.metadata.keyRemoving' : key === 'acoustid' ? (configured ? 'server.metadata.keySet' : document.advanced?.acoustidKeySource === 'environment' ? 'server.metadata.acoustidServer' : 'server.metadata.acoustidNone') : key === 'subtitleKey' ? document.openSubtitles.keySource === 'owner' ? 'server.metadata.openSubtitlesKeyOwn' : document.openSubtitles.keySource === 'environment' ? 'server.metadata.openSubtitlesKeyEnvironment' : 'server.metadata.openSubtitlesKeyNone' : configured ? 'server.metadata.keySet' : key === 'tmdb' && document.tmdbCredentialUnreadable ? 'server.metadata.keyUnreadable' : 'server.metadata.keyOurs')}</p>
        <TextField type="password" aria-label={t(label)} value={value.value} autoComplete="off" spellCheck={false} maxLength={2048} disabled={busy || value.remove}
          placeholder={t(configured ? 'server.metadata.keyReplace' : 'server.metadata.keyPaste')} onChange={event => set(key, {value: event.currentTarget.value, remove: false})}/>
        {configured && <Button size="small" variant="text" disabled={busy} onClick={() => set(key, {value: '', remove: !value.remove})}>{t(value.remove ? 'server.metadata.keyKeep' : key === 'subtitleKey' ? 'server.metadata.openSubtitlesRemoveKey' : 'server.metadata.keyRemove')}</Button>}
      </div>
    </SettingsRow>;
  };
  const summary = openSubtitlesSummary(document.openSubtitles, defaultI18n);
  const specSelect = (id: 'metadata.refresh' | 'metadata.fallbackLanguage' | 'metadata.animeTitles', key: 'refreshPolicy' | 'fallbackLanguage' | 'animeTitles') => {
    const row = settingsRowIndex.get(id)?.row;
    const chosen = draft.advanced?.[key];
    if (!row?.control.options || chosen === undefined) return null;
    const options = row.control.options.map(option => ({value: String(option.value), label: t(option.label), description: option.hint ? t(option.hint) : undefined}));
    return <SettingsRow label={t(row.label)} help={row.help ? t(row.help) : undefined}>
      <Select aria-label={t(row.label)} value={chosen} disabled={busy} options={options} onValueChange={value => {if (options.some(option => option.value === value)) set('advanced', {...draft.advanced, [key]: value});}}/>
    </SettingsRow>;
  };
  return <div data-testid="server-metadata-settings">
    {problem}
    <SettingsGroup title={t('server.metadata.lookups')}>
      {typeof document.onlineLookups === 'boolean' ? <SettingsRow label={t('next.settingsSpec.server.metadata.groups.0.rows.0.label')} help={t('next.settingsSpec.server.metadata.groups.0.rows.0.help')}><Switch aria-label={t('next.settingsSpec.server.metadata.groups.0.rows.0.label')} checked={draft.onlineLookups === true} disabled={busy} onCheckedChange={value => set('onlineLookups', value)}/></SettingsRow> : null}
      <SettingsRow label={t('metadata.settings.includeAdult')} help={t('server.metadata.adultHelp')}><Switch aria-label={t('metadata.settings.includeAdult')} checked={draft.adult} disabled={busy} onCheckedChange={value => set('adult', value)}/></SettingsRow>
      {/* spec server-metadata, Lookup: online, adult, then what each library uses. */}
      {(!document.librariesComplete || !document.libraries?.length) && <SettingsRow label={t('server.metadata.perLibrary')} help={t('server.metadata.perLibraryHelp')}><Button size="small" onClick={() => {if (current()) onLibraries();}}>{t('settings.server.libraries')}</Button></SettingsRow>}
      {document.librariesComplete && !!document.libraries?.length && <MetadataLibraries libraries={document.libraries} changes={draft.libraries} busy={busy} onChange={setLibrary}/>}
    </SettingsGroup>
    {(document.defaultLanguage && document.defaultRegion) ? <SettingsGroup title={t('next.settingsSpec.server.metadata.groups.1.title')}>
      {(['metadata.language', 'metadata.region'] as const).map(id => {
        const row = settingsRowIndex.get(id)?.row;
        if (!row?.control.options) return null;
        const field = id === 'metadata.language' ? 'defaultLanguage' : 'defaultRegion';
        return <SettingsRow key={id} label={t(row.label)} help={row.help ? t(row.help) : undefined}>
          <Select aria-label={t(row.label)} value={draft[field] ?? ''} disabled={busy} options={row.control.options.filter(option => typeof option.value === 'string').map(option => ({value: String(option.value), label: t(option.label)}))} onValueChange={value => set(field, value)}/>
        </SettingsRow>;
      })}
    </SettingsGroup> : null}
    <SettingsGroup title={t('next.settingsSpec.server.metadata.groups.2.title')}>
      {secret('tmdb', 'metadata.settings.tmdbToken', document.tmdbCredentialConfigured)}
      {document.tvdbCredentialConfigured !== undefined && secret('tvdb', 'metadata.settings.tvdbKey', document.tvdbCredentialConfigured)}
      <SettingsRow label={t('next.settingsSpec.server.metadata.groups.2.rows.2.label')} help={t('next.settingsSpec.server.metadata.groups.2.rows.2.help')}>{null}</SettingsRow>
    </SettingsGroup>
    {(document.artworkPreference || document.artworkLanguage) ? <SettingsGroup title={t('next.settingsSpec.server.metadata.groups.3.title')}>
      {document.artworkPreference ? <SettingsRow label={t('next.settingsSpec.server.metadata.groups.3.rows.0.label')} help={t('next.settingsSpec.server.metadata.groups.3.rows.0.help')}>
        <Select aria-label={t('next.settingsSpec.server.metadata.groups.3.rows.0.label')} value={draft.artworkPreference ?? ''} disabled={busy} options={[{value: 'folders', label: t('next.settingsSpec.server.metadata.groups.3.rows.0.control.options.0.label')}, {value: 'online', label: t('next.settingsSpec.server.metadata.groups.3.rows.0.control.options.1.label')}]} onValueChange={value => {if (value === 'folders' || value === 'online') set('artworkPreference', value);}}/>
      </SettingsRow> : null}
      {document.artworkLanguage ? <SettingsRow label={t('next.settingsSpec.server.metadata.groups.3.rows.1.label')}>
        <Select aria-label={t('next.settingsSpec.server.metadata.groups.3.rows.1.label')} value={draft.artworkLanguage ?? ''} disabled={busy} options={[{value: 'same', label: t('next.settingsSpec.server.metadata.groups.3.rows.1.control.options.0.label')}, {value: 'en', label: t('next.settingsSpec.server.metadata.groups.3.rows.1.control.options.1.label')}, {value: 'textless', label: t('next.settingsSpec.server.metadata.groups.3.rows.1.control.options.2.label')}]} onValueChange={value => {if (value === 'same' || value === 'en' || value === 'textless') set('artworkLanguage', value);}}/>
      </SettingsRow> : null}
    </SettingsGroup> : null}
    <SettingsGroup title={t('next.settingsSpec.server.metadata.groups.4.title')}>
      <SettingsRow label={t('next.settingsSpec.server.metadata.groups.4.rows.0.label')} help={t('metadata.settings.returnFromKeyHelp')}><a href="https://www.opensubtitles.com/en/consumers" target="_blank" rel="noopener noreferrer">{t('server.metadata.openSubtitlesGetKey')}</a></SettingsRow>
      {secret('subtitleKey', 'server.metadata.openSubtitlesKey', document.openSubtitlesKeyConfigured)}
      <SettingsRow label={t('server.metadata.openSubtitlesUser')} help={t('server.metadata.openSubtitlesAccountHelp')}><TextField aria-label={t('server.metadata.openSubtitlesUser')} placeholder={t('next.settingsSpec.server.metadata.groups.4.rows.2.control.placeholder')} autoComplete="off" spellCheck={false} maxLength={512} value={draft.subtitleUser} disabled={busy} onChange={event => {if (!flight.current && current()) {const subtitleUser = event.currentTarget.value; setDraft({...draft, subtitleUser, subtitlePassword: ''}); setError(undefined);}}}/></SettingsRow>
      {!!draft.subtitleUser.trim() && <SettingsRow label={t('server.metadata.openSubtitlesPassword')} help={document.openSubtitlesPasswordConfigured ? t('server.metadata.openSubtitlesPasswordSaved') : t('next.settingsSpec.server.metadata.groups.4.rows.3.help')}>
        <TextField aria-label={t('server.metadata.openSubtitlesPassword')} placeholder={t('next.settingsSpec.server.metadata.groups.4.rows.3.control.placeholder')} type="password" autoComplete="new-password" maxLength={512} value={draft.subtitlePassword} disabled={busy} onChange={event => set('subtitlePassword', event.currentTarget.value)}/>
      </SettingsRow>}
      <SettingsRow label={t('server.metadata.openSubtitlesConnection')} help={Object.keys(subtitleChanges).length ? t('server.metadata.openSubtitlesTestUnsaved') : summary.downloads}>
        <div><p>{summary.text}</p><Button size="small" disabled={busy || !!Object.keys(subtitleChanges).length || document.openSubtitles.keySource === 'none'} onClick={() => {void check();}}>{t(busy ? 'server.metadata.openSubtitlesTesting' : 'server.metadata.openSubtitlesTest')}</Button></div>
      </SettingsRow>
    </SettingsGroup>
    {recommendations}
    {/* Refresh all is an action; stored Advanced settings require a published field. */}
    {(() => {
      const advanced = document.advanced;
      const languages = advanced?.fallbackLanguage !== undefined || advanced?.animeTitles !== undefined;
      const artwork = hasLimit || document.artworkMaxEdge !== undefined;
      const music = advanced?.acoustidKeyConfigured !== undefined;
      const used = document.localArtworkUsedBytes ?? 0, limit = document.localArtworkLimitBytes ?? 0;
      return <SettingsAdvanced open={advancedOpen} onOpenChange={setAdvancedOpen} summary={advanced ? advancedSummary(advanced) : []}>
        <SettingsGroup title={t('next.settingsSpec.server.metadata.advanced.groups.0.title')} advanced>
          {specSelect('metadata.refresh', 'refreshPolicy')}
          <SettingsRow label={t('next.settingsSpec.server.metadata.advanced.groups.0.rows.1.label')} help={refreshStarted ? t('server.metadata.refreshAllRunning') : t('next.settingsSpec.server.metadata.advanced.groups.0.rows.1.help')}>
            <Button ref={refreshTrigger} size="small" variant="glass" disabled={busy || dirty} onClick={() => {if (current()) setConfirmRefresh(true);}}>{t('next.settingsSpec.server.metadata.advanced.groups.0.rows.1.control.label')}</Button>
          </SettingsRow>
        </SettingsGroup>
        {languages ? <SettingsGroup title={t('next.settingsSpec.server.metadata.advanced.groups.1.title')} advanced>
          {specSelect('metadata.fallbackLanguage', 'fallbackLanguage')}
          {specSelect('metadata.animeTitles', 'animeTitles')}
        </SettingsGroup> : null}
        {artwork ? <SettingsGroup title={t('next.settingsSpec.server.metadata.advanced.groups.2.title')} advanced>
          {hasLimit ? <>
            <SettingsRow label={t('metadata.settings.artworkLimit')} help={t('server.metadata.artworkUsed', {used: defaultI18n.bytes(used), limit: defaultI18n.bytes(limit)})}>
              <TextField aria-label={t('metadata.settings.artworkLimit')} inputMode="decimal" value={draft.limit} disabled={busy} onChange={event => set('limit', event.currentTarget.value)} trailing={t('settings.unit.gb')} error={limitProblem ? t('server.metadata.limitProblem') : undefined}/>
            </SettingsRow>
            <progress className={styles.usage} max={limit} value={Math.min(used, limit)} aria-label={t('metadata.settings.artworkUsage')} aria-valuetext={t('server.metadata.artworkUsed', {used: defaultI18n.bytes(used), limit: defaultI18n.bytes(limit)})}/>
          </> : null}
          {draft.edge !== undefined ? <SettingsRow label={t('next.settingsSpec.server.metadata.advanced.groups.2.rows.1.label')}><Select aria-label={t('next.settingsSpec.server.metadata.advanced.groups.2.rows.1.label')} value={String(draft.edge)} disabled={busy}
            options={[{value: '1280', label: t('next.settingsSpec.server.metadata.advanced.groups.2.rows.1.control.options.0.label')}, {value: '1920', label: t('next.settingsSpec.server.metadata.advanced.groups.2.rows.1.control.options.1.label')}, {value: '2560', label: t('next.settingsSpec.server.metadata.advanced.groups.2.rows.1.control.options.2.label')}]} onValueChange={value => {if (value === '1280' || value === '1920' || value === '2560') set('edge', Number(value) as ArtworkMaxEdge);}}/></SettingsRow> : null}
        </SettingsGroup> : null}
        {music ? <SettingsGroup title={t('next.settingsSpec.server.metadata.advanced.groups.3.title')} advanced>
          {secret('acoustid', 'next.settingsSpec.server.metadata.advanced.groups.3.rows.0.label', advanced?.acoustidKeyConfigured === true)}
        </SettingsGroup> : null}
      </SettingsAdvanced>;
    })()}
    <Dialog footerDismisses open={confirmRefresh} size="sm" role="alertdialog" returnFocusRef={refreshTrigger} onOpenChange={open => {if (!open) setConfirmRefresh(false);}} title={t('next.settingsSpec.server.metadata.advanced.groups.0.rows.1.label')}
      description={t('next.settingsSpec.server.metadata.advanced.groups.0.rows.1.control.confirm')}
      footer={<><Button size="small" variant="text" disabled={busy} onClick={() => setConfirmRefresh(false)}>{t('action.cancel')}</Button><Button size="small" variant="primary" disabled={busy} onClick={() => {void refreshAll();}}>{t('next.settingsSpec.server.metadata.advanced.groups.0.rows.1.control.label')}</Button></>}>{null}</Dialog>
    <Dialog footerDismisses open={leaveBlocker.status === 'blocked'} size="sm" role="alertdialog" onOpenChange={open => {if (!open) leaveBlocker.reset?.();}} title={t('settings.save.unsaved')}
      description={t('web.metadata.pendingCount', {count: pendingCount})}
      footer={<><Button size="small" variant="text" onClick={() => leaveBlocker.reset?.()}>{t('action.cancel')}</Button><Button size="small" variant="primary" onClick={() => leaveBlocker.proceed?.()}>{t('metadata.settings.discard')}</Button></>}>{null}</Dialog>
    {dirty ? <div className={styles.saveBar}><span className={styles.pending}>{t('web.metadata.pendingCount', {count: pendingCount})}</span><Button size="small" variant="text" disabled={busy} onClick={() => {if (current()) {setDraft(draftFor(document)); setError(undefined);}}}>{t('metadata.settings.discard')}</Button>
      <Button size="small" variant="primary" disabled={busy || limitProblem} onClick={() => {void save();}}>{t('web.metadata.saveChanges')}</Button></div> : null}
    {error ? <Button size="small" variant="text" disabled={busy} onClick={() => {if (current()) setReload(value => value + 1);}}>{t('action.refresh')}</Button> : null}
  </div>;
}
