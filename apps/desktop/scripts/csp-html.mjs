// Rewrites the built web index.html for Tauri's CSP nonce injection: the inline <style>
// element's nonce attribute becomes __TAURI_STYLE_NONCE__ so Tauri injects its runtime nonce
// there (which reader-core's styleNonce() reads), while leaving <meta name="portico-style-nonce">
// untouched so app-main.tsx does not adopt a literal placeholder as __webpack_nonce__.
const STYLE_NONCE_ATTR = /(<style\b[^>]*\bnonce=["'])__PORTICO_STYLE_NONCE__(["'])/g;

export function rewriteDesktopIndexHtml(html) {
  return html.replace(STYLE_NONCE_ATTR, '$1__TAURI_STYLE_NONCE__$2');
}
