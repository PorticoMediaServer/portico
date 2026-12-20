/** Where the gallery's reference artwork is served locally (override via PORTICO_DEV_ART_ORIGIN; defaults to http://127.0.0.1:8787).
 * Android devices reach the host via `adb reverse tcp:8787 tcp:8787`. Development builds only. */
const configuredOrigin = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process?.env?.PORTICO_DEV_ART_ORIGIN;
export const referenceOrigin = configuredOrigin && configuredOrigin.trim() ? configuredOrigin.trim().replace(/\/+$/, '') : 'http://127.0.0.1:8787';
