import {useEffect, useSyncExternalStore} from 'react';
import type {ShellPlaybackBinding} from './Playback';

/** Set once the build's own loader reports a file it could not fetch. */
let missedFile = false;
if (typeof window !== 'undefined') window.addEventListener?.('vite:preloadError', () => { missedFile = true; });

const RELOADED_FROM = 'portico:web:reloaded-from';
const entryOf = (doc: Pick<Document, 'querySelector'>) => doc.querySelector('script[type="module"][src]')?.getAttribute('src') ?? undefined;

/**
 * Whether the server now has a different build from the one this page runs: its files are named by
 * their contents, so the page it hands out names another entry file. A server that does not answer
 * is an outage, which a reload would only turn into the browser's own error page.
 */
export async function appWasUpdated(signal: AbortSignal, ports: Readonly<{fetch: typeof fetch; entry: string | undefined}> = {fetch: globalThis.fetch.bind(globalThis), entry: entryOf(document)}): Promise<boolean> {
  if (!ports.entry) return false;
  try {
    const response = await ports.fetch('/', {signal, cache: 'no-store', headers: {Accept: 'text/html'}});
    if (!response.ok) return false;
    const page = await response.text();
    return /<script\b[^>]*type="module"/.test(page) && !page.includes(ports.entry);
  } catch { return false; }
}

/** One reload for each build left behind, so a cache that keeps answering with the old page can't loop. */
function reloadOnce(): void {
  const entry = entryOf(document);
  try {
    if (!entry || sessionStorage.getItem(RELOADED_FROM) === entry) return;
    sessionStorage.setItem(RELOADED_FROM, entry);
  } catch { return; }
  location.reload();
}

const nothing = () => () => {};
/** For a page that could not be shown: when that is because the app was upgraded, loads the new
 * build in place, once nothing is playing. */
export function useReloadAfterUpdate(playback: Pick<ShellPlaybackBinding, 'runtime'> | undefined): void {
  const runtime = playback?.runtime;
  const playing = useSyncExternalStore(runtime?.subscribe ?? nothing, () => runtime?.getSnapshot().presentation?.playing === true, () => false);
  useEffect(() => {
    if (!missedFile || playing) return;
    const life = new AbortController();
    void appWasUpdated(life.signal).then(updated => { if (updated && !life.signal.aborted) reloadOnce(); });
    return () => life.abort();
  }, [playing]);
}
