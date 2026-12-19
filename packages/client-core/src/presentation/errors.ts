import {playbackUserMessage} from '../playback-messages.ts';
import {appLogShownError, registerKnownErrorCodes} from '../app-log.ts';
import {serverDidNotAnswer} from '../no-answer.ts';
import {defaultI18n, type I18n, type MessageId} from '../../../i18n/src/index.ts';

/**
 * The one error-presentation layer (X-04, PC-VISUAL §15.4–15.6, A11Y-16.3).
 *
 * Errors are mapped by stable **code**, HTTP status and type, never by their
 * message: core, server and browser text is diagnostic evidence and is never
 * shown, except the plain profile-picture refusals explicitly passed through below.
 * Every result says what failed (title), what's safe and what happens
 * next (body), and which recovery action is truthful (`action`).
 *
 * Usage: `const p = presentError(error, 'library'); <StateView title={p.title} body={p.body} action={p.action === 'try-again' ? …}>`.
 * `p.silent` is true for cancellations (an aborted request): render nothing.
 * Copy comes from the Product Language catalogue (`@portico/i18n`, en-US by
 * default; pass `options.i18n` for the viewer's locale).
 */
export type ErrorContext =
  | 'home' | 'library' | 'detail' | 'show' | 'person' | 'search' | 'saved' | 'playlist' | 'collection'
  | 'downloads' | 'live' | 'together' | 'notifications' | 'account' | 'profiles' | 'devices' | 'settings'
  | 'preferences' | 'server-console' | 'sign-in' | 'playback' | 'feedback' | 'generic'
  /** Hosted-backed surfaces: Portico Account pages, claiming a server, account links (verify email, invites). */
  | 'portico-account' | 'claim' | 'link';

export type ErrorOperation = 'load' | 'save' | 'action';

export type ErrorCategory =
  | 'cancelled' | 'offline' | 'unreachable' | 'timeout' | 'busy' | 'unavailable' | 'authentication' | 'permission'
  | 'not-found' | 'changed' | 'rate-limited' | 'unsupported-version' | 'invalid-response' | 'invalid-input'
  | 'storage-full' | 'playback' | 'unknown';

/** The recovery a person can truthfully take. `automatic` = Portico retries by itself; show no button (§15.5). */
export type ErrorAction = 'try-again' | 'refresh' | 'sign-in' | 'update' | 'automatic' | 'none';

export type PresentedError = Readonly<{
  category: ErrorCategory;
  title: string;
  body: string;
  action: ErrorAction;
  /** Button label for `action`, or undefined when there is no button. */
  actionLabel?: string;
  /** Catalogue ID of the body copy. */
  messageId: string;
  /** True when nothing should be shown (the person cancelled or navigated away). */
  silent: boolean;
  /** Seconds to wait before retrying (rate limits), when the server said. */
  retryAfterSeconds?: number;
  /** Diagnostic only: the stable code. Never render it in consumer UI. */
  code?: string;
}>;

export type PresentOptions = {
  operation?: ErrorOperation;
  /** Portico is already retrying automatically: say so and offer no Try again. */
  retrying?: boolean;
  /** `navigator.onLine` / reachability on this device, when known. */
  deviceOnline?: boolean;
  /** Owner-only surfaces (server console) may show the code in a details disclosure. */
  audience?: 'consumer' | 'owner';
  /** The viewer's formatter set; defaults to en-US. */
  i18n?: I18n;
  /**
   * Which service answered (or didn't). `portico-account` is the Portico Account service (Hosted):
   * reachability copy then names the account, never "your server". The `portico-account`, `claim`
   * and `link` contexts imply it; pass it for other contexts backed by Hosted (sign-in with a Portico Account).
   */
  service?: 'server' | 'portico-account';
};

const ACCOUNT_CONTEXTS: ReadonlySet<ErrorContext> = new Set(['portico-account', 'claim', 'link']);
const accountBodies: Partial<Record<ErrorCategory, MessageId>> = {
  unreachable: 'error.account.unreachable', timeout: 'error.account.timeout', busy: 'error.account.busy', unavailable: 'error.account.unavailable',
};

type Body = {id: MessageId; action: ErrorAction};

