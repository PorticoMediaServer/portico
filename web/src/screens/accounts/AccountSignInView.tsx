import {porticoCodeSignIn, type PorticoCodeChallenge} from '../../platform/portico-code-sign-in';
import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {defaultI18n} from '@i18n';
import {ApiError} from '@core/index.ts';
import {moveOfferDays} from '@core/sign-in.ts';
import type {TakeAccountMove} from '../../route-registry-arrival';
import type {TakeAccountReturn} from '../../route-registry-return';
import {router} from '../../router';
import {hasTwoStepSetup} from '../../platform/two-step-continuation';
import type {BrowserAccountEntry} from '../../platform/account-entry';
import {readEntryAppSessions} from '../../platform/server-connections';
import {browserAccountOrigin} from '../../platform/account-origin';
import {moveReconnected, rememberMoveReconnected} from '../../platform/move-reconnected';
import {AuthActions, AuthError, AuthStage, LocalServerSignIn, PorticoServerSignIn} from '../../kit/accounts';
import {RequiredPasswordDialog} from '../../kit/accounts/RequiredSetup';
import {ServerChallenge} from '../../kit/accounts/ServerChallenge';
import {Button} from '../../kit/controls';
import {AccountSignInForm} from './sign-in-form';
import {ShortInvitationEntry} from './ShortInvitationEntry';
import {canOpenShortInvitation} from './short-invitation-join';
import {initializeAccountSignIn} from './sign-in-start';
import {RequiredFactorDialogs} from './RequiredSetup';
import {LocalPasswordRecoveryFlow} from './LocalPasswordRecoveryFlow';
import {PorticoOwnerRecoveryFlow} from './PorticoOwnerRecoveryFlow';
import {AccountIdentityFailure} from './AccountIdentityFailure';
import {currentServedServerOrigin, forgetDestination} from '../../platform/served-origin';
import {MemberMoveForm} from './MemberMoveForm';
import {openAfterProfile} from './open-after-profile';
import {localAccountStorage, readRememberedLocalAccounts, rememberLocalAccount, rememberedLocalKey, type RememberedLocalAccount} from './remembered-local-accounts';

type RecoveryTarget = Readonly<{entry: BrowserAccountEntry; origin: string; serverId: string; pin: NonNullable<ReturnType<BrowserAccountEntry['getSnapshot']>['pin']>}>;

