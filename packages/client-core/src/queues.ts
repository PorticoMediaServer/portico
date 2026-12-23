/** The headless player core owns the queue's shape and its rules; what follows is client-core's own. */
export * from '../../player-core/src/queues.ts';
import type {QueueSnapshot} from '../../player-core/src/queues.ts';

/** A queue workspace's state: the snapshot and what its last edit did. */
export type QueueState = Readonly<{queue: QueueSnapshot | null; phase: 'idle'|'loading'|'ready'|'sending'|'retry-required'|'conflict'|'fenced'|'expired'|'error'|'denied'; error: string|null}>;
