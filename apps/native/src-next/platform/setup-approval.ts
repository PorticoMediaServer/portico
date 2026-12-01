import {serverNow} from '../../../../packages/client-core/src/server-clock';
import {throwIfAborted} from '../../../../packages/client-core/src';
import {porticoAccountForCall, porticoApiError} from '../../../../packages/client-core/src/portico-services-native';
import type {Approval} from '../../../../packages/client-core/src/portico-account';
import {routeBytes} from '../../../../packages/client-core/src/route-identity';
import {CodedError} from '../../../../packages/client-core/src/server-messages';
import {nativeAccounts} from './accounts';
import {nativeNetworkFetch} from './server-connections';
import {hostedUrl} from './account-authority';

const invalid = () => new CodedError('invalid_return', 'This setup approval no longer matches its original request.');
const normalCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
/** In-app approval uses Portico Services' `POST /v1/approvals/lookup` and `POST /v1/approvals/{id}/decision`.
 * Public display never carries the approval code, token, state or verifier. */
export class NativeSetupApproval {
  private approval?: Approval;
  private deciding = false;
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private readonly off: () => void;
  private account?: {id: string; family: string; name: string};
  constructor(private readonly expected: {code: string; serverId: string; name: string; origin: string; transactionId: string; expiresAt: string},
    private readonly sourceCurrent: () => Promise<void>, sourceSignal: AbortSignal,
    private readonly opening: {signal: AbortSignal; current: () => boolean; canApprove: () => boolean}, private readonly declined: () => void) {
    const abort = () => this.controller.abort();
    sourceSignal.addEventListener('abort', abort, {once: true}); opening.signal.addEventListener('abort', abort, {once: true});
    if (sourceSignal.aborted || opening.signal.aborted) abort();
    this.signal = this.controller.signal;
    this.off = () => {sourceSignal.removeEventListener('abort', abort); opening.signal.removeEventListener('abort', abort);};
  }
  dispose() {this.controller.abort(); this.off();}
  private assertOpening() {
    throwIfAborted(this.signal);
    if (!this.opening.current() || this.deciding && !this.opening.canApprove()) throw invalid();
  }
  private async access() {
    await this.sourceCurrent(); this.assertOpening();
    const credentials = nativeAccounts.accountCredentials();
    await credentials.synchronize(); await this.sourceCurrent(); this.assertOpening();
    const session = await credentials.accessSession(); await this.sourceCurrent(); this.assertOpening();
    if (this.account && (session.account.id !== this.account.id || session.familyId !== this.account.family)) throw invalid();
    return session;
  }
  private async current() {
    await this.sourceCurrent(); this.assertOpening();
    const session = nativeAccounts.accountCredentials().getSnapshot().session;
    if (!this.account || session?.account.id !== this.account.id || session.familyId !== this.account.family
      || Date.parse(this.expected.expiresAt) <= serverNow()) throw invalid();
  }
  private async lookup(): Promise<Approval> {
    const session = await this.access();
    this.account ??= {id: session.account.id, family: session.familyId, name: session.account.displayName || session.account.username};
    await this.current();
    const value = await porticoAccountForCall(session.accessToken, hostedUrl, nativeNetworkFetch, this.signal)
      .lookupApproval(this.expected.code)
      .catch(error => {throw porticoApiError(error);});
    await this.current();
    const expected = this.expected;
    if (!value || typeof value.id !== 'string' || !value.id || value.id.length > 128
      || value.purpose !== 'setup' || value.serverId !== expected.serverId || value.serverName !== expected.name
      || value.code !== undefined && normalCode(value.code) !== normalCode(expected.code)) throw invalid();
    routeBytes(value.serverId.slice(4), 32);
    if (value.state === 'declined') {this.declined(); throw new CodedError('setup_denied', 'This server was declined.');}
    if (value.state !== undefined && value.state !== 'waiting' && value.state !== 'approved') throw invalid();
    return value;
  }
  async review() {
    this.approval = await this.lookup();
    return {approved: this.approval.state === 'approved', serverName: this.approval.serverName, address: this.expected.origin, accountName: this.account!.name};
  }
  async approve() {
    if (this.deciding || !this.opening.canApprove()) throw invalid();
    this.deciding = true;
    try {
      const previous = this.approval;
      if (!previous) throw invalid();
      const value = await this.lookup();
      if (value.id !== previous.id || value.state === 'approved') throw invalid();
      const session = await this.access(); await this.current();
      const result = await porticoAccountForCall(session.accessToken, hostedUrl, nativeNetworkFetch, this.signal)
        .decideApproval(value.id, true)
        .catch(error => {throw porticoApiError(error);});
      await this.current();
      if (result?.state === 'declined') {this.declined(); throw new CodedError('setup_denied', 'This server was declined.');}
      if (result?.state !== 'approved') throw invalid();
    } finally {this.deciding = false;}
  }
}
