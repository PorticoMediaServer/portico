import {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {AppSessionRecord, SignInKind} from '@core/app-sessions.ts';
import type {HostedServer} from '@core/index.ts';
import {presentError} from '@core/presentation/errors.ts';
import {RouteError} from '@core/route-identity.ts';
import {defaultI18n} from '@i18n';
import {defineWebScreen} from '../../route-registry';
import {router} from '../../router';
import {createBrowserAccountEntry, type BrowserAccountEntry} from '../../platform/account-entry';
import {browserAccountOrigin} from '../../platform/account-origin';
import {porticoAccountHolder} from '../../platform/portico-account-holder';
import {porticoCodeSignIn, type PorticoCodeAccess, type PorticoCodeChallenge} from '../../platform/portico-code-sign-in';
import {browserAppSessions, observeBrowserSessionChanges, readEntryAppSessions} from '../../platform/server-connections';
import {browserAppSessionActions, signOutBrowserPorticoAccount} from '../../platform/app-sessions';
import {browserServerDisplay} from '../../platform/server-display';
import {Button} from '../../kit/controls';
import {Icon} from '../../kit/Icon';
import {ProfileAvatarFace} from '../../kit/shell/AccountSurfaces';
import {CountdownRing} from '../../kit/states';
import {LocalServerAddress} from '../../kit/accounts/ServerSwitcher';
import {currentServedServerOrigin} from '../../platform/served-origin';
import wordmark from '../../shell/wordmark.svg';
import {AccountSignInView} from './AccountSignInView';
import {HostedServersScreen} from './HostedServers';
import {currentWebEnvironment} from '../../platform/environment';
import {AccountSignInForm} from './sign-in-form';
import {PorticoCodeStage} from './PorticoCodeStage';
import {savedServerChoices, type SavedServerChoice} from './saved-server-choices';
import styles from './mweb-chooser.module.css';

const t = defaultI18n.t;

/** The frame's saved-server facts. Presence and ownership are optional display evidence:
 * the saved-session runtime knows the name and sign-in kind, never the account's last-seen
 * or owner facts. The DEV specimen supplies the drawn facts through this same typed row. */
export type MobileChooserRow = Readonly<{
  id: string;
  label: string;
  signIn: SignInKind;
  selected: boolean;
  status?: Readonly<{kind: 'online'}> | Readonly<{kind: 'seen'; at: string}> | Readonly<{kind: 'never'}>;
  owner?: boolean;
  administrator?: boolean;
}>;
/** The directory facts the chooser can display; the account service owns their truth. */
export type DirectoryFacts = Readonly<{
  id: string; name: string; status: string; role?: string;
  presence: Readonly<{lastSeenAt: string | null}>;
  ownedByMe: boolean;
}>;
/** Genuine account-directory facts enrich saved rows. A saved row with no directory
 * entry keeps only its saved facts; a sign-in kind never stands in for presence. */
export function mobileChooserRows(choices: readonly SavedServerChoice[], directory: readonly DirectoryFacts[]): readonly MobileChooserRow[] {
  const byId = new Map(directory.map(item => [item.id, item]));
  return choices.map(choice => {
    const item = byId.get(choice.id);
    if (!item) return choice;
    // A Portico Account's signed list (`listed`) says nothing about whether a server is up: no status.
    const status: MobileChooserRow['status'] = item.status === 'active' ? {kind: 'online'}
      : item.presence.lastSeenAt ? {kind: 'seen', at: item.presence.lastSeenAt} : item.status === 'listed' ? undefined : {kind: 'never'};
    return {...choice, label: item.name.trim() || choice.label, ...(status ? {status} : {}), ...(item.ownedByMe ? {owner: true} : item.role === 'admin' ? {administrator: true} : {})};
  });
}
export type MobileChooserAttempt =
  | Readonly<{kind: 'loading'}>
  | Readonly<{kind: 'opening'; row: MobileChooserRow}>
  | Readonly<{kind: 'waiting'; row: MobileChooserRow; seconds: number; total: number}>
  | Readonly<{kind: 'unreachable'; row: MobileChooserRow}>
  | Readonly<{kind: 'refused'; row: MobileChooserRow}>
  | Readonly<{kind: 'unconfirmed'; row: MobileChooserRow}>
  | Readonly<{kind: 'loadFailed'}>;
export type MobileChooserProps = Readonly<{
  rows: readonly MobileChooserRow[];
  initial?: string;
  attempt?: MobileChooserAttempt;
  busy?: boolean;
  notice?: string;
  /** The frame was drawn with day-month dates; production keeps the app's locale formatter. */
  formatSeen?: (iso: string) => string;
  onChoose: (row: MobileChooserRow) => void;
  onRefresh: () => void;
  onLocal: () => void;
  onDifferentAccount?: () => void;
  /** Signs in with a Portico Account here, where the app can't leave for web.getportico.tv (the
   * desktop app). With no server to list yet, this and a local server's address are the two ways in. */
  onAccount?: () => void;
  /** The account signed in to has no servers. */
  accountEmpty?: boolean;
  onCheckNow: () => void;
  onOther: () => void;
  /** Back to the server you're on; absent when none is open. */
  onCancel?: () => void;
}>;

const formatSeenDate = (iso: string) => defaultI18n.date(iso, 'dayMonth');
function statusText(row: MobileChooserRow, formatSeen: (iso: string) => string): Readonly<{text: string; online?: boolean}> | undefined {
  if (!row.status) return undefined;
  if (row.status.kind === 'online') return {text: t('web.servers.online'), online: true};
  if (row.status.kind === 'never') return {text: t('web.chooser.neverSeen')};
  return {text: t('web.chooser.lastSeen', {date: formatSeen(row.status.at)})};
}
/** One work lock per chooser attempt. A cancelled attempt may never settle a successor,
 * and a late settle may never leave the chooser disabled after the person chose another. */
export class AttemptLock {
  private generation = 0;
  private active?: number;
  begin() { const token = ++this.generation; this.active = token; return token; }
  cancel() { ++this.generation; this.active = undefined; }
  owns(token: number) { return this.active === token; }
  settle(token: number) { if (!this.owns(token)) return false; this.active = undefined; return true; }
  get running() { return this.active !== undefined; }
}
export type WaitingStep =
  | Readonly<{kind: 'hold'}>
  | Readonly<{kind: 'tick'; seconds: number}>
  | Readonly<{kind: 'retry'}>
  | Readonly<{kind: 'rearm'}>;
/** Hidden tabs never poll or retry; becoming visible re-arms a positive countdown. */
export function waitingStep(attempt: MobileChooserAttempt | undefined, event: 'timer' | 'visibility', visible: boolean): WaitingStep {
  if (attempt?.kind !== 'waiting' || !visible) return {kind: 'hold'};
  if (event === 'visibility') return attempt.seconds > 0 ? {kind: 'rearm'} : {kind: 'retry'};
  return attempt.seconds > 0 ? {kind: 'tick', seconds: attempt.seconds - 1} : {kind: 'retry'};
}
function unreachableText(row: MobileChooserRow, formatSeen: (iso: string) => string): string {
  if (row.status?.kind === 'seen') return t('web.chooser.unreachableBody', {date: formatSeen(row.status.at)});
  if (row.status?.kind === 'never') return t('web.chooser.unreachableBodyNever');
  // The saved-session runtime has no presence clock; the honest sentence names the server.
  return t('web.signIn.error.unreachable', {server: row.label});
}
function ChooserHeader({initial}: {initial?: string}) {
  return <header className={styles.header}>
    <img src={wordmark} alt={t('accounts.brand')} decoding="async" />
    {initial && <span className={styles.avatar}><ProfileAvatarFace initial={initial} size={30} /></span>}
  </header>;
}
/** the list, opening, waiting,
 * can't-reach, loading and list-failed states. It has no browser chrome of its own. */
export function MobileServerChooser({rows, initial, attempt, busy = false, notice, formatSeen = formatSeenDate, onChoose, onRefresh, onLocal, onDifferentAccount, onAccount, accountEmpty = false, onCheckNow, onOther, onCancel}: MobileChooserProps) {
  const showPortico = accountEmpty || rows.some(row => row.signIn === 'portico');
  if (attempt) {
    const state = attempt.kind === 'loading' ? 'loading' : attempt.kind === 'loadFailed' ? 'loadFailed' : attempt.kind === 'opening' ? 'opening' : attempt.kind;
    const row = 'row' in attempt ? attempt.row : undefined;
    const title = state === 'loading' ? t('web.chooser.loading') : state === 'loadFailed' ? t('web.chooser.loadFailed')
      : state === 'opening' ? t('web.chooser.connecting', {server: row!.label})
      : state === 'waiting' ? t('web.chooser.waitingTitle', {server: row!.label})
      : state === 'refused' ? t('web.chooser.refusedTitle', {server: row!.label})
      : state === 'unconfirmed' ? t('web.chooser.unconfirmedTitle', {server: row!.label})
      : t('web.chooser.unreachableTitle', {server: row!.label});
    const body = state === 'loadFailed' ? notice : state === 'waiting' ? t('web.chooser.waitingBody')
      : state === 'refused' ? t('web.chooser.refusedBody') : state === 'unconfirmed' ? t('web.chooser.unconfirmedBody')
      : state === 'unreachable' ? unreachableText(row!, formatSeen) : undefined;
    const primaryLabel = state === 'waiting' ? t('web.chooser.checkNow') : state === 'unreachable' || state === 'unconfirmed' ? t('web.chooser.tryAgain') : state === 'loadFailed' ? t('web.chooser.tryAgain') : undefined;
    const onPrimary = state === 'loadFailed' ? onRefresh : onCheckNow;
    return <section className={styles.page} data-mweb-server-chooser data-state={state}>
      <ChooserHeader initial={initial} />
      <div className={styles.state}>
        <div className={styles.stateIcon} data-accent={state === 'opening' || state === 'loading' || undefined} data-bad={state === 'loadFailed' || state === 'refused' || undefined}>
          {state === 'opening' || state === 'loading' ? <span className={styles.spinner} aria-hidden="true" /> : <Icon name={state === 'loadFailed' ? 'i-warn' : state === 'refused' ? 'i-userx' : state === 'unconfirmed' ? 'i-question' : 'i-srvoff'} size={34} />}
        </div>
        <h2>{title}</h2>
        {body && <p>{body}</p>}
        {state === 'waiting' && <div className={styles.alive}><CountdownRing progress={attempt.kind === 'waiting' ? attempt.seconds / Math.max(1, attempt.total) : null} /><span>{t('web.chooser.checkingAgain', {seconds: attempt.kind === 'waiting' ? attempt.seconds : 0})}</span></div>}
        <div className={styles.stateActions}>
          {state === 'refused' ? <>
            <Button variant="primary" className={styles.stateButton} onClick={onOther}>{t('web.chooser.otherServer')}</Button>
            <Button variant="glass" className={styles.stateButton} onClick={onRefresh}>{t('accounts.servers.refresh')}</Button>
          </> : <>
            {primaryLabel && <Button variant="primary" className={styles.stateButton} icon={state === 'unreachable' || state === 'unconfirmed' || state === 'loadFailed' ? 'i-retry' : undefined} onClick={onPrimary}>{primaryLabel}</Button>}
            {state === 'waiting' || state === 'unreachable' || state === 'unconfirmed' ? <Button variant="glass" className={styles.stateButton} onClick={onOther}>{t('web.chooser.otherServer')}</Button>
              : state === 'opening' ? <Button variant="text" className={styles.otherLink} onClick={onOther}>{t('web.chooser.otherServer')}</Button> : null}
          </>}
        </div>
      </div>
    </section>;
  }
  const presented = notice;
  if (!rows.length && (onAccount || accountEmpty)) return <section className={styles.page} data-mweb-server-chooser data-state="start">
    <ChooserHeader initial={initial} />
    <div className={styles.content}>
      <h1>{t(accountEmpty ? 'portico.landing.pickTitle' : 'auth.welcomeHome')}</h1>
      <p className={styles.lede}>{t(accountEmpty ? 'web.chooser.noneBody' : 'auth.oneAccount')}</p>
      {presented && <p className={styles.notice} role="alert"><Icon name="i-warn" size={20} />{presented}</p>}
      <div className={styles.start}>
        {accountEmpty ? <Button variant="primary" className={styles.stateButton} disabled={busy} onClick={onDifferentAccount}>{t('accounts.move.differentAccount')}</Button>
          : <Button variant="primary" className={styles.stateButton} disabled={busy} onClick={onAccount}>{t('auth.signInWithAccount')}</Button>}
        <Button variant="glass" className={styles.stateButton} disabled={busy} onClick={onLocal}>{t('accounts.signIn.local')}</Button>
      </div>
    </div>
  </section>;
  return <section className={styles.page} data-mweb-server-chooser>
    <ChooserHeader initial={initial} />
    <div className={styles.content}>
      <h1>{t('portico.landing.pickTitle')}</h1>
      <p className={styles.lede}>{t('web.chooser.lede')}</p>
      {presented && <p className={styles.notice} role="alert"><Icon name="i-warn" size={20} />{presented}</p>}
      <div className={styles.group} aria-busy={busy || undefined}>
        {rows.map(row => {
          const status = statusText(row, formatSeen);
          // The server you're on is marked. It stays choosable: the saved choice can outlive an ended
          // sign-in, and choosing it again only reopens Who's watching.
          return <button key={row.id} type="button" className={styles.row} data-row={row.id} data-off={row.status && row.status.kind !== 'online' || undefined}
            disabled={busy} aria-current={row.selected || undefined} onClick={() => onChoose(row)}>
            <span className={styles.rowIcon} data-online={status?.online || undefined}><Icon name="i-server" size={18} /></span>
            <span className={styles.rowText}>{row.label}{row.selected ? <small>{t('web.servers.current')}</small> : status && <small data-online={status.online || undefined}>{status.text}</small>}</span>
            {row.owner ? <span className={styles.owner}>{t('web.hostedAccount.serverOwner')}</span>
              : row.administrator ? <span className={styles.owner}>{t('web.access.roleAdmin')}</span> : null}
            <Icon name="i-right" size={18} />
          </button>;
        })}
      </div>
      <Button variant="glass" icon="i-refresh" iconSize={18} className={styles.refresh} loading={busy} onClick={onRefresh} disabled={busy}>{t('accounts.servers.refresh')}</Button>
      <div className={styles.links}>
        {onAccount && <button type="button" disabled={busy} onClick={onAccount}>{t('auth.signInWithAccount')}</button>}
        {showPortico && onDifferentAccount && <button type="button" disabled={busy} onClick={onDifferentAccount}>{t('accounts.move.differentAccount')}</button>}
        <button type="button" disabled={busy} onClick={onLocal}>{t('accounts.signIn.local')}</button>
        {onCancel && <button type="button" onClick={onCancel}>{t('action.cancel')}</button>}
      </div>
    </div>
  </section>;
}

function initialOf(name: string | undefined) {
  const trimmed = name?.trim(), first = trimmed ? Array.from(trimmed)[0] : undefined;
  return first?.toLocaleUpperCase();
}
export {resumeAfterProfiles, chooserFailureState, type ChooserFailureState, type ProfileResume} from './chooser-resume';
import {resumeAfterProfiles, chooserFailureState} from './chooser-resume';
import {savedSignInUnusable} from '../../shell/connection-retry';

/** The account's servers this app holds no sign-in for, after the saved ones. */
export function listedRows(items: readonly HostedServer[], saved: readonly SavedServerChoice[]): readonly MobileChooserRow[] {
  return items.filter(item => !saved.some(choice => choice.id === item.id)).map(item => ({id: item.id, label: item.name, signIn: 'portico', selected: false,
    ...(item.ownedByMe ? {owner: true} : item.role === 'admin' ? {administrator: true} : {})}));
}

/** At web.getportico.tv the chooser is the Portico Account's own server list;
 * a server's own address keeps the chooser of sign-ins saved in this browser. */
function ServersRoute() {
  return currentWebEnvironment().hostedWeb ? <HostedServersScreen /> : <ServersScreen />;
}
function ServersScreen() {
  const [instance, setInstance] = useState<Readonly<{entry: BrowserAccountEntry; form: AccountSignInForm}>>();
  useEffect(() => {
    const entry = createBrowserAccountEntry(), form = new AccountSignInForm(entry);
    setInstance({entry, form});
    return () => {form.dispose(); entry.dispose();};
  }, []);
  return instance ? <BoundServers {...instance} /> : null;
}
function BoundServers({entry, form}: {entry: BrowserAccountEntry; form: AccountSignInForm}) {
  const state = useSyncExternalStore(entry.subscribe, entry.getSnapshot);
  const signedIn = useSyncExternalStore(porticoAccountHolder.subscribe, porticoAccountHolder.signedIn);
  const [choices, setChoices] = useState<readonly SavedServerChoice[]>([]), [busy, setBusy] = useState(false), [working, setWorking] = useState(false), [error, setError] = useState<unknown>();
  const [mode, setMode] = useState<'chooser' | 'address' | 'entry'>(() => router.state.location.search.local === true ? 'address' : 'chooser'), [origin, setOrigin] = useState<string>();
  const [attempt, setAttempt] = useState<MobileChooserAttempt>();
  const [directory, setDirectory] = useState<readonly DirectoryFacts[]>([]), [accountName, setAccountName] = useState<string>();
  const alive = useRef(true), loading = useRef<AbortController>(undefined), record = useRef<AppSessionRecord>(undefined), currentChoices = useRef(choices);
  const lockRef = useRef<AttemptLock | undefined>(undefined), attemptRef = useRef<MobileChooserAttempt | undefined>(attempt), retryDelay = useRef(20);
  // A Portico Account signed in to here by a code (the desktop app), kept for this chooser only.
  const codeSignIn = porticoCodeSignIn();
  const [account, setAccount] = useState<Readonly<{access: PorticoCodeAccess; items: readonly HostedServer[]}>>();
  const [asking, setAsking] = useState(false), [challenge, setChallenge] = useState<PorticoCodeChallenge>();
  const accountRun = useRef<AbortController>(undefined);
  lockRef.current ??= new AttemptLock();
  currentChoices.current = choices; attemptRef.current = attempt;
  useEffect(() => {
    setDirectory([]); setAccountName(undefined);
    if (!signedIn) return;
    const controller = new AbortController();
    let active = true;
    void (async () => {
      try {
        const [who, list] = await Promise.all([porticoAccountHolder.who(controller.signal), porticoAccountHolder.servers(controller.signal)]);
        if (!active || controller.signal.aborted || !porticoAccountHolder.signedIn() || list.accountId !== who.id) return;
        setAccountName(who.displayName || who.username); setDirectory(list.items);
      } catch { /* The saved chooser keeps working without the account's list. */ }
    })();
    return () => {active = false; controller.abort();};
  }, [signedIn]);
  const refresh = useCallback(async () => {
    loading.current?.abort(); const controller = loading.current = new AbortController();
    if (!alive.current) return;
    setBusy(true); setError(undefined);
    try {
      const saved = await readEntryAppSessions();
      if (!alive.current || controller.signal.aborted) return;
      const names = await browserServerDisplay().choices(saved.servers.map(({signIn, connection}) => ({signIn, pin: connection.pin, origin: connection.logicalOrigin})), controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      record.current = saved; setChoices(savedServerChoices(saved, names));
      if (!saved.servers.length && !porticoCodeSignIn()) setMode(value => value === 'chooser' ? 'address' : value);
    } catch (failure) {if (alive.current && !controller.signal.aborted) setError(failure);}
    finally {if (alive.current && !controller.signal.aborted) setBusy(false);}
  }, []);
  useEffect(() => {
    alive.current = true; void refresh();
    const off = observeBrowserSessionChanges(() => {void refresh();});
    return () => {alive.current = false; accountRun.current?.abort(); lockRef.current?.cancel(); loading.current?.abort(); record.current = undefined; off();};
  }, [refresh]);
  const other = useCallback(() => {lockRef.current?.cancel(); setWorking(false); entry.cancel(); setAttempt(undefined); setError(undefined);}, [entry]);
  const openServer = useCallback(async (row: MobileChooserRow) => {
    const lock = lockRef.current!;
    const saved = currentChoices.current.some(value => value.id === row.id) ? record.current?.servers.find(value => value.connection.pin.serverId === row.id) : undefined;
    const listed = saved ? undefined : account?.items.find(item => item.id === row.id);
    if (!alive.current || lock.running || !saved && !listed) return;
    const token = lock.begin();
    setWorking(true); setError(undefined); setAttempt({kind: 'opening', row}); form.clear();
    const fail = (failure: unknown) => {
      if (!alive.current || !lock.owns(token)) return;
      // An ended saved sign-in (its row is already gone) is not an unreachable server, and a retry of the
      // removed row could do nothing. Sign-in opens for that server's address, as it does at launch.
      if (saved && savedSignInUnusable(failure) === 'ended') {
        setAttempt(undefined); setError(undefined); setOrigin(saved.connection.logicalOrigin); setMode('entry');
        void entry.inspect(saved.connection.logicalOrigin);
        return;
      }
      setError(failure);
      const state = chooserFailureState(failure);
      if (state === 'waiting') {
        const seconds = retryDelay.current;
        setAttempt({kind: 'waiting', row, seconds, total: seconds});
        retryDelay.current = Math.min(seconds * 2, 300);
      } else if (state === 'refused') setAttempt({kind: 'refused', row});
      else setAttempt({kind: 'unreachable', row});
    };
    try {
      if (listed && account) {
        const opened = await entry.openHostedServer(listed, account.access);
        if (!alive.current || !lock.owns(token)) return;
        if (!opened) throw entry.getSnapshot().error ?? new RouteError('cancelled', 'The server opening was replaced.');
        setOrigin(listed.baseUrl); setAttempt(undefined); setMode('entry');
        return;
      }
      if (!saved) return;
      await browserAppSessionActions().switchServer(row.id, () => alive.current && lock.owns(token));
      if (!alive.current || !lock.owns(token)) return;
      // All restoration/profile/factor checks remain in the one real Entry.
      await entry.loadProfiles();
      if (!alive.current || !lock.owns(token)) return;
      setOrigin(saved.connection.logicalOrigin);
      const plan = await resumeAfterProfiles(entry, () => browserAppSessions().selected(), row.id, saved.connection.logicalOrigin,
        () => alive.current && lock.owns(token));
      if (!alive.current || !lock.owns(token)) return;
      if (plan === 'entry') {setAttempt(undefined); setMode('entry'); return;}
      if (plan === 'inspected') {
        const result = entry.getSnapshot();
        if (result.snapshot || result.server) {setAttempt(undefined); setMode('entry');} else fail(result.error);
        return;
      }
      const error = entry.getSnapshot().error;
      if (error) fail(error); else other();
    } catch (failure) {fail(failure);}
    finally {if (lock.settle(token) && alive.current) setWorking(false);}
  }, [entry, form, other, account]);
  useEffect(() => {
    if (attempt?.kind !== 'waiting') return;
    const step = waitingStep(attempt, 'timer', document.visibilityState === 'visible');
    if (step.kind === 'retry') {void openServer(attempt.row); return;}
    if (step.kind !== 'tick') return;
    const timer = setTimeout(() => {
      const current = attemptRef.current;
      const next = waitingStep(current, 'timer', document.visibilityState === 'visible');
      if (next.kind === 'tick') setAttempt(value => value?.kind === 'waiting' ? {...value, seconds: next.seconds} : value);
      else if (next.kind === 'retry' && current?.kind === 'waiting') void openServer(current.row);
    }, 1000);
    return () => clearTimeout(timer);
  }, [attempt, openServer]);
  useEffect(() => {
    const wake = () => {
      const current = attemptRef.current;
      const step = waitingStep(current, 'visibility', document.visibilityState === 'visible');
      if (step.kind === 'rearm') setAttempt(value => value?.kind === 'waiting' ? {...value} : value);
      else if (step.kind === 'retry' && current?.kind === 'waiting') void openServer(current.row);
    };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, [openServer]);
  const close = () => {form.clear(); entry.cancel(); void router.navigate({to: '/'});};
  const checkNow = () => {
    if (attempt?.kind === 'waiting' || attempt?.kind === 'unreachable') {retryDelay.current = 20; void openServer(attempt.row);}
  };
  /** Ends the account sign-in this chooser holds or is waiting for. */
  const leaveAccount = () => {
    accountRun.current?.abort(); accountRun.current = undefined;
    setAccount(undefined); setAsking(false); setChallenge(undefined);
  };
  const signInAccount = () => {
    if (!codeSignIn || lockRef.current?.running || !alive.current) return;
    leaveAccount(); form.clear(); entry.cancel(); setAttempt(undefined); setError(undefined); setAsking(true);
    // Aborting ends the account's session too, whether it is still being waited for or already held.
    const life = accountRun.current = new AbortController(), current = () => alive.current && accountRun.current === life;
    void codeSignIn(life.signal, value => {if (current()) setChallenge(value);}).then(async access => {
      const items = await access.servers(life.signal).catch(async failure => {await Promise.resolve(access.dispose?.()).catch(() => {}); throw failure;});
      if (current()) setAccount({access, items});
    }).catch(failure => {if (current()) setError(failure);}).finally(() => {if (current()) {setAsking(false); setChallenge(undefined);}});
  };
  const differentAccount = () => {
    if (busy || lockRef.current?.running || !alive.current) return;
    if (codeSignIn) {
      leaveAccount(); setAttempt(undefined); form.clear(); entry.cancel(); setWorking(true); setError(undefined);
      // The next account signs in right here: this window has no page of web.getportico.tv to go to.
      void signOutBrowserPorticoAccount().then(refresh).then(signInAccount, failure => {if (alive.current) setError(failure);})
        .finally(() => {if (alive.current) setWorking(false);});
      return;
    }
    lockRef.current?.cancel(); setAttempt(undefined); form.clear(); entry.cancel(); setWorking(true); setError(undefined);
    void signOutBrowserPorticoAccount().then(() => {
      if (!alive.current) return;
      location.assign(new URL('/', browserAccountOrigin(import.meta.env, location)).href);
    }).catch(failure => {if (alive.current) setError(failure);}).finally(() => {if (alive.current) setWorking(false);});
  };
  if (asking) return <PorticoCodeStage challenge={challenge} onCancel={leaveAccount}><h1>{t('auth.signInWithAccount')}</h1></PorticoCodeStage>;
  if (mode === 'entry') return <AccountSignInView entry={entry} form={form} initialize={false} initialOrigin={origin}
    onCancel={() => {setMode('chooser'); void refresh();}} />;
  if (mode === 'address') return <LocalServerAddress initialAddress={currentServedServerOrigin()} busy={state.phase === 'checking'} error={state.error ?? error} onBack={() => {if (choices.length || codeSignIn) {setError(undefined); entry.cancel(); setMode('chooser');} else close();}}
    onContinue={address => {if (state.phase === 'checking') return; form.clear(); setError(undefined); void entry.inspect(address).then(() => {
      if (!alive.current) return;
      const result = entry.getSnapshot();
      if (result.server && (result.phase === 'password' || result.phase === 'portico')) {setOrigin(result.origin); setMode('entry');}
    });}} />;
  // the chooser is a page at every width (desktop draws the list on the page, never a
  // dialog over an empty one).
  const rows = [...mobileChooserRows(choices, directory), ...listedRows(account?.items ?? [], choices)];
  const presented = error ? presentError(error, 'sign-in', {operation: 'load'}) : undefined;
  const notice = presented && !presented.silent ? presented.body : undefined;
  const mobileAttempt = attempt ?? (busy && !rows.length ? {kind: 'loading'} as const : error && !rows.length && !codeSignIn ? {kind: 'loadFailed'} as const : undefined);
  return <MobileServerChooser rows={rows} initial={initialOf(accountName)}
    attempt={mobileAttempt} busy={busy || working} notice={notice}
    onChoose={row => {retryDelay.current = 20; void openServer(row);}} onRefresh={() => {setAttempt(undefined); setError(undefined); void refresh();}}
    onLocal={() => {form.clear(); entry.cancel(); setError(undefined); setMode('address');}} onDifferentAccount={account || rows.some(row => row.signIn === 'portico') ? differentAccount : undefined}
    onAccount={codeSignIn && !account ? signInAccount : undefined} accountEmpty={!!account && !rows.length}
    onCheckNow={checkNow} onOther={other} onCancel={choices.some(choice => choice.selected) ? close : undefined} />;
}
export default defineWebScreen({id: 'servers', component: ServersRoute, chrome: 'standalone', validateSearch: raw => ({...(raw.local === true || raw.local === 'true' ? {local: true} : {}),
  // The server a shared link names; the Hosted chooser opens it when this account can.
  ...(typeof raw.link === 'string' && /^[A-Za-z0-9._~-]{1,128}$/.test(raw.link) ? {link: raw.link} : {})})});