const bodies: Record<Exclude<ErrorCategory, 'cancelled' | 'playback' | 'unknown'>, Body> = {
  offline: {id: 'error.offline', action: 'try-again'},
  unreachable: {id: 'error.unreachable', action: 'try-again'},
  timeout: {id: 'error.timeout', action: 'try-again'},
  busy: {id: 'error.busy', action: 'try-again'},
  unavailable: {id: 'error.unavailable', action: 'try-again'},
  authentication: {id: 'error.authentication', action: 'sign-in'},
  permission: {id: 'error.permission', action: 'none'},
  'not-found': {id: 'error.notFound', action: 'none'},
  changed: {id: 'error.changed', action: 'refresh'},
  'rate-limited': {id: 'error.rateLimited', action: 'try-again'},
  'unsupported-version': {id: 'error.unsupportedVersion', action: 'update'},
  'invalid-response': {id: 'error.invalidResponse', action: 'try-again'},
  'invalid-input': {id: 'error.invalidInput', action: 'none'},
  'storage-full': {id: 'error.storageFull', action: 'try-again'},
};
const unknownBody: Body = {id: 'error.unknown', action: 'try-again'};

const actionLabelIds: Partial<Record<ErrorAction, MessageId>> = {'try-again': 'action.tryAgain', refresh: 'action.refresh', 'sign-in': 'action.signIn', update: 'action.update'};

type Facts = {code: string; status?: number; retryable?: boolean; retryAfterSeconds?: number; name?: string; isTypeError: boolean; noAnswer: boolean};

function factsOf(error: unknown): Facts {
  if (typeof error === 'string') return {code: error, isTypeError: false, noAnswer: false};
  if (!error || typeof error !== 'object') return {code: '', isTypeError: false, noAnswer: false};
  const e = error as {code?: unknown; status?: unknown; retryable?: unknown; retryAfterSeconds?: unknown; name?: unknown};
  return {
    code: typeof e.code === 'string' ? e.code : '',
    status: typeof e.status === 'number' ? e.status : undefined,
    retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
    retryAfterSeconds: typeof e.retryAfterSeconds === 'number' && Number.isFinite(e.retryAfterSeconds) && e.retryAfterSeconds > 0 ? Math.ceil(e.retryAfterSeconds) : undefined,
    name: typeof e.name === 'string' ? e.name : undefined,
    isTypeError: error instanceof TypeError,
    noAnswer: serverDidNotAnswer(error),
  };
}

const exact: Record<string, ErrorCategory> = {
  cancelled: 'cancelled', canceled: 'cancelled', aborted: 'cancelled',
  network: 'unreachable', request_failed: 'unreachable', server_unavailable: 'unreachable', route_unavailable: 'unreachable', insecure_route_unconfirmed: 'unreachable', console_unavailable: 'unreachable', delivery_http_failure: 'unreachable', remote_unavailable: 'unreachable',
  timeout: 'timeout', remote_stalled: 'timeout',
  unauthorized: 'authentication', authentication_required: 'authentication', sign_in_again: 'authentication', signed_out: 'authentication', session_expired: 'authentication', invalid_token: 'authentication', unauthenticated: 'authentication',
  forbidden: 'permission', permission_changed: 'permission', access_revoked: 'permission', owner_required: 'permission', remote_denied: 'permission', remote_sign_in_not_allowed: 'permission', outside_allowed_hours: 'permission',
  not_found: 'not-found', gone: 'not-found',
  rate_limited: 'rate-limited', too_many_requests: 'rate-limited',
  // A source blocked after failures across many accounts is a rate limit with a
  // truthful wait; its own code must read that way, not as an unknown failure.
  source_blocked: 'rate-limited',
  unsupported_version: 'unsupported-version', client_too_old: 'unsupported-version',
  storage_full: 'storage-full', insufficient_storage: 'storage-full',
  profile_pin_invalid: 'invalid-input', profile_pin_locked: 'rate-limited',
  invalid_request: 'invalid-input', validation_failed: 'invalid-input', method_not_allowed: 'invalid-input',
  response_too_large: 'invalid-response', invalid_response: 'invalid-response', unreadable_response: 'invalid-response',
  artwork_pending: 'unavailable', artwork_gone: 'changed',
  reading_progress_pending: 'unavailable',
  factor_setup_required: 'permission',
  // o3/api-hygiene: a write without the revision it read answers 428 revision_required.
  revision_required: 'changed',
  route_stale: 'changed', refresh_required: 'changed', 'refresh-required': 'changed', stale: 'changed', identity_mismatch: 'changed', session_identity_mismatch: 'changed', stale_continuation: 'changed', wrong_server: 'changed',
  internal_error: 'unknown', unexpected: 'unknown', persistence_error: 'unknown',
};

