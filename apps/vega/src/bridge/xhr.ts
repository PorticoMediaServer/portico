/**
 * Safe, idempotent XMLHttpRequest teardown for Kepler's libcurl-backed XHR.
 *
 * Calling `xhr.abort()` more than once on the same handle, re-entrantly from
 * `onabort`, or after the request has already reached `DONE` (`readyState === 4`)
 * can race Kepler's native `CurlMainLoop` teardown and trigger a `libcurl` SIGABRT.
 */
const abortedXhrs = new WeakSet<XMLHttpRequest>();

export function detachXhr(xhr: XMLHttpRequest | undefined): void {
  if (!xhr) return;
  xhr.onreadystatechange = null;
  xhr.onprogress = null;
  xhr.onload = null;
  xhr.onerror = null;
  xhr.ontimeout = null;
  xhr.onabort = null;
}

export function markXhrAborted(xhr: XMLHttpRequest | undefined): void {
  if (xhr) abortedXhrs.add(xhr);
}

/**
 * Detaches all handlers and aborts an in-flight XHR at most once.
 * Skips calling `xhr.abort()` once `readyState === 4` (DONE) or if the handle
 * has already been aborted.
 */
export function safeAbortXhr(xhr: XMLHttpRequest | undefined): boolean {
  if (!xhr) return false;
  detachXhr(xhr);
  if (abortedXhrs.has(xhr)) return false;
  abortedXhrs.add(xhr);
  if (xhr.readyState === 4) return false;
  try {
    xhr.abort();
    return true;
  } catch {
    return false;
  }
}
