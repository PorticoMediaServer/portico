/**
 * The server's change feed (`GET /v1/events`) read into the events the app already acts on.
 *
 * The server says "this changed, read it again" and never carries the data: a `change` names a
 * topic, what happened and where. `ready` only says where the feed starts, and `resync` means
 * "read again everything you show". Every event has an id, which is the place to reconnect from.
 * A topic or event this app does not know moves the place on and changes nothing.
 */
import type {ServerEvent} from './playback-v1/types.ts';

type Frame = Readonly<{id?: string; event?: string; data: string}>;
/** The data of a `change`: what to read again. The feed is a stream, so the generated route table has no shape for it. */
type Change = Readonly<{topic?: unknown; op?: unknown; id?: unknown; libraryId?: unknown}>;

/**
 * Every topic the server puts on a `change`, and the event types it becomes in the app. This is the
 * whole vocabulary of the feed: a listener for a type that is not here never hears anything, so a
 * feature with no topic of its own listens to the one that covers it (`activity` for scans, tasks
 * and streams on the owner's devices, `playback` for the account's own sessions).
 */
export const serverTopicEvents = Object.freeze({
  /** Someone's own state on a title: watched, favourite, My List, rating, or where they stopped. */
  state: ['progress.changed', 'personal.changed'],
  item: ['library.changed'],
  library: ['libraries.changed', 'library.changed'],
  /** A profile's access changed (a library taken away, a rating limit set). */
  access: ['access.changed'],
  /** The profile's own settings changed, on this device or another. */
  preferences: ['settings.changed'],
  /** An entry was removed from the profile's History, or it was cleared. */
  history: ['playback.history'],
  /** A notice came, or one was read or archived on another device. */
  notice: ['notification.changed'],
  /** A request to one of the account's devices was made or answered. The id is the request. */
  receiver: ['receiver.changed'],
  /** One of the account's devices started, paused, resumed or stopped playing, or was sent a command. The id is the session. */
  playback: ['playback.changed'],
  /** A Watch Together group this profile is in changed or ended. The id is the group. */
  group: ['group.changed'],
  person: ['person.changed'],
  /** A playlist or collection this profile can read was made, edited or deleted. The id is the list, except for a deleted one. */
  list: ['list.changed'],
  /** A stream, a scan or a task started, changed state or ended. Sent to the owner's devices only. */
  activity: ['admin.sessions'],
} as const);
export type ServerTopic = keyof typeof serverTopicEvents;
/** An event type the feed can deliver. */
export type ServerEventType = (typeof serverTopicEvents)[ServerTopic][number];

const isTopic = (value: unknown): value is ServerTopic => typeof value === 'string' && Object.hasOwn(serverTopicEvents, value);
const only = <T extends ServerTopic>(topic: T): (typeof serverTopicEvents)[T][0] => serverTopicEvents[topic][0];

/** A profile's access changed: everything read for it is thrown away. */
export const accessChangedEvent = only('access');
/** Event types features name when they listen, checked against the vocabulary above. */
export const receiverChangedEvent = only('receiver');
export const playbackChangedEvent = only('playback');
export const activityChangedEvent = only('activity');
export const historyChangedEvent = only('history');
export const listChangedEvent = only('list');

export function serverEventsFrom(frame: Frame): readonly ServerEvent[] {
  const id = frame.id;
  if (!id || id.length > 128) return [];
  if (frame.event === 'resync') return [{id, type: 'stream.resync'}];
  if (frame.event !== 'change') return [{id, type: 'stream.' + (frame.event || 'message')}];
  let change: Change;
  try { change = JSON.parse(frame.data) as Change; } catch { return [{id, type: 'stream.unread'}]; }
  if (!change || typeof change !== 'object' || !isTopic(change.topic)) return [{id, type: 'stream.unknown'}];
  const topic = change.topic, subject = typeof change.id === 'string' && change.id ? change.id : undefined;
  const library = typeof change.libraryId === 'string' && change.libraryId ? {kind: 'library', id: change.libraryId} : undefined;
  const one = (resource?: ServerEvent['resource']): ServerEvent[] => [{id, type: only(topic), ...(resource ? {resource} : {})}];
  // Two things can move with one change. The last carries the feed's own id, so that is where the feed stands afterwards.
  const both = (types: readonly [ServerEventType, ServerEventType], fields: Pick<ServerEvent, 'resource' | 'data'>): ServerEvent[] =>
    [{id: id + ':' + types[0], type: types[0], ...fields}, {id, type: types[1], ...fields}];
  switch (topic) {
    // The title is named, so only what shows it (or something above it) is read again.
    case 'state': return library ? both(serverTopicEvents.state, {resource: library, ...(subject ? {data: {titles: [subject]}} : {})}) : [{id, type: 'stream.resync'}];
    case 'item': return library ? one(library) : [{id, type: 'stream.resync'}];
    case 'library': return library && change.op === 'updated' ? both(serverTopicEvents.library, {resource: library}) : one({kind: 'libraries', id: 'directory'});
    case 'preferences': return one({kind: 'settings', id: 'preferences'});
    case 'access': case 'history': case 'notice': case 'activity': return one();
    default: return one(subject ? {kind: topic, id: subject} : undefined);
  }
}