function categorize(f: Facts, deviceOnline: boolean | undefined): ErrorCategory {
  if (f.name === 'AbortError' || f.code === 'abort') return 'cancelled';
  if (f.name === 'TimeoutError') return 'timeout';
  const byCode = exact[f.code];
  if (byCode) return byCode === 'unreachable' && deviceOnline === false ? 'offline' : byCode;
  const c = f.code;
  if (c) {
    if (/(^|_)(conflict|stale|scope_changed|changed|mismatch|revision)(_|$)/.test(c)) return 'changed';
    if (/(^|_)busy$|_capacity(_|$)|^server_busy$|_occupied$/.test(c)) return 'busy';
    if (/_not_found$/.test(c)) return 'not-found';
    if (/_invalid_input$|^invalid_(address|administration_input|request_id|selection)$/.test(c)) return 'invalid-input';
    // A 400 or 422 is the request refused, whatever its code says: never an unreadable reply.
    if ((f.status === 400 || f.status === 422) && /^invalid_|_invalid$/.test(c)) return 'invalid-input';
    if (/^invalid_|_invalid$|_manifest_invalid$/.test(c)) return 'invalid-response';
    if (/_unavailable$|^unavailable$|_unsupported$|^unsupported_/.test(c)) return 'unavailable';
    if (/_timeout$|_timed_out$/.test(c)) return 'timeout';
  }
  if (f.status === 401) return 'authentication';
  if (f.status === 403) return 'permission';
  if (f.status === 404 || f.status === 410) return 'not-found';
  if (f.status === 409 || f.status === 412 || f.status === 428) return 'changed';
  if (f.status === 426) return 'unsupported-version';
  if (f.status === 429) return 'rate-limited';
  if (f.status === 507) return 'storage-full';
  if (f.status === 408 || f.status === 504) return 'timeout';
  if (f.status === 503) return 'busy';
  if (f.status === 400 || f.status === 422) return 'invalid-input';
  // A dropped connection surfaces as a TypeError ("Failed to fetch", "Load failed") or native queue_transport drop: never show unknown.
  if (f.isTypeError || f.noAnswer) return deviceOnline === false ? 'offline' : 'unreachable';
  if (deviceOnline === false) return 'offline';
  return 'unknown';
}

