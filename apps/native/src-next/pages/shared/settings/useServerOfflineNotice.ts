import type {NativeShellBootstrapContext} from '../../../shell/bootstrap';
import type {NativeShellRuntime} from '../../../shell/runtime';
import type {NativeScreenLifetime} from '../../../screens/settings-live/lifetime';

const noop = () => {};

/**
 * Portico Services (hosted-next) retired `/v1/account/notification-preferences` and the account
 * notification feed; keep the hook returning hidden without making 404 requests.
 */
export function useServerOfflineNotice(_input: {context: NativeShellBootstrapContext; runtime: NativeShellRuntime; lifetime: NativeScreenLifetime}) {
  return {shown: false, value: false, busy: false, error: undefined as unknown, choose: noop as (next: boolean) => void, clearError: noop};
}
