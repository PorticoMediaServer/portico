import {useState} from 'react';
import type {HostedServer} from '../../../../../../packages/client-core/src';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import type {nativeAccounts} from '../../../platform/accounts';

export type SavedSnapshot = Awaited<ReturnType<typeof nativeAccounts.snapshot>>;
export type SavedServerRow = SavedSnapshot['servers'][number];
export type DirectoryServerRow = Readonly<{
  id: string;
  name: string;
  signIn: 'portico';
  labelKey: 'account.portico';
  address: string;
  sharesName: boolean;
  signedIn: false;
  saved: false;
  hosted: HostedServer;
}>;
export type ServerRow = (SavedServerRow & Readonly<{saved?: true}>) | DirectoryServerRow;
export type Snapshot = Readonly<{selectedServerId?: string; servers: readonly ServerRow[]}>;

function hostOf(origin: string): string {try {return new URL(origin).host;} catch {return origin;}}

/** Merge locally saved servers with the signed-in Portico Account's hosted server directory.
 * Saved rows keep their local session metadata (Sign out / Forget, live status); hosted directory
 * servers not yet saved on this device are appended under Your servers so the user can connect
 * directly via the Portico Account handoff. */
export function mergeServerSnapshot(saved: SavedSnapshot | undefined, hosted: readonly HostedServer[]): Snapshot | undefined {
  if (!saved) return undefined;
  if (!hosted.length) return saved;
  const savedIds = new Set(saved.servers.map(server => server.id));
  const extras: DirectoryServerRow[] = [];
  for (const server of hosted) {
    if (savedIds.has(server.id)) continue;
    extras.push(Object.freeze({
      id: server.id,
      name: server.name,
      signIn: 'portico' as const,
      labelKey: 'account.portico' as const,
      address: hostOf(server.baseUrl),
      sharesName: false,
      signedIn: false as const,
      saved: false as const,
      hosted: server,
    }));
  }
  if (!extras.length) return saved;
  const combined: ServerRow[] = [...saved.servers, ...extras];
  const counts = new Map<string, number>();
  for (const row of combined) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  const rows = combined.map(row => {
    const sharesName = (counts.get(row.name) ?? 0) > 1;
    return row.sharesName === sharesName ? row : Object.freeze({...row, sharesName});
  });
  return Object.freeze({selectedServerId: saved.selectedServerId, servers: Object.freeze(rows)});
}

/** What tells a server apart under its name: where this device reaches it when another server has
 * the same name, otherwise how it is signed in to (or Portico Account for a directory-only server).
 * Phone and TV rows both draw this. */
export function serverRowDetail(server: ServerRow): string {
  return server.sharesName && server.address ? server.address : defaultI18n.t(server.labelKey);
}

/** A saved server's actions: Forget always (local, always works), Sign out only while its sign-in is live.
 * Directory-only servers have no local session on this device and offer no local removal actions. */
export function serverMenuItems(server: ServerRow, act: {signOut: (server: ServerRow) => void; forget: (server: ServerRow) => void}) {
  if (server.saved === false) return [];
  const t = defaultI18n.t;
  return [
    ...(server.signedIn ? [{id: 'sign-out', label: t('accounts.signOut.server', {server: server.name}), onSelect: () => act.signOut(server)}] : []),
    {id: 'forget', label: t('connection.identity.forget', {server: server.name}), onSelect: () => act.forget(server)},
  ];
}

/** Connect22's phone list. Session capture, switching and sign-out remain with ServersRoute. */
export type ServerChooserProps = {
  snapshot?: Snapshot; busy: boolean; refreshing?: boolean; error?: React.ReactNode; onBack?: () => void;
  onSelect: (server: ServerRow) => void; onSignOut: (server: ServerRow) => void; onForget: (server: ServerRow) => void;
  onRefresh: () => void; onAdd: () => void; footer?: React.ReactNode; certificates?: React.ReactNode;
};
export function useServerChooser(snapshot: Snapshot | undefined) {
  const [menu, setMenu] = useState<ServerRow>();
  const current = snapshot?.servers.find(server => server.id === snapshot.selectedServerId);
  const groups = [
    {id: 'portico', label: 'accounts.servers.title' as const, rows: snapshot?.servers.filter(server => server.id !== current?.id && server.signIn === 'portico') ?? []},
    {id: 'local', label: 'accounts.servers.local' as const, rows: snapshot?.servers.filter(server => server.id !== current?.id && server.signIn !== 'portico') ?? []},
  ];
  return {menu, setMenu, current, groups};
}
