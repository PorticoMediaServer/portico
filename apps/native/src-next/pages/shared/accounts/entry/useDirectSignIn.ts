import {useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction} from 'react';
import {Linking, Platform} from 'react-native';
import type {ServerSignIn} from '../../../../../../../packages/client-core/src/sign-in';
import {nativeAccounts} from '../../../../platform/accounts';
import type {NativePorticoSignIn} from '../../../../platform/portico-sign-in';
import type {NativeServerSignIn} from '../../../../platform/server-sign-in';
import type {TVCodeKind} from '../../../../screens/accounts/tv-code-opening';
import type {EntryResult, InvitationIntent, NativeAccountEntryStage} from '../../../../pages/shared/accounts/entry/entry-types';

/** What was asked for on the direct sign-in form. The server is inspected first, whichever it was. */
export type DirectIntent = 'sign-in' | 'code' | 'forgot' | 'setup';
/** The server that turned out to use Portico Accounts, and whether this device already holds an account for it. */
export type PorticoServerNotice = Readonly<{server: string; signedIn: boolean}>;

type DirectSignInParams = {
  address: string;
  username: string;
  password: string;
  lifetime: MutableRefObject<boolean>;
  stageRef: MutableRefObject<NativeAccountEntryStage>;
  operation: MutableRefObject<NativeServerSignIn | undefined>;
  account: MutableRefObject<NativePorticoSignIn | undefined>;
  preparedAuthSource: MutableRefObject<NativePorticoSignIn | undefined>;
  endedTarget: MutableRefObject<Readonly<{serverId: string; fingerprint: string}> | undefined>;
  leavingAccount: MutableRefObject<boolean>;
  invitationIntent: MutableRefObject<InvitationIntent | undefined>;
  inspectRef: MutableRefObject<(origin?: string, direct?: boolean) => Promise<NativeServerSignIn | undefined>>;
  startTV: (kind: TVCodeKind, source?: NativeServerSignIn) => Promise<void>;
  directory: () => Promise<void>;
  consume: (result: EntryResult) => void;
  setStage: Dispatch<SetStateAction<NativeAccountEntryStage>>;
  setPassword: Dispatch<SetStateAction<string>>;
};

/** Signing in to a server from one form: its address, a username and a password. Nothing typed is sent until the server
 * at that address has been inspected and says it signs people in itself. */
export function useDirectSignIn({
  address, username, password, lifetime, stageRef, operation, account, preparedAuthSource, endedTarget, leavingAccount,
  invitationIntent, inspectRef, startTV, directory, consume, setStage, setPassword,
}: DirectSignInParams) {
  const intent = useRef<DirectIntent | undefined>(undefined);
  const [notice, setNotice] = useState<PorticoServerNotice>();

  const clear = useCallback(() => {intent.current = undefined; setNotice(undefined);}, []);
  /** Another flow inspects a server: the form's request is over. */
  const endIntent = useCallback(() => {intent.current = undefined;}, []);
  const active = () => intent.current !== undefined;

  /** Goes on with what was asked once `source` is a proved server that keeps its own accounts. */
  const finish = async (source: NativeServerSignIn | undefined) => {
    const wanted = intent.current;
    const current = () => lifetime.current && operation.current === source && intent.current === wanted;
    if (!source || !wanted || !current()) return;
    if (wanted === 'code') {await startTV('local', source); return;}
    if (wanted === 'forgot') {
      // The identity code's page is finished with, and this server's own sign-in is what the person comes back to.
      if (stageRef.current === 'identity-code') {stageRef.current = 'local'; setStage('local');}
      await Linking.openURL(new URL('/sign-in', source.serverOrigin()).href);
      return;
    }
    // A refused password is said on the form, so the form is back before the password is sent.
    if (stageRef.current !== 'address') {stageRef.current = 'address'; setStage('address');}
    if (wanted !== 'sign-in' || !username.trim() || !password) return;
    const result = await source.signInLocal(username, password);
    if (current()) {setPassword(''); consume(result);}
  };

  /** `run` one request from the form. `origin` is the address in the field unless a server on this network was chosen. */
  const begin = async (next: DirectIntent, origin = address) => {
    intent.current = next; setNotice(undefined);
    // An invitation that could not be opened leaves its server's address here. Signing in is not a retry of it.
    invitationIntent.current = undefined;
    if (next !== 'sign-in') setPassword('');
    await finish(await inspectRef.current(origin, true));
  };

  /** After the 12-character code proved the server's certificate: the same request, without asking again. */
  const resume = async (origin: string) => {
    if (!active()) {await inspectRef.current(origin); return;}
    await finish(await inspectRef.current(origin, true));
  };

  /** The server uses Portico Accounts, so nobody signs in on it directly. The typed password is dropped unsent and the
   * Portico Account screen says why it opened: the code on a TV, the first page on a phone or tablet, or the account's
   * servers when this device is already signed in. */
  const leaveForPortico = async (server: ServerSignIn) => {
    const inspected = operation.current;
    setPassword(''); intent.current = undefined; endedTarget.current = undefined;
    const credentials = nativeAccounts.accountCredentials(); await credentials.synchronize();
    if (!lifetime.current || operation.current !== inspected) return;
    inspected?.dispose(); operation.current = undefined;
    const signedIn = !!credentials.getSnapshot().session && !leavingAccount.current;
    setNotice({server: server.name, signedIn});
    if (signedIn) return directory();
    if (Platform.isTV) return startTV('portico');
    account.current?.dispose(); account.current = undefined; preparedAuthSource.current = undefined;
    stageRef.current = 'welcome'; setStage('welcome');
  };

  return {active, begin, resume, clear, endIntent, leaveForPortico, notice, setNotice};
}
