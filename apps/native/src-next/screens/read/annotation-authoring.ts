/** Feature gate for the offline annotation authoring path (P1-READ-OFFLINE-ANNOTATION-SYNC).
 *
 * Enabled: the reader uses the canonical server annotation port when online (queuing
 * transport failures in the private journal) and the offline authoring port for downloaded
 * publication leases, merging queued operations cleanly on reconnect. */
export const NATIVE_OFFLINE_ANNOTATION_AUTHORING = true;
