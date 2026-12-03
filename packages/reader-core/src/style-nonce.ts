const PLACEHOLDERS = new Set(['__PORTICO_STYLE_NONCE__', '__TAURI_STYLE_NONCE__']);

function validNonce(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && !PLACEHOLDERS.has(trimmed) ? trimmed : undefined;
}

/** Reads the app document's CSP style nonce, ignoring empty strings and unreplaced build
 * placeholders. Checks `<meta name="portico-style-nonce">` first, then falls back to any
 * nonce-stamped `<style nonce="...">` element (as injected at runtime by Tauri). */
export function styleNonce(doc: Pick<Document, 'querySelector'> | undefined = globalThis.document): string | undefined {
  const meta = validNonce(doc?.querySelector?.<HTMLMetaElement>('meta[name="portico-style-nonce"]')?.content);
  if (meta) return meta;
  const style = doc?.querySelector?.<HTMLStyleElement>('style[nonce]');
  return validNonce(style?.nonce) ?? validNonce(style?.getAttribute?.('nonce'));
}

/** Creates a `<style>` element in `target` carrying the CSP nonce from `app` (defaulting to `target`). */
export function createNonceStyle(target: Document, css: string, app: Pick<Document, 'querySelector'> = target): HTMLStyleElement {
  const style = target.createElement('style');
  const nonce = styleNonce(app);
  if (nonce) style.nonce = nonce;
  style.textContent = css;
  return style;
}
