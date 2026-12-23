import {CodedError} from '../../../../../../../packages/client-core/src/server-messages';
import {MFARequiredError} from '../../../../../../../packages/client-core/src/hosted-security';
import type {HostedSession} from '../../../../../../../packages/client-core/src/http';
import {PorticoServicesCredentialApi} from '../../../../../../../packages/client-core/src/portico-services-native';
import {hostedUrl} from '../../../../platform/account-authority';
import {nativeAccounts} from '../../../../platform/accounts';
import type {NativePorticoSignIn} from '../../../../platform/portico-sign-in';
import {nativeNetworkFetch} from '../../../../platform/server-connections';

/** Signs in with a typed name and password.
 *
 * The account store takes a new sign-in only while it holds none. When this device still holds an earlier account,
 * Portico Services checks what was typed first: a wrong password leaves that account signed in, and a right one takes
 * its place (its saved servers leave with it, unless it is the same account). Signing a different account out ends every
 * open sign-in, so an account with two-step on continues on the source `renew` prepares. */
export async function signInWithTypedPassword({source, username, password, current, renew}: {
  source: NativePorticoSignIn; username: string; password: string; current: () => boolean; renew: () => Promise<NativePorticoSignIn | undefined>;
}): Promise<void> {
  const credentials = nativeAccounts.accountCredentials(), held = credentials.getSnapshot().session;
  if (!held) {await source.password(username, password, current); return;}
  const signOutHeld = () => nativeAccounts.signOutPorticoAccount({accountId: held.account.id, familyId: held.familyId});
  const check = () => {if (!current()) throw new CodedError('cancelled', 'native_portico_changed');};
  let issued: HostedSession;
  try {issued = await nativeAccounts.porticoClient().login(username, password);}
  catch (failure) {
    if (!(failure instanceof MFARequiredError)) throw failure;
    // The password is right. The code is checked against the sign-in that asked for it, so ask again on one that can finish.
    check(); await signOutHeld();
    const next = await renew();
    if (next) await next.password(username, password);
    return;
  }
  try {
    check();
    if (issued.account.id !== held.account.id) {await signOutHeld(); check();}
    await credentials.adopt(issued);
  } catch (failure) {
    // Nobody holds this new session now; Services is told so it doesn't stay in the account's signed-in devices.
    if (issued.refreshToken) await new PorticoServicesCredentialApi(hostedUrl, nativeNetworkFetch).revoke(issued.refreshToken).catch(() => {});
    throw failure;
  }
}