/** Present failures through the catalogue, with only the explicit safe exceptions below. */
/** Codes with their own sentence, whatever their category. */
const codeBodies: Record<string, MessageId> = {
  // Not a failure: the outbox kept the edit and will send it (`outbox.ts`).
  sync_pending: 'sync.kept',
  reading_progress_pending: 'error.readingProgressPending',
  factor_setup_required: 'error.factorSetupRequired',
  // Deleting a Portico Account that still owns a server: what to do first, not a generic refusal.
  owns_server: 'error.ownsServer',
  // The phone's Google or Apple sheet closed without an answer: cancelled or failed, the system can't say which.
  provider_cancelled: 'error.providerUnfinished',
  profile_pin_invalid: 'accounts.profiles.pinFailed',
  profile_pin_locked: 'accounts.profiles.pinFailed',
  // Portico Services' answers to the Portico Account's password and two-step code typed on a server's
  // page (Forgot PIN): its own sentences, not a 403's "your profile doesn't have access".
  password_wrong: 'next.account.problem.passwordWrong',
  two_step_wrong: 'next.account.problem.twoStepWrong',
  sign_in_again: 'next.account.problem.signInAgain',
  // AU-3: what was typed can't be a server address at all (not one that didn't answer).
  invalid_address: 'web.signIn.error.address',
  // OW-4: the metadata editor's own answers. A write the server didn't confirm, and an image it can't keep.
  unconfirmed_change: 'error.unconfirmedChange',
  // 05-browse rule 44: at most 20 saved views on one Home.
  home_views_full: 'home.customize.viewsFull',
  artwork_cap_unreachable: 'error.artworkTooDetailed',
  unsupported_artwork: 'web.metadata.uploadImageLimit',
  // PR-1: a remembered main profile past its management hour; the app asks for the PIN (it keeps watching).
  profile_pin_manage: 'error.profilePinManage',
  queue_too_large: 'error.queueTooLarge',
  // A whole view of more titles than one addition takes (`home-selection/list-destinations.ts`).
  'too-many-to-add': 'error.tooManyToAdd',
  // OPS-2: an encrypted, multi-volume, solid or compressed legacy archive; the file itself, nothing to retry.
  comic_archive_unsupported: 'error.comicArchiveUnsupported',
  // An online-only action (match search, artwork, lyrics or subtitle search) on a library whose
  // metadata source is local only: the server's reason, and nothing to retry.
  local_metadata_only: 'error.localMetadataOnly',
  // BE-API-08 registered errors: metadata, artwork and web availability, and unsupported actions.
  metadata_unavailable: 'error.metadataUnavailable',
  artwork_pending: 'error.artworkPending',
  artwork_gone: 'error.artworkGone',
  no_decoder: 'error.videoPictureUnavailable',
  not_made: 'error.videoPictureFailed',
  web_unavailable: 'error.webUnavailable',
  method_not_allowed: 'error.methodNotAllowed',
  // Add library with a language the server doesn't offer for the kind/agent (MU12): a definite
  // refusal with its own sentence, whatever the HTTP status category.
  invalid_metadata_language: 'web.libraries.error.metadataLanguage',
  // Keys, tokens and webhooks have a ceiling; a member's tokens can be turned off by the owner.
  credential_limit: 'error.credentialLimit',
  access_tokens_off: 'api.tokens.off',
  webhook_limit: 'error.webhookLimit',
  // What was typed to confirm is not what the server asked for (removing a library).
  confirmation_mismatch: 'error.confirmationMismatch',
  // Live TV sources: what is wrong with an address, a sign-in or a tuner, in a sentence of its own.
  invalid_channel_input: 'error.live.invalidInput',
  source_has_dependencies: 'error.live.hasDependencies',
  source_network_policy: 'error.live.networkPolicy',
  source_credentials_required: 'error.live.credentials',
  source_unavailable: 'error.live.unavailable',
  channel_revision_conflict: 'error.live.previewExpired',
  source_capacity_unavailable: 'error.live.tunersBusy',
  // A picture chosen for a channel's logo that is too large to send.
  image_too_large: 'server.channels.logoTooLarge',
  // Option 2: a returned Portico Account sign-in for another tab, an old one, or one already used.
  return_not_this_tab: 'accounts.signIn.returnNotThisTab',
  // Playback that ended before a control sent to it arrived (the owner's Pause, a remote's Stop).
  session_ended: 'error.sessionEnded',
};
/** Codes whose sentence says what to do instead, so the notice offers no Try again. */
const noActionCodes = new Set(['too-many-to-add', 'home_views_full', 'sync_pending', 'comic_archive_unsupported', 'local_metadata_only', 'credential_limit', 'access_tokens_off', 'webhook_limit', 'session_ended', 'image_too_large', 'reading_progress_pending', 'factor_setup_required', 'artwork_cap_unreachable', 'unsupported_artwork']);
/** The log keeps an error's code only when it is one this client already knows (its own tables, plus the busy code the
 * server lane names): a code is whatever a server or library sends, and a lower-case name, PIN or invitation code can look
 * like one. Anything else is logged as `other`, beside its status and category. */
const loggedCodes = new Set<string>(['server_busy']);
const loggedCode = (code: string): string | undefined => !code ? undefined
  : Object.hasOwn(exact, code) || Object.hasOwn(codeBodies, code) || noActionCodes.has(code) || loggedCodes.has(code) ? code : 'other';
registerKnownErrorCodes([...Object.keys(exact), ...Object.keys(codeBodies), ...noActionCodes, ...loggedCodes]);

