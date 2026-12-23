import {parseSegmentMarkers as parseMarkers, type SegmentMarker} from '../../player-core/src/segment-markers.ts';
import {wireDurations} from './wire-units.ts';
import {unreadableServerResponse} from './server-messages.ts';

/** Server-decided segment markers. The headless player core owns their shape and rules; this is the
 * wire's side of it: milliseconds become seconds, and an answer that breaks the rules is said as one
 * this app could not read. The server owns skip safety; a client never infers it from confidence,
 * provenance or approval, because it is not sent any. */
export type {SegmentMarker, SegmentMarkerKind} from '../../player-core/src/segment-markers.ts';
export type SegmentMarkerSet = Readonly<{sourceId: string; revision: string; markers: readonly SegmentMarker[]}>;

const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(v);
function fail(): never {throw new Error(unreadableServerResponse);}

/** Markers arrive in start order, within the item clock, at most one per id. A marker outside the
 * item's duration is a clock disagreement, not a late segment. An unknown duration checks nothing. */
export function parseSegmentMarkers(raw: unknown, duration?: number): readonly SegmentMarker[] {
  if (!Array.isArray(raw) || raw.length > 512) fail();
  const markers = raw.map(value => wireDurations(value, {startSeconds: 'startMs', endSeconds: 'endMs'}));
  try {return parseMarkers(markers, duration !== undefined && Number.isFinite(duration) && duration > 0 && duration <= 1e9 ? duration : undefined);}
  catch {return fail();}
}
/** A marker set is fenced to the source it was measured on. A set for a source the player is not
 * playing is refused rather than silently applied. */
export function parseSegmentMarkerSet(raw: unknown, expectedSourceId?: string, duration?: number): SegmentMarkerSet {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail();
  const set = raw as Record<string, unknown>;
  if (Object.keys(set).some(key => key !== 'sourceId' && key !== 'revision' && key !== 'markers')) fail();
  if (!id(set.sourceId) || !id(set.revision) || expectedSourceId !== undefined && set.sourceId !== expectedSourceId) fail();
  return Object.freeze({sourceId: set.sourceId, revision: set.revision, markers: parseSegmentMarkers(set.markers, duration)});
}
/** The only marker question a client may ask itself: may this segment be skipped without the viewer
 * asking for it? */
export const canSkipAutomatically = (marker: SegmentMarker): boolean => marker.automaticSafe;
