/** The sole native player engine on Apple (AVPlayer) and Android (Media3 / ExoPlayer). */
export type EngineKind = 'native';

/**
 * What the native engine supports, as its module reports it (`features`, ENGINE-CONTRACT.md).
 * Absent (an older native build): the native engine's baseline abilities.
 */
export type EngineFeatures = Readonly<{
  pictureInPicture: boolean;
  airPlayVideo: boolean;
  liveChannels: boolean;
  musicSessions: boolean;
  /** A direct-played file's audio track is switched inside the engine, without a new session. */
  audioTrackSwitching: boolean;
  /** Subtitle kinds the engine draws itself: text, ass, pgs, vobsub, dvb. */
  subtitleRendering: readonly string[];
  chapters: boolean;
}>;

export const nativeEngineFeatures: EngineFeatures = Object.freeze({
  pictureInPicture: true,
  airPlayVideo: true,
  liveChannels: true,
  musicSessions: true,
  audioTrackSwitching: false,
  subtitleRendering: Object.freeze(['text']),
  chapters: false,
});

export function parseEngineFeatures(value: unknown, fallback: EngineFeatures = nativeEngineFeatures): EngineFeatures {
  if (!value || typeof value !== 'object') return fallback;
  const v = value as Record<string, unknown>;
  const flag = (key: keyof EngineFeatures) => (typeof v[key] === 'boolean' ? (v[key] as boolean) : (fallback[key] as boolean));
  const kinds = Array.isArray(v.subtitleRendering)
    ? v.subtitleRendering.filter((k): k is string => typeof k === 'string' && ['text', 'ass', 'pgs', 'vobsub', 'dvb'].includes(k))
    : fallback.subtitleRendering;
  return Object.freeze({
    pictureInPicture: flag('pictureInPicture'),
    airPlayVideo: flag('airPlayVideo'),
    liveChannels: flag('liveChannels'),
    musicSessions: flag('musicSessions'),
    audioTrackSwitching: flag('audioTrackSwitching'),
    subtitleRendering: Object.freeze([...kinds]),
    chapters: flag('chapters'),
  });
}
