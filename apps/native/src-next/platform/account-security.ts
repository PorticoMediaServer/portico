import {linkNativeAbortSignals} from '../../../../packages/client-core/src/native-abort-signals';
import {deletePorticoAccount, porticoAccountEmail, porticoAccountForCall, porticoApiError} from '../../../../packages/client-core/src/portico-services-native';
import {ApiError} from '../../../../packages/client-core/src';
import type {AccountExportJob} from '../../../../packages/client-core/src/account-notifications';
import {parseSecurityResult, type AccountScope, type DeletionPreview, type SecurityResult, type SecurityState} from '../../../../packages/client-core/src/hosted-security';
import {presentError} from '../../../../packages/client-core/src/presentation/errors';
import type {NativeAccounts} from './accounts';
import {accountExpectation, nativeAccountWork} from './account-work';
import {hostedUrl} from './account-authority';
import {nativeNetworkFetch} from './server-connections';
import {openNativeAccountPasswordReset} from './account-password-reset';

export type NativeAccountSecurityKind = 'password' | 'email' | 'mfa-on' | 'mfa-off' | 'codes' | 'export' | 'delete';
export type NativeAccountSecurityInput = Readonly<{password?: string; factor?: string; newPassword?: string; email?: string; code?: string; confirmation?: string}>;
export type NativeAccountSecuritySnapshot = Readonly<{
  kind?: NativeAccountSecurityKind; step: 'form' | 'factor' | 'email' | 'mfa' | 'codes' | 'deletion' | 'export' | 'done'; busy: boolean;
  exportFile?: Readonly<{filename: 'portico-account.json'; contentType: 'application/json'; contents: string}>;
  failure?: string; locked?: boolean; result?: SecurityResult; preview?: DeletionPreview; exportJob?: AccountExportJob;
}>;
type Opening = {pendingEmail?: string; kind: NativeAccountSecurityKind; controller: AbortController;
  input?: NativeAccountSecurityInput; busy: boolean; result?: SecurityResult};
const changed = () => Object.assign(new Error('native_account_security_retired'), {code: 'account_changed'});
const closed: NativeAccountSecuritySnapshot = Object.freeze({step: 'form', busy: false});

/** One account/family/page opening. Proofs, password drafts and one-time results stay
 * memory-only; the existing command wrapper never replays a mutation after renewal. */
