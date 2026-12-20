/** Origin serving local gallery reference artwork (override via VITE_DEV_ART_ORIGIN; defaults to http://127.0.0.1:8787). */
const configured = (import.meta as {env?: Record<string, string | undefined>}).env?.VITE_DEV_ART_ORIGIN;
export const devArtOrigin = configured && configured.trim() ? configured.trim().replace(/\/+$/, '') : 'http://127.0.0.1:8787';