export function AccountSignInView({entry, form, takeReturn, takeMove, initialize = true, initialOrigin, onCancel}: {entry: BrowserAccountEntry; form: AccountSignInForm; takeReturn?: TakeAccountReturn; takeMove?: TakeAccountMove; initialize?: boolean; initialOrigin?: string; onCancel?: () => void}) {
  const state = useSyncExternalStore(entry.subscribe, entry.getSnapshot), input = useSyncExternalStore(form.subscribe, form.getSnapshot);
  const [error, setError] = useState<unknown>(), [initializing, setInitializing] = useState(initialize), [joining, setJoining] = useState(false), started = useRef(false), alive = useRef(true), joinOrigin = useRef<string | undefined>(undefined);
  const rememberedKey = state.server?.signIn === 'local' && state.pin?.serverId === state.server.id ? rememberedLocalKey(state.pin) : undefined;
  const [remembered, setRemembered] = useState<Readonly<{key: string; accounts: readonly RememberedLocalAccount[]}>>();
  useEffect(() => {
    if (!rememberedKey) {setRemembered(undefined);return;}
    const read = () => setRemembered({key: rememberedKey, accounts: readRememberedLocalAccounts(localAccountStorage(), rememberedKey)});
    const changed = (event: StorageEvent) => {if (event.key === rememberedKey || event.key === null) read();};
    read();window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [rememberedKey]);
  useEffect(() => {
    if (!rememberedKey || entry.getSnapshot() !== state || state.busy || state.ownerResetSessionReady || input.factor || input.busy
      || state.phase !== 'profiles' && state.phase !== 'ready' || !state.snapshot || state.snapshot.twoStepSetupRequired
      || state.snapshot.serverId !== state.server?.id || state.snapshot.account.disabled) return;
    const {id: accountId, username} = state.snapshot.account;
    rememberLocalAccount(localAccountStorage(), rememberedKey, {accountId, username});
  }, [entry, state, input, rememberedKey]);
  // A browser that has reconnected to this server after its move never offers the old sign-in there again.
  const reconnectedServer = state.memberMoveCompleted ? state.server?.id : undefined;
  useEffect(() => {if (reconnectedServer) rememberMoveReconnected(reconnectedServer);}, [reconnectedServer]);
  const [recoveryChoice, setRecoveryChoice] = useState(false);
  // Asking the server for its challenge before leaving for web.getportico.tv (option 2).
  const [leaving, setLeaving] = useState(false);
  const [codeChallenge, setCodeChallenge] = useState<PorticoCodeChallenge>();
  const codeRun = useRef<AbortController>(undefined);
  const [recovery, setRecovery] = useState<RecoveryTarget>();
  const [porticoRecovery, setPorticoRecovery] = useState<RecoveryTarget>();
  const [acknowledgedMove, setAcknowledgedMove] = useState<ReturnType<BrowserAccountEntry['getSnapshot']>>();
  const [memberView, setMemberView] = useState<Readonly<{mode: 'old-password' | 'code'; target: RecoveryTarget}>>();
  const pageOrigin = initialOrigin ?? import.meta.env.VITE_SERVER_URL ?? location.origin;
  // The host's Cancel, read when an ended sign-in sends the person back (AU-5); a new arrow each render isn't a new state.
  const cancelled = useRef(onCancel); cancelled.current = onCancel;
  useEffect(() => {
    alive.current = true;
    if (initialize && !started.current) {
      started.current = true;
      void initializeAccountSignIn(entry, {takeReturn, takeMove, pageOrigin, isCurrent: () => alive.current,
        selectedOrigin: async () => {const saved = await readEntryAppSessions(); return saved.servers.find(v => v.connection.pin.serverId === saved.selectedServerId)?.connection.logicalOrigin;}, username: value => form.setUsername(value),
      }).catch(failure => {if (alive.current) setError(failure);}).finally(() => {if (alive.current) setInitializing(false);});
    }
    return () => {alive.current = false; codeRun.current?.abort();};
  }, [entry, form, takeReturn, takeMove, pageOrigin, initialize]);
  useEffect(() => {
    if (joining || initializing || entry.getSnapshot() !== state || input.factor || input.busy || state.memberMoveCompleted && !state.snapshot?.twoStepSetupRequired && (state.phase === 'profiles' || state.phase === 'ready') && acknowledgedMove !== state) return;
    if (state.phase === 'ready' && !state.ownerResetSessionReady) void (state.setupCompleted ? router.navigate({to: '/setup', replace: true})
      : openAfterProfile(!!(state.server && state.snapshot && hasTwoStepSetup(state.server.id, state.snapshot.account.id))));
    // A setup Return decides first whether its owner opens straight into setup; only then is it a profile choice.
    else if (state.phase === 'profiles' && !state.setupPending && state.snapshot && !state.snapshot.twoStepSetupRequired) void router.navigate({to: '/profiles', replace: true});
    // AU-5: the saved sign-in this view held ended. On a server's own page, sign-in opens for the server at this
    // address; elsewhere the person goes back to choosing a server. Never a blank page.
    else if (state.phase === 'welcome' && state.ended) {
      const destination = forgetDestination(currentServedServerOrigin());
      if (destination.to === 'sign-in') void entry.inspect(destination.origin);
      else if (cancelled.current) cancelled.current(); else void router.navigate({to: '/servers', replace: true});
    }
    else if (state.phase === 'two-step-setup' && state.origin) {
      form.setUsername(state.snapshot?.account.username ?? input.username);
      void entry.inspect(state.origin);
    }
  }, [entry, form, state, input, initializing, joining, acknowledgedMove]);
  const join = () => {
    const current = entry.getSnapshot(), currentForm = form.getSnapshot();
    if (!canOpenShortInvitation(current, state, currentForm, alive.current, joining, initializing)) return;
    joinOrigin.current = current.origin ?? pageOrigin;
    form.clear();
    entry.cancel();
    setJoining(true);
  };
  const leaveJoin = () => {
    setJoining(false);
    const origin = joinOrigin.current ?? pageOrigin;
    joinOrigin.current = undefined;
    void entry.inspect(origin);
  };
  const reauthenticate = () => {
    if (!alive.current || entry.getSnapshot() !== state || form.getSnapshot() !== input) return;
    setRecovery(undefined); setPorticoRecovery(undefined);
    setMemberView(undefined);
    const origin = entry.getSnapshot().origin ?? pageOrigin;
    form.clear(); setError(undefined); void entry.inspect(origin);
  };
  const cancel = () => {if (!alive.current || entry.getSnapshot() !== state || form.getSnapshot() !== input) return;form.clear(); entry.cancel(); if (onCancel) onCancel(); else void router.navigate({to: '/servers'});};
  const busy = state.busy || input.busy || leaving, failure = state.error ?? error;
  const openRecovery = () => {
    if (!alive.current || busy || joining || initializing || entry.getSnapshot() !== state || form.getSnapshot() !== input
      || state.phase !== 'password' || state.server?.signIn !== 'local' || state.invitation || !state.origin || !state.pin) return;
    setError(undefined);
    setRecoveryChoice(true);
  };
  const openRecoveryFromFile = () => {
    if (!alive.current || busy || entry.getSnapshot() !== state || form.getSnapshot() !== input || state.phase !== 'password' || !state.origin || !state.pin || !state.server) return;
    form.clear(); setError(undefined); setRecoveryChoice(false);
    setRecovery({entry, origin: state.origin, serverId: state.server.id, pin: state.pin});
  };
  const recoveryCurrent = recovery?.entry === entry && recovery.origin === state.origin && recovery.serverId === state.server?.id
    && recovery.pin === state.pin && state.server?.signIn === 'local' && !state.invitation;
  const porticoRecoveryCurrent = porticoRecovery?.entry === entry && porticoRecovery.origin === state.origin && porticoRecovery.serverId === state.server?.id
    && porticoRecovery.pin === state.pin && state.server?.signIn === 'portico' && !state.invitation;
  const openPorticoRecovery = () => {
    if (!alive.current || busy || joining || initializing || entry.getSnapshot() !== state || form.getSnapshot() !== input
      || state.phase !== 'portico' || state.server?.signIn !== 'portico' || state.invitation || !state.origin || !state.pin) return;
    form.clear(); setError(undefined);
    setPorticoRecovery({entry, origin: state.origin, serverId: state.server.id, pin: state.pin});
  };
  const currentMember = memberView?.target.entry === entry && memberView.target.origin === state.origin && memberView.target.serverId === state.server?.id
    && memberView.target.pin === state.pin && !state.invitation;
  const openMember = (mode: 'old-password' | 'code') => {
    if (!alive.current || busy || initializing || joining || entry.getSnapshot() !== state || form.getSnapshot() !== input || !state.origin || !state.pin || !state.server || state.invitation) return;
    if (mode === 'old-password' ? state.phase !== 'portico' || state.server.move !== 'to_portico'
      : !(state.phase === 'password' && state.server.move === 'to_local' || state.phase === 'portico' && state.server.move === 'to_portico')) return;
    form.clear(); setRecovery(undefined); setError(undefined);
    setMemberView({mode, target: {entry, origin: state.origin, serverId: state.server.id, pin: state.pin}});
  };
  const runMove = (command: () => Promise<unknown>) => {
    if (!alive.current || busy || entry.getSnapshot() !== state || form.getSnapshot() !== input || state.invitation) return;
    void command().catch(failure => {if (alive.current && entry.getSnapshot().origin === state.origin && entry.getSnapshot().pin === state.pin) setError(failure);});
  };
  const continuePortico = () => {
    const epoch = input.inputEpoch, serverId = state.server?.id, origin = state.origin, pin = state.pin, phase = state.phase;
    if (!serverId || busy || !alive.current || entry.getSnapshot() !== state || form.getSnapshot() !== input || phase !== 'portico' && phase !== 'move-portico') return;
    // The desktop app signs in with a code approved in the browser and stays where it is.
    const codeSignIn = porticoCodeSignIn();
    if (codeSignIn && phase === 'portico' && state.server && pin) {
      const server = {id: serverId, name: state.server.name, publicKey: pin.publicKey, baseUrl: origin!};
      codeRun.current?.abort();
      const life = codeRun.current = new AbortController();
      setLeaving(true); setError(undefined); setCodeChallenge(undefined);
      void codeSignIn(life.signal, challenge => {
        if (alive.current && !life.signal.aborted) setCodeChallenge(challenge);
      }).then(async access => {
        try { await entry.openHostedServer(server, access); }
        finally { await Promise.resolve(access.dispose?.()).catch(() => {}); }
      })
        .catch(failure => {if (alive.current && !life.signal.aborted && entry.getSnapshot().pin === pin) setError(failure);})
        .finally(() => {if (alive.current && codeRun.current === life) {setLeaving(false); setCodeChallenge(undefined);}});
      return;
    }
    // Signing in, and a move with the owner's code, go on at web.getportico.tv, which holds the Portico Account.
    const hostedOrigin = browserAccountOrigin(import.meta.env, location);
    const unchanged = () => alive.current && entry.getSnapshot().origin === origin && entry.getSnapshot().pin === pin && form.getSnapshot().inputEpoch === epoch;
    if (phase === 'portico' && location.protocol === 'https:') {
      // At this server's own HTTPS address the sign-in comes straight back here (option 2).
      setLeaving(true); setError(undefined);
      void entry.startPorticoReturn(hostedOrigin).then(url => {
        const next = url ?? entry.porticoHandoff(hostedOrigin)?.url;
        if (next && unchanged()) location.assign(next);
        if (alive.current) setLeaving(false);
      }, failure => {if (alive.current) {setLeaving(false); if (unchanged()) setError(failure);}});
      return;
    }
    const handoff = entry.porticoHandoff(hostedOrigin);
    if (handoff && entry.getSnapshot() === state && form.getSnapshot().inputEpoch === epoch && state.origin === origin && state.pin === pin) location.assign(handoff.url);
  };
  const chooseServer = () => {void router.navigate({to: '/servers'});};
  const identityFailure = entry.serverIdentityFailure(chooseServer, () => {
    // A page this server served signs in to the server now at its address, with no detour.
    const next = forgetDestination(currentServedServerOrigin());
    if (next.to === 'servers' || !alive.current) {chooseServer(); return;}
    form.clear(); setError(undefined); void entry.inspect(next.origin);
  });
  if (identityFailure) return <AccountIdentityFailure binding={identityFailure}/>;
  if (joining) return <ShortInvitationEntry onBack={leaveJoin} onJoined={destination => location.assign(destination.origin)} />;
  if (!input.factor && state.memberMoveCompleted && !state.busy && !state.error && state.snapshot && !state.snapshot.twoStepSetupRequired && (state.phase === 'profiles' || state.phase === 'ready') && acknowledgedMove !== state) return <AuthStage>
    <h1>{defaultI18n.t('accounts.move.linked')}</h1>
    <p>{defaultI18n.t('accounts.move.linkedBody')}</p>
    <Button variant="primary" disabled={busy} onClick={() => {
      if (alive.current && !busy && entry.getSnapshot() === state && form.getSnapshot() === input) setAcknowledgedMove(state);
    }}>{defaultI18n.t(state.phase === 'profiles' ? 'accounts.move.chooseProfile' : 'action.continue')}</Button>
  </AuthStage>;
  if (input.factor) return <RequiredFactorDialogs form={input.factor} error={failure} onCancel={cancel} onDone={() => {form.clear(); void router.navigate({to: '/profiles', replace: true});}} />;
  if (state.phase === 'password-change') return <RequiredPasswordDialog key={input.inputEpoch} busy={busy} error={failure}
    onChange={(current, next) => {form.clear(); void entry.changePassword(current, next);}} onCancel={cancel} />;
  if (state.phase === 'challenge') return <ServerChallenge key={input.inputEpoch} busy={busy} error={failure} onCode={code => void form.completeChallenge(code)} onBack={reauthenticate} />;
  if (failure instanceof ApiError && failure.code === 'move_collision' && failure.current) return <AuthStage>
    <h1>{defaultI18n.t('accounts.move.collision')}</h1>
    <p>{defaultI18n.t('accounts.move.collisionBody', {server: failure.current.serverName, username: failure.current.existingUsername})}</p>
    <AuthActions><Button variant="primary" disabled={busy} onClick={reauthenticate}>{defaultI18n.t('accounts.move.differentAccount')}</Button>
    <Button variant="ghost" disabled={busy} onClick={cancel}>{defaultI18n.t('action.back')}</Button></AuthActions>
  </AuthStage>;
  const moveMode = state.phase === 'move-local' ? 'local' : state.phase === 'move-portico' ? 'portico' : state.phase === 'move-code' ? 'code'
    : memberView && currentMember && (memberView.mode === 'old-password' ? state.phase === 'portico' : state.phase === 'password' || state.phase === 'portico') ? memberView.mode : undefined;
  if (moveMode && state.server && !state.invitation) return <MemberMoveForm key={`${moveMode}:${input.inputEpoch}`} mode={moveMode} serverName={state.server.name}
    initialUsername={state.movePreview?.username ?? input.username} busy={busy} error={failure} onBack={reauthenticate}
    onCode={code => runMove(() => entry.previewMoveCode(code))} onOldPassword={(username, password) => runMove(() => entry.proveLocalMovePassword(username, password))}
    onLocal={(username, password) => runMove(() => form.redeemLocalMove(username, password))} onPortico={continuePortico}/>;
  if (porticoRecoveryCurrent && (state.phase === 'portico' || state.phase === 'ready' && state.ownerResetSessionReady)) return <PorticoOwnerRecoveryFlow entry={entry}
    onBack={() => {setPorticoRecovery(undefined); setError(undefined); form.clear();}}/>;
  if (recoveryCurrent && (state.phase === 'password' || state.phase === 'owner-reset-password')) return <LocalPasswordRecoveryFlow entry={entry} form={form}
    onBack={() => {setRecovery(undefined); setError(undefined); form.clear();}} />;
  if (recoveryChoice && !state.invitation && state.server?.signIn === 'local' && (state.phase === 'password' || state.phase === 'owner-reset-password')) return <AuthStage legal={false}>
    <h1>{defaultI18n.t('accounts.recovery.choiceTitle')}</h1>
    <p>{defaultI18n.t('accounts.recovery.choiceBody')}</p>
    <Button variant="primary" disabled={busy} onClick={openRecoveryFromFile}>{defaultI18n.t('accounts.recovery.choiceFile')}</Button>
    <p>{defaultI18n.t('accounts.recovery.choicePorticoHint')}</p>
    <Button variant="ghost" disabled={busy} onClick={() => setRecoveryChoice(false)}>{defaultI18n.t('action.cancel')}</Button>
  </AuthStage>;
  if (state.phase === 'password' && state.server?.signIn === 'local') return <LocalServerSignIn key={input.inputEpoch} serverName={state.server.name} initialUsername={input.username}
    remembered={!state.invitation && remembered?.key === rememberedKey ? remembered?.accounts : undefined}
    busy={busy} error={failure} retryAt={input.retryAt} onSignIn={(username, password) => {setError(undefined); void form.signIn(username, password);}} onJoin={join}
    onForgotPassword={state.invitation ? undefined : openRecovery}
    onMoveCode={state.server.move === 'to_local' && !state.invitation ? () => openMember('code') : undefined} />;
  if (state.phase === 'portico' && state.server?.signIn === 'portico' && codeChallenge) return <AuthStage phoneShape="top">
    <p>{defaultI18n.t('accounts.signIn.to')}</p>
    <h1>{state.server.name}</h1>
    <p>{defaultI18n.t('auth.verificationCode')}</p>
    <h2 role="status" data-portico-code>{codeChallenge.code}</h2>
    <p>{codeChallenge.verifyUrl}</p>
    <AuthActions><Button variant="ghost" onClick={() => {codeRun.current?.abort(); setCodeChallenge(undefined); setLeaving(false);}}>{defaultI18n.t('action.cancel')}</Button></AuthActions>
  </AuthStage>;
  if (state.phase === 'portico' && state.server?.signIn === 'portico') return <PorticoServerSignIn serverName={state.server.name} busy={busy} error={failure} onContinue={continuePortico}
    plainHttp={location.protocol === 'http:'}
    onSecure={location.protocol === 'http:' && state.server.secureAddress ? () => location.assign(state.server!.secureAddress!) : undefined}
    moving={state.server.move === 'to_portico' && !state.invitation && !moveReconnected(state.server.id)} moveDays={moveOfferDays(state.server.moveEndsAt)}
    onOldPassword={() => openMember('old-password')} onMoveCode={() => openMember('code')} onRecovery={state.invitation ? undefined : openPorticoRecovery}/>;
  if (!failure && (initializing || busy || state.phase === 'checking' || state.phase === 'profiles' || state.phase === 'ready')) return <AuthStage legal={false}>
    <p role="status">{defaultI18n.t(state.phase === 'profiles' || state.phase === 'ready' ? 'auth.loadingProfiles' : 'status.loading')}</p>
  </AuthStage>;
  // Never an empty page: with nothing to say, Switch server is still offered.
  return <AuthStage legal={false}><AuthError error={failure} /><AuthActions>{Boolean(failure) && <Button onClick={reauthenticate}>{defaultI18n.t('action.tryAgain')}</Button>}
    <Button onClick={cancel}>{defaultI18n.t('settings.switchServer')}</Button></AuthActions>
  </AuthStage>;
}
