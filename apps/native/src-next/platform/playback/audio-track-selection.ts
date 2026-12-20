import type {PlaybackOptions, Session} from '../../../../../packages/client-core/src/playback-v1/types';

export type AudioTrackBinding = Readonly<{intentId: number; sessionId: string; generation: number}>;
export type NativeAudioTrackMetadata = Readonly<{
  audioOrdinal?: number;
  audioCount?: number;
  language?: string;
  codec?: string;
  channels?: number;
}>;
export type NativeAudioTrackCommand = Readonly<{
  binding: AudioTrackBinding;
  revision: number;
  streamIndex: number;
  audioOrdinal?: number;
  audioCount?: number;
  language?: string;
  codec?: string;
  channels?: number;
}>;
export type NativeAudioTrackStatus = Readonly<{command: NativeAudioTrackCommand; state: 'pending' | 'applied' | 'failed'}>;

/** V1 audio IDs name absolute demuxer stream indices ("0", "1", ... on server-next, or legacy "a0", "a1", ...),
 * not audio-list ordinals. Decode the accepted presentation immediately; an optional catalogue must agree.
 * The engine still verifies a unique actual stream and acknowledges its selection. */
export function directAudioStreamIndex(engine: string, session: Session | undefined, options: PlaybackOptions | undefined): number | undefined {
  if ((engine !== 'mpv' && engine !== 'native') || session?.kind !== 'vod' || session.role !== 'local' || session.presentation.mode !== 'direct') return;
  const id = session.presentation.audioTrackId;
  const match = id ? /^a?(0|[1-9]\d{0,4})$/.exec(id) : null;
  if (!match) return;
  if (options) {
    if (options.itemId !== session.itemId) return;
    const versions = options.versions.filter(version => version.id === session.versionId);
    if (versions.length !== 1 || versions[0]!.audio.filter(track => track.id === id).length !== 1) return;
  }
  const index = Number(match[1]);
  return index <= 65535 ? index : undefined;
}

/** Audio-ordinal and expected stream metadata for Media3 track verification, sourced from options.versions. */
export function directAudioTrackMetadata(session: Session | undefined, options: PlaybackOptions | undefined): NativeAudioTrackMetadata | undefined {
  if (session?.kind !== 'vod' || session.role !== 'local' || session.presentation.mode !== 'direct' || !options || options.itemId !== session.itemId) return;
  const id = session.presentation.audioTrackId;
  if (!id) return;
  const versions = options.versions.filter(version => version.id === session.versionId);
  if (versions.length !== 1) return;
  const audio = versions[0]!.audio;
  let audioOrdinal = -1;
  for (let i = 0; i < audio.length; i++) {
    if (audio[i]!.id === id) {
      if (audioOrdinal !== -1) return;
      audioOrdinal = i;
    }
  }
  if (audioOrdinal < 0) return;
  const track = audio[audioOrdinal]!;
  const language = typeof track.language === 'string' && track.language.trim() ? track.language.trim() : undefined;
  const codec = typeof track.codec === 'string' && track.codec.trim() ? track.codec.trim() : undefined;
  const channels = typeof track.channels === 'number' && Number.isSafeInteger(track.channels) && track.channels > 0 ? track.channels : undefined;
  return Object.freeze({
    audioOrdinal,
    audioCount: audio.length,
    ...(language !== undefined ? {language} : {}),
    ...(codec !== undefined ? {codec} : {}),
    ...(channels !== undefined ? {channels} : {}),
  });
}

const sameBinding = (left: AudioTrackBinding, right: AudioTrackBinding) => left.intentId === right.intentId
  && left.sessionId === right.sessionId && left.generation === right.generation;

const sameMetadata = (left: NativeAudioTrackCommand, right: NativeAudioTrackMetadata | undefined) =>
  left.audioOrdinal === right?.audioOrdinal
  && left.audioCount === right?.audioCount
  && left.language === right?.language
  && left.codec === right?.codec
  && left.channels === right?.channels;

/** Requested and applied tracks stay distinct until the current native engine acknowledges. */
export class NativeAudioTrackSelection {
  private revision = 0;
  private status?: NativeAudioTrackStatus;
  getSnapshot(): NativeAudioTrackStatus | undefined { return this.status; }
  select(binding: AudioTrackBinding, streamIndex: number | undefined, metadata?: NativeAudioTrackMetadata): NativeAudioTrackCommand | null {
    if (streamIndex === undefined) {this.clear(); return null;}
    if (!Number.isSafeInteger(streamIndex) || streamIndex < 0 || streamIndex > 65535) throw new Error('Invalid audio track.');
    const previous = this.status?.command;
    if (previous && sameBinding(previous.binding, binding) && previous.streamIndex === streamIndex && sameMetadata(previous, metadata)) return previous;
    const command: NativeAudioTrackCommand = Object.freeze({
      binding: Object.freeze({...binding}),
      revision: ++this.revision,
      streamIndex,
      ...(metadata?.audioOrdinal !== undefined ? {audioOrdinal: metadata.audioOrdinal} : {}),
      ...(metadata?.audioCount !== undefined ? {audioCount: metadata.audioCount} : {}),
      ...(metadata?.language !== undefined ? {language: metadata.language} : {}),
      ...(metadata?.codec !== undefined ? {codec: metadata.codec} : {}),
      ...(metadata?.channels !== undefined ? {channels: metadata.channels} : {}),
    });
    this.status = Object.freeze({command, state: 'pending'});
    return command;
  }
  accept(fact: Readonly<{type?: unknown; binding?: AudioTrackBinding; audioTrackRevision?: unknown; streamIndex?: unknown}>): boolean {
    const command = this.status?.command;
    if (!command || !fact.binding || !sameBinding(command.binding, fact.binding) || fact.audioTrackRevision !== command.revision
      || fact.streamIndex !== command.streamIndex || fact.type !== 'audioTrackApplied' && fact.type !== 'audioTrackFailed') return false;
    this.status = Object.freeze({command, state: fact.type === 'audioTrackApplied' ? 'applied' : 'failed'});
    return true;
  }
  clear(): void { this.status = undefined; }
}