export function presentError(error: unknown, context: ErrorContext = 'generic', options: PresentOptions = {}): PresentedError {
  const i18n = options.i18n ?? defaultI18n;
  const f = factsOf(error);
  const operation = options.operation ?? 'load';
  const title = i18n.t(`error.title.${operation}` as MessageId, {subject: context});
  const category = categorize(f, options.deviceOnline);
  const label = (action: ErrorAction) => (actionLabelIds[action] ? i18n.t(actionLabelIds[action]!) : undefined);
  if (category === 'cancelled') return Object.freeze({category, title, body: '', action: 'none', messageId: 'error.cancelled', silent: true, code: f.code || undefined});
  if (f.code === 'transport_unavailable') return Object.freeze({category: 'unavailable', title, body: i18n.t('error.transportUnavailable'), action: 'none', messageId: 'error.transportUnavailable', silent: false, code: f.code});
  // A chosen picture's refusal is already a plain answer from the selected server.
  // Keep only these known code/status pairs; arbitrary diagnostic messages stay hidden.
  const pictureRefusal = f.code === 'body_too_large' && f.status === 413 || f.code === 'unsupported_media_type' && f.status === 415
    || f.code === 'managed_by_portico_account' && f.status === 409;
  const reason = (error as {message?: unknown} | null)?.message;
  if ((context === 'profiles' || context === 'server-console') && pictureRefusal && typeof reason === 'string' && reason.length > 0 && reason.length <= 500 && !/[\x00-\x1f\x7f]/.test(reason)) {
    return Object.freeze({category: 'invalid-input', title, body: reason, action: 'none', messageId: '', silent: false, code: f.code});
  }
  if (context === 'playback') {
    // Playback keeps its own reviewed mapping (codes → copy, allowlisted safe server strings).
    const body = playbackUserMessage(error);
    appLogShownError({context, operation, category: 'playback', errorCode: loggedCode(f.code), status: f.status});
    return Object.freeze({category: 'playback', title, body, action: 'try-again', actionLabel: label('try-again'), messageId: 'error.playback', silent: false, code: f.code || undefined});
  }
  const base = category === 'unknown' || category === 'playback' ? unknownBody : bodies[category];
  let messageId: MessageId = codeBodies[f.code] ?? base.id;
  let action: ErrorAction = base.action;
  let values: Record<string, number> | undefined;
  const account = (options.service ?? (ACCOUNT_CONTEXTS.has(context) ? 'portico-account' : 'server')) === 'portico-account';
  if (account && accountBodies[category]) messageId = accountBodies[category]!;
  if (category === 'rate-limited' && f.retryAfterSeconds) { messageId = 'error.rateLimitedSeconds'; values = {seconds: f.retryAfterSeconds}; }
  if ((f.code === 'profile_pin_invalid' || f.code === 'profile_pin_locked') && f.retryAfterSeconds) {
    messageId = 'accounts.profiles.pinLocked'; values = {seconds: f.retryAfterSeconds};
  }
  if (f.code === 'too-many-to-add' || f.code === 'home_views_full') values = {count: typeof (error as {limit?: unknown})?.limit === 'number' ? (error as {limit: number}).limit : f.code === 'home_views_full' ? 20 : 500};
  if (options.retrying && (category === 'unreachable' || category === 'offline' || category === 'timeout' || category === 'busy')) {
    messageId = category === 'offline' ? 'error.offlineRetrying' : account ? 'error.account.unreachableRetrying' : 'error.unreachableRetrying';
    action = 'automatic';
  }
  if (operation !== 'load' && category === 'invalid-response') { messageId = 'error.unconfirmedChange'; action = 'refresh'; }
  if (noActionCodes.has(f.code)) action = 'none';
  appLogShownError({context, operation, category, errorCode: loggedCode(f.code), status: f.status});
  return Object.freeze({
    category, title, body: i18n.t(messageId, values), action,
    actionLabel: label(action),
    messageId,
    silent: false,
    retryAfterSeconds: f.retryAfterSeconds,
    code: f.code || (f.status ? `http_${f.status}` : undefined),
  });
}

/** Shorthand for an inline notice: the body only (use when the surrounding view already names the task). */
export function errorMessage(error: unknown, context: ErrorContext = 'generic', options?: PresentOptions): string {
  const p = presentError(error, context, options);
  return p.silent ? '' : p.body;
}
