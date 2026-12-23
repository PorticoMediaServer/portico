const ownerRefusalCodes = new Set(['forbidden', 'not_permitted', 'owner_required']);
/** Why a Settings error ends the viewer's ability to keep using this page (`pin` for a management PIN prompt,
 * `authority` for signed-out or lost role). Non-fatal row/mutation errors (e.g. `factor_setup_required`, conflicts, 5xx)
 * return `undefined` so they stay inline and the page remains usable. */
export function settingsFatalReason(error: unknown): 'pin' | 'authority' | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const {status, code} = error as {status?: unknown; code?: unknown};
  if (code === 'profile_pin_manage') return 'pin';
  if (status === 401) return 'authority';
  if (typeof code !== 'string') return status === 403 ? 'authority' : undefined;
  return ownerRefusalCodes.has(code) || status === 403 && code === 'unauthorized' ? 'authority' : undefined;
}
export function isFatalSettingsError(error: unknown): boolean {
  return settingsFatalReason(error) !== undefined;
}
