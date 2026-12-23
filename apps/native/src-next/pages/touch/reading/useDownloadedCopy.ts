import {useEffect, useMemo, useState} from 'react';
import {createNativeDownloadsDevice} from '../../../screens/downloads/device';
import type {ReaderPageProps} from '../../shared/reading/useReaderSession';

type Target = ReaderPageProps['target'];

/** A book opened from its page reads through the server. When that server can't be reached and this device holds the same
 * version downloaded, the reader opens the downloaded copy instead of failing: `use` starts the search after such a failure,
 * `searching` holds the loading picture meanwhile, and `target` then names the copy. */
export function useDownloadedCopy(context: ReaderPageProps['context'], target: Target) {
  const [found, setFound] = useState<Readonly<{target: Target; downloadId?: string}>>(), [wanted, use] = useState<Target>();
  useEffect(() => {
    if (wanted !== target || target.downloadId) return;
    let live = true, lease: ReturnType<typeof createNativeDownloadsDevice> | undefined;
    const settle = (downloadId?: string) => {if (live) setFound({target, downloadId});};
    void (async () => {
      lease = createNativeDownloadsDevice(context, undefined, {readOnly: true});
      const {device} = lease;
      await device.open();
      if (!live) return;
      settle(device.getSnapshot().entries.find(entry => entry.itemId === target.itemId && (entry.kind === 'ebook' || entry.kind === 'comic')
        && device.playabilityReason(entry) === null && device.publicationSource?.(entry).sourceId === target.sourceId)?.id);
    // The server's failure is already the page's answer; a download list that can't be read adds nothing to it.
    })().catch(() => settle()).finally(() => lease?.dispose());
    return () => {live = false;};
  }, [context, target, wanted]);
  const downloadId = found?.target === target ? found.downloadId : undefined;
  return {use, searching: wanted === target && found?.target !== target,
    target: useMemo(() => downloadId === undefined ? target : {...target, downloadId}, [downloadId, target])};
}