export class NativeAccountSecurity {
  private readonly owner: NativeAccounts;
  readonly security: SecurityState;
  private readonly isCurrent: () => boolean;
  private readonly credentials: ReturnType<NativeAccounts['accountCredentials']>;
  private readonly listeners = new Set<() => void>();
  private readonly scope: AccountScope;
  private opening?: Opening;
  private disposed = false;
  private state: NativeAccountSecuritySnapshot = closed;
  constructor(owner: NativeAccounts, scope: AccountScope, security: SecurityState, isCurrent: () => boolean) {
    this.owner = owner; this.security = security; this.isCurrent = isCurrent;
    this.scope = Object.freeze({...scope}); this.credentials = owner.accountCredentials();
  }
  getSnapshot = () => {if (!this.current()) this.clear(); return this.state;};
  subscribe = (listener: () => void) => {this.listeners.add(listener); return () => {this.listeners.delete(listener);};};
  current = () => {const session = this.credentials.getSnapshot().session; return !this.disposed && this.isCurrent()
    && session?.account.id === this.scope.accountId && session.familyId === this.scope.familyId;};
  private owns(opening: Opening) {return this.current() && this.opening === opening && !opening.controller.signal.aborted;}
  private assert(opening: Opening) {if (!this.owns(opening)) throw changed();}
  private publish(value: NativeAccountSecuritySnapshot) {if (!this.current()) return; this.state = Object.freeze(value); this.listeners.forEach(listener => listener());}
  private clear() {
    const opening = this.opening; this.opening = undefined;
    if (opening) {opening.controller.abort(); opening.input = undefined; opening.result = undefined; opening.pendingEmail = undefined;}
    this.state = closed;
  }
  close() {const notify = this.current(); this.clear(); if (notify) this.listeners.forEach(listener => listener());}
  dispose() {this.clear(); this.disposed = true; this.listeners.clear();}
  open(kind: NativeAccountSecurityKind) {
    if (!this.current()) throw changed(); this.close();
    this.opening = {kind, controller: new AbortController(), busy: false};
    this.publish({kind, step: 'form', busy: false});
  }
  private async directCommand(opening: Opening, input: NativeAccountSecurityInput) {
    this.assert(opening); const session = this.credentials.getSnapshot().session;
    if (!session) throw changed();
    const exporting = opening.kind === 'export';
    if (exporting && (!this.security.hasPassword || !input.password || this.security.mfaEnabled && !input.factor?.trim()))
      throw new ApiError(422, 'invalid_input', 'portico_services_export_proof_required');
    const request = new AbortController(), linked = linkNativeAbortSignals([opening.controller.signal, request.signal]);
    const timer = setTimeout(() => request.abort(), 15000), signal = linked.signal;
    const confirming = opening.kind === 'mfa-on' && this.state.step === 'mfa';
    opening.input ??= Object.freeze({...input});
    const chosen = opening.input;
    const proof = this.security.hasPassword
      ? {currentPassword: chosen.password ?? '', twoStepCode: chosen.factor ?? ''}
      : {...(chosen.factor?.trim() ? {twoStepCode: chosen.factor.trim()} : {})};
    this.publish({...this.state, locked: !exporting});
    const answer = await nativeAccountWork(this.credentials, async issued => {
      const account = porticoAccountForCall(issued.accessToken, hostedUrl, nativeNetworkFetch, signal);
      try {
        if (exporting) return await account.exportData(proof);
        if (confirming) return await account.confirmTwoStep(input.code ?? '');
        if (opening.kind === 'password') return await account.changePassword(proof, chosen.newPassword ?? '');
        if (opening.kind === 'mfa-on') return await account.beginTwoStep(proof);
        if (opening.kind === 'mfa-off') return await account.turnOffTwoStep(proof);
        return await account.newRecoveryCodes(proof);
      } catch (error) {throw porticoApiError(error);}
    }, {expected: accountExpectation(session), signal, isCurrent: () => this.owns(opening)})
      .finally(() => {clearTimeout(timer); linked.dispose(); if (exporting) opening.input = undefined;});
    this.assert(opening);
    if (exporting) {
      if (!answer || !('format' in answer) || answer.format !== 'portico.account-export.v2' || answer.account?.id !== this.scope.accountId)
        throw new ApiError(502, 'invalid_response', 'portico_services_export_answer');
      this.publish({kind: 'export', step: 'export', busy: true, exportFile: Object.freeze({
        filename: 'portico-account.json', contentType: 'application/json', contents: JSON.stringify(answer),
      })}); return;
    }
    const result: SecurityResult = {...this.scope, status: 'complete'};
    if (answer && 'secret' in answer) {
      result.secret = answer.secret; result.otpAuthUri = answer.qrAddress;
      opening.input = undefined;
      this.publish({kind: opening.kind, step: 'mfa', busy: true, result: parseSecurityResult(result, this.scope)}); return;
    }
    if (answer && 'recoveryCodes' in answer) result.recoveryCodes = answer.recoveryCodes;
    await this.accept(opening, parseSecurityResult(result, this.scope));
  }
  private async emailCommand(opening: Opening, input: NativeAccountSecurityInput) {
    this.assert(opening); const session = this.credentials.getSnapshot().session;
    if (!session) throw changed();
    if (!this.security.hasPassword) throw new ApiError(409, 'no_password', 'portico_services_password_required');
    const confirming = this.state.step === 'email', pending = opening.pendingEmail;
    if (confirming && !pending) throw changed();
    const chosen = Object.freeze({...input}), email = (pending ?? chosen.email ?? '').trim().toLowerCase();
    const request = new AbortController(), linked = linkNativeAbortSignals([opening.controller.signal, request.signal]);
    const timer = setTimeout(() => request.abort(), 15000);
    const answer = await nativeAccountWork(this.credentials, issued => {
      const account = porticoAccountEmail(issued.accessToken, hostedUrl, nativeNetworkFetch, linked.signal);
      return confirming ? account.confirm(email, chosen.code ?? '') : account.ask(chosen.password ?? '', chosen.factor ?? '', email);
    }, {expected: accountExpectation(session), signal: linked.signal, isCurrent: () => this.owns(opening)})
      .finally(() => {clearTimeout(timer); linked.dispose();});
    this.assert(opening);
    if (answer?.email !== email) throw new ApiError(502, 'invalid_response', 'portico_services_email_answer');
    opening.pendingEmail = confirming ? undefined : email;
    this.publish({kind: 'email', step: confirming ? 'done' : 'email', busy: true});
  }
  private async run(work: (opening: Opening) => Promise<void>) {
    const opening = this.opening;
    if (!opening || !this.owns(opening) || opening.busy) return;
    opening.busy = true; this.publish({...this.state, busy: true, failure: undefined});
    try {this.assert(opening); await work(opening);}
    catch (error) {if (this.owns(opening)) {
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      if (refused) opening.input = undefined;
      // Confirmation retries keep the address; a refused first step keeps no draft.
      if (refused && opening.kind === 'email' && this.state.step !== 'email') opening.pendingEmail = undefined;
      this.publish({...this.state, ...(refused ? {locked: false} : {}), failure: presentError(error, 'portico-account').body});
    }}
    finally {opening.busy = false; if (this.owns(opening)) this.publish({...this.state, busy: false});}
  }
  /** Add a password (an account without one): the hosted reset page, as on the web; the adapter reads the session on return. */
  openPasswordReset() {if (!this.current()) throw changed(); return openNativeAccountPasswordReset(this.credentials, this.scope);}
  /** Called only by the deletion confirmation after the required proof has been supplied. */
  deleteAccount(password = '', twoStepCode = '') {
    if (this.opening?.kind !== 'delete') throw changed();
    return this.submit({password, factor: twoStepCode});
  }
  private async deleteCommand(opening: Opening, password: string, twoStepCode: string) {
    this.assert(opening); const session = this.credentials.getSnapshot().session;
    if (!session) throw changed();
    if (this.security.hasPassword && !password || this.security.mfaEnabled && !twoStepCode.trim())
      throw new ApiError(422, 'invalid_input', 'portico_services_deletion_proof_required');
    const request = new AbortController(), linked = linkNativeAbortSignals([opening.controller.signal, request.signal]);
    const timer = setTimeout(() => request.abort(), 15000);
    await nativeAccountWork(this.credentials, issued => deletePorticoAccount(issued.accessToken, hostedUrl, nativeNetworkFetch,
      this.security.hasPassword ? password : '', twoStepCode.trim(), linked.signal), {expected: accountExpectation(session), signal: linked.signal, isCurrent: () => this.owns(opening)})
      .finally(() => {clearTimeout(timer); linked.dispose();});
    this.assert(opening); await this.owner.signOutPorticoAccount(this.scope);
  }
  /** Password and code must have been typed for this download. The ready file stays on this opening. */
  exportAccount(password: string, twoStepCode = '') {
    if (this.opening?.kind !== 'export') throw changed();
    return this.submit({password, factor: twoStepCode});
  }
  async submit(input: NativeAccountSecurityInput = {}) {
    const emailInput = Object.freeze({...input});
    const deletionInput = Object.freeze({...input});
    if (this.state.step === 'codes' || this.state.step === 'done' || this.state.step === 'export') return;
    return this.run(async opening => {
      const kind = opening.kind;
      if (kind === 'email') {await this.emailCommand(opening, emailInput); return;}
      if (kind === 'delete') {await this.deleteCommand(opening, deletionInput.password ?? '', deletionInput.factor ?? ''); return;}
      await this.directCommand(opening, input);
    });
  }
  private async accept(opening: Opening, result: SecurityResult) {
    this.assert(opening); opening.result = result;
    if (result.signOut) {await this.owner.signOutPorticoAccount(this.scope); return;}
    const step = result.recoveryCodes ? 'codes' : result.challengeId && opening.kind === 'email' ? 'email'
      : result.challengeId && opening.kind === 'mfa-on' ? 'mfa' : 'done';
    opening.input = undefined;
    this.publish({kind: opening.kind, step, busy: true, result});
  }
}
