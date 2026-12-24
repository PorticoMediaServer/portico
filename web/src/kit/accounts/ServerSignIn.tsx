import {useEffect, useState} from 'react';
import {defaultI18n} from '@i18n';
import {Button} from '../controls/Button';
import {TextField} from '../controls/Fields';
import {AuthActions, AuthError, AuthLinks, AuthPasswordField, AuthStage} from './AuthStage';
import {Icon} from '../Icon';
import {signInRetryClock, signInRetrySeconds} from './sign-in-retry';
import styles from './accounts.module.css';

const t = defaultI18n.t;
export type LocalServerSignInProps = Readonly<{
  serverName: string; initialUsername?: string; remembered?: readonly Readonly<{accountId: string; username: string; displayName?: string}>[]; busy?: boolean; error?: unknown; retryAt?: number;
  onSignIn: (username: string, password: string) => void; onForgotPassword?: () => void; onJoin?: () => void; onMoveCode?: () => void;
}>;
export function LocalServerSignIn({serverName, initialUsername = '', remembered = [], busy, error, retryAt, onSignIn, onForgotPassword, onJoin, onMoveCode}: LocalServerSignInProps) {
  const [username, setUsername] = useState(initialUsername), [password, setPassword] = useState('');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (retryAt === undefined) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(() => {tick(); if (signInRetrySeconds(retryAt) === 0) clearInterval(timer);}, 1000);
    window.addEventListener('focus', tick); document.addEventListener('visibilitychange', tick);
    return () => {clearInterval(timer); window.removeEventListener('focus', tick); document.removeEventListener('visibilitychange', tick);};
  }, [retryAt]);
  const seconds = signInRetrySeconds(retryAt, now), waiting = seconds > 0;
  const credentialMessage = (error as {code?: string} | undefined)?.code === 'local_credentials_invalid'
    ? t('web.signIn.error.credentials', {server: serverName}) : undefined;
  return <AuthStage phoneShape="top">
    <p className={styles.eyebrow}>{t('accounts.signIn.to')}</p><h1>{serverName}</h1><p className={styles.lede}>{t('accounts.signIn.localBody')}</p>
    {remembered.length > 1 && <div className={styles.remembered}>{remembered.map(account => <button key={account.accountId} type="button" className={styles.accountChip}
      data-selected={username === account.username || undefined} disabled={busy} onClick={() => {setUsername(account.username); setPassword('');}}>
      <span>{Array.from(account.displayName || account.username)[0]}</span>{account.displayName || account.username}
    </button>)}</div>}
    {retryAt === undefined ? <AuthError error={error} message={credentialMessage} /> : waiting && <p className={`${styles.error} ${styles.wait}`} role="alert"><Icon name="i-clock" size={20} /><span><b>{t('accounts.signIn.rateLimitedTitle')}</b> {t('accounts.signIn.rateLimitedBody')}</span></p>}
    <form className={styles.form} onSubmit={event => {event.preventDefault(); if (username && password && !busy && signInRetrySeconds(retryAt) === 0) onSignIn(username, password);}}>
      <TextField variant="auth" label={t('accounts.signIn.username')} name="username" autoComplete="username" data-filled={remembered.some(account => account.username === username) || undefined} value={username} onChange={event => setUsername(event.currentTarget.value)} disabled={busy} required />
      <AuthPasswordField label={t('accounts.signIn.password')} name="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.currentTarget.value)} disabled={busy} aria-invalid={waiting || undefined} required />
      <Button className={styles.submit} variant="primary" type="submit" loading={busy} disabled={!username || !password || waiting} data-retry-waiting={waiting || undefined}>
        <span className={styles.signInLabel} data-waiting={waiting || undefined}><span aria-hidden={!waiting}>{waiting ? t('services.signin.tryIn', {time: signInRetryClock(seconds, defaultI18n.locale)}) : null}</span><span aria-hidden={waiting}>{t('accounts.signIn.submit')}</span></span>
      </Button>
    </form>
    <AuthLinks><button type="button" disabled={!onForgotPassword || busy} onClick={onForgotPassword}>{t('auth.forgotPassword')}</button><button type="button" data-quiet disabled={!onJoin || busy} onClick={onJoin}>{t('web.directJoin.have')}</button>
      {onMoveCode && <button type="button" data-quiet disabled={busy} onClick={onMoveCode}>{t('accounts.move.haveCode')}</button>}
    </AuthLinks>
  </AuthStage>;
}
/** `moving`: a move to Portico Accounts is on and this browser hasn't moved yet. The page says so once, over the button.
 * People who signed in here before then find their old sign-in (with `moveDays`, the server's own remaining days; not
 * offered when the server gives no end) and the owner's move code together, apart from recovery at the bottom. */
export function PorticoServerSignIn({serverName, busy, error, moving = false, moveDays, plainHttp = false, onSecure, onContinue, onRecovery, onOldPassword, onMoveCode}: {
  serverName: string; busy?: boolean; error?: unknown; moving?: boolean; moveDays?: number; plainHttp?: boolean;
  /** At plain HTTP, opens the server's own secure address, when the server names one (remote access on). */
  onSecure?: () => void; onContinue: () => void; onRecovery?: () => void; onOldPassword?: () => void; onMoveCode?: () => void;
}) {
  const moveHeading = 'portico-signed-in-before', oldPassword = moving && moveDays !== undefined ? onOldPassword : undefined, moveCode = moving ? onMoveCode : undefined;
  return <AuthStage phoneShape="top"><p className={styles.eyebrow}>{t('accounts.signIn.to')}</p><h1>{serverName}</h1>
    {/* HTTPS comes straight back here (option 2); plain HTTP can't be sent a note, so it says where that works. */}
    <p className={styles.lede}>{t(moving ? 'accounts.signIn.handoffMoving' : plainHttp ? 'accounts.signIn.handoffBody' : 'accounts.signIn.handoffReturnBody', {server: serverName})}</p>{plainHttp && <p className={styles.lede}>{t('accounts.signIn.handoffPlainHttp', {server: serverName})}</p>}<AuthError error={error} />
    <AuthActions>{plainHttp && onSecure && <Button variant="primary" disabled={busy} onClick={onSecure}>{t('accounts.signIn.openSecure', {server: serverName})}</Button>}
    <Button variant={plainHttp && onSecure ? undefined : 'primary'} loading={busy} onClick={onContinue}>{t(plainHttp ? 'accounts.signIn.handoffHosted' : 'accounts.signIn.handoff')}</Button></AuthActions>
    {(oldPassword || moveCode) && <section className={styles.moveGroup} aria-labelledby={moveHeading}><h2 id={moveHeading}>{t('accounts.move.signedInBefore')}</h2>
      <AuthLinks>{oldPassword && <button type="button" data-quiet disabled={busy} onClick={oldPassword}>{t('accounts.move.oldPasswordAction', {days: moveDays!})}</button>}
        {moveCode && <button type="button" data-quiet disabled={busy} onClick={moveCode}>{t('accounts.move.haveCode')}</button>}</AuthLinks></section>}
    {onRecovery && <AuthLinks><button type="button" data-quiet disabled={busy} onClick={onRecovery}>{t('accounts.signIn.cannotUsePortico')}</button></AuthLinks>}
  </AuthStage>;
}
