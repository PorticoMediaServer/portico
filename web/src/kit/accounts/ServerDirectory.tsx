import {useRef, useState, type ReactNode} from 'react';
import {createI18n, deviceRegion, resolveRegion} from '@i18n';
import {Icon} from '../Icon';
import {Button} from '../controls';
import {Menu} from '../overlays/Popover';
import styles from './server-directory-page.module.css';

const t = createI18n(resolveRegion(undefined, deviceRegion())).t;

/** One row of the account's own server list, as the caller already knows it.
 * Presence text arrives formatted by its owner; nothing here reads or guesses it. */
export type DirectoryServer = Readonly<{id: string; name: string; /** Absent when nothing says whether the server is up (a Portico Account's signed list). */
  online?: boolean; presence?: string; ownedByMe: boolean}>;

/** The root server directory. Presentation only: the caller owns ordering, opening and every guard.
 * An account's signed list never says whether a server is up, so the page has no "all offline" form. */
export function ServicesServerDirectory({header, servers, pendingId, error, signedInAs, checked, busy = false, onOpen, onRefresh, onDifferentAccount, onLocal, onRemove}: {
  header: ReactNode;
  servers: readonly DirectoryServer[];
  pendingId?: string;
  error?: ReactNode;
  /** The signed-in account's own display name or username, from the caller. */
  signedInAs: string;
  /** When the directory was last read, already worded by the caller. */
  checked: string;
  /** A directory refresh is in flight somewhere other than a row. */
  busy?: boolean;
  onOpen: (id: string) => void;
  onRefresh: () => void;
  onDifferentAccount: () => void;
  onLocal: () => void;
  /** The row's ⋯ menu: Remove for its owner, Leave for anyone else. */
  onRemove?: (id: string) => void;
}) {
  const open = (server: DirectoryServer) => <button key={server.id} type="button" className={styles.sr}
    data-offline={server.online === false || undefined} disabled={busy || pendingId !== undefined} aria-busy={pendingId === server.id || undefined}
    onClick={() => onOpen(server.id)}>
    <span className={styles.tile}><Icon name="i-server" size={22} /></span>
    <span className={styles.text}><b>{server.name}</b>
      {server.online ? <small className={styles.online}>{t('web.hostedAccount.serverOnline')}</small> : server.presence ? <small>{server.presence}</small> : null}</span>
    {server.ownedByMe && <span className={styles.owner}>{t('web.hostedAccount.serverOwner')}</span>}
    <Icon name="i-right" size={20} />
  </button>;
  const row = (server: DirectoryServer) => onRemove ? <div key={server.id} className={styles.rowWithMenu}>{open(server)}
    <RowMenu server={server} disabled={busy || pendingId !== undefined} onRemove={() => onRemove(server.id)} /></div> : open(server);

  return <div className={styles.page}>
    {header}
    <main className={styles.main}>
      <header className={styles.head}>
        <p className={styles.why}>{t('web.chooser.signedInAs', {name: signedInAs})}</p>
        <h1>{t('web.chooser.title')}</h1>
        <p className={styles.lede}>{t('web.chooser.lede')}</p>
      </header>
      {error}
      <div className={styles.list}>{servers.map(row)}</div>
      <div className={styles.foot}>
        <Button size="small" icon="i-refresh" loading={busy} disabled={busy || pendingId !== undefined} onClick={onRefresh}>{t('web.chooser.refresh')}</Button>
        <span className={styles.checked}>{t('web.servers.checked', {when: checked})}</span>
      </div>
      <div className={styles.quietLinks}>
        <button type="button" className={styles.quietLink} onClick={onDifferentAccount}>{t('web.chooser.differentAccount')}</button>
        <button type="button" className={styles.quietLink} onClick={onLocal}>{t('web.chooser.localServer')}</button>
      </div>
    </main>
    <footer className={styles.legal}><a href="https://getportico.tv/terms/">{t('services.signup.terms')}</a><a href="https://getportico.tv/privacy/">{t('services.start.privacy')}</a></footer>
  </div>;
}

function RowMenu({server, disabled, onRemove}: {server: DirectoryServer; disabled: boolean; onRemove: () => void}) {
  const [shown, setShown] = useState(false), anchor = useRef<HTMLButtonElement>(null);
  return <>
    <Button ref={anchor} className={styles.rowMore} size="xs" variant="icon" icon="i-more" iconOnly aria-label={t('next.home.moreFor', {title: server.name})} disabled={disabled} onClick={() => setShown(value => !value)} />
    <Menu open={shown && !disabled} onOpenChange={setShown} anchorRef={anchor} title={server.name} returnFocusRef={anchor} items={[
      {id: 'remove', icon: 'i-trash', destructive: true, label: t(server.ownedByMe ? 'web.chooser.removeServer' : 'web.chooser.leaveServer'), onSelect: () => {setShown(false); onRemove();}},
    ]} />
  </>;
}
