import {withMpvEngine, type CapabilityDocument, type ClientAudioPassthrough} from '../../../packages/client-core/src/client-profile.ts';
import type {PlayerEvent, PlayerObservation, PlayerSource, PlayerState} from '../../../packages/client-core/src/playback-v1/port.ts';
import {repeat, type Repeating} from '../../../packages/client-core/src/timer.ts';
import type {WebPlayerNotice} from '../../../web/src/platform/playback/web-media-player.ts';
import type {PlaybackMediaPort} from '../../../web/src/platform/playback/web-playback.ts';

export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Reading = Readonly<{state: PlayerState | 'idle'; positionMs: number; durationMs: number; rate: number; volume: number; muted: boolean}>;

export type DesktopMpvOptions = Readonly<{
  passthrough?: boolean;
  passthroughCodecs?: readonly string[];
  audioExclusive?: boolean;
}>;

const DEFAULT_PASSTHROUGH_CODECS = ['ac3', 'eac3', 'dts', 'dts-hd', 'truehd'] as const;

function desktopPassthroughEntries(codecs: readonly string[]): ClientAudioPassthrough[] {
  const wanted = new Set(codecs.map(c => c.trim().toLowerCase()));
  const entries: ClientAudioPassthrough[] = [];
  if (wanted.has('ac3')) {
    entries.push({codec: 'ac3', maxChannels: 6, evidence: 'declared'});
  }
  if (wanted.has('eac3')) {
    entries.push({codec: 'eac3', maxChannels: 8, variants: ['eac3', 'eac3_joc'], objectAudio: ['atmos'], evidence: 'declared'});
  }
  if (wanted.has('dts-hd')) {
    entries.push({codec: 'dts', maxChannels: 8, variants: ['dts_core', 'dts_hd_hra', 'dts_hd_ma', 'dtsx'], objectAudio: ['dtsx'], evidence: 'declared'});
  } else if (wanted.has('dts')) {
    entries.push({codec: 'dts', maxChannels: 8, variants: ['dts_core'], evidence: 'declared'});
  }
  if (wanted.has('truehd')) {
    entries.push({codec: 'truehd', maxChannels: 8, variants: ['truehd', 'truehd_atmos'], objectAudio: ['atmos'], evidence: 'declared'});
  }
  return entries;
}

/** The page's own player plus mpv (src-tauri/src/mpv.rs). Desktop CPUs decode 4K in software;
 * mpv draws HDR/Dolby Vision (via gpu-next/libplacebo) and every subtitle kind, picks a file's own
 * tracks, and supports S/PDIF/HDMI bitstream passthrough & exclusive hi-res output when configured. */
export function withDesktopMpv(document: CapabilityDocument, options: DesktopMpvOptions = {}): CapabilityDocument {
  const built = withMpvEngine(
    {...document, client: {...document.client, form: 'desktop', app: document.client.app || 'Portico Desktop'}},
    {softwareMaxHeight: 2160, dolbyVisionProfiles: [5, 7, 8], ...(options.passthrough ? {passthrough: true} : {})},
  );
  if (!options.passthrough || !built.engines.mpv) return built;
  const codecs = options.passthroughCodecs?.length ? options.passthroughCodecs : DEFAULT_PASSTHROUGH_CODECS;
  const audioPassthrough = desktopPassthroughEntries(codecs);
  if (audioPassthrough.length === 0) return built;
  return {
    ...built,
    engines: {
      ...built.engines,
      mpv: {
        ...built.engines.mpv,
        audioPassthrough,
      },
    },
  };
}

/**
 * The second player (web `EngineSwitch`): mpv in its own window, followed by reading its state
 * twice a second while a presentation is loaded. Closing mpv's window reads as paused; Play opens
 * it again where it was. Unsolicited pause/play/seek/EOF/window-close events are relayed up so
 * the web player controls stay in sync with mpv's own window.
 */
export class MpvPlayer implements PlaybackMediaPort {
  private source?: PlayerSource;
  private reading: PlayerObservation = {generation: 0, state: 'idle', positionMs: 0, rate: 1, volume: 1, muted: false};
  private following?: Repeating;
  private seekingTo?: number;
  private seekingSetAt?: number;
  /** The file's own tracks still to pick for the loaded presentation, once mpv has opened it. */
  private pendingTracks?: PlayerSource['fileTracks'];
  /** What this port last commanded (`play` / `pause` / `load`), to detect unsolicited changes in mpv's window. */
  private commandedState?: 'playing' | 'paused';
  /** True once the current load has left the initial `loading` phase. */
  private settledPlayback = false;
  private lastPollAt?: number;
  private desiredVolume?: number;
  private desiredMuted?: boolean;
  private desiredAudioPassthrough?: boolean;
  private desiredAudioExclusive?: boolean;
  private activeSidecarUrl?: string | null;
  private readonly listeners = new Set<(event: PlayerEvent) => void>();
  private readonly noticeListeners = new Set<(notice: WebPlayerNotice) => void>();
  loaded = 0;
  settling = false;

  constructor(
    private readonly invoke: Invoke,
    private readonly resolveUrl: (path: string) => string,
    private readonly currentTitle?: () => string | undefined,
    options?: DesktopMpvOptions,
  ) {
    if (options?.passthrough !== undefined) this.desiredAudioPassthrough = options.passthrough;
    if (options?.audioExclusive !== undefined) this.desiredAudioExclusive = options.audioExclusive;
  }

  private emit(event: PlayerEvent) { for (const listener of [...this.listeners]) listener(event); }
  private notice(notice: WebPlayerNotice) { for (const listener of [...this.noticeListeners]) listener(notice); }
  private fail(error: unknown) {
    this.settling = false;
    this.reading = {...this.reading, state: 'error'};
    this.emit({type: 'error', observation: this.reading, code: 'engine_failure', detail: String(error)});
  }
  private send(action: string, value = 0) {
    const source = this.source;
    void this.invoke('mpv_command', {action, value}).catch(error => {
      if (source && this.source === source) this.fail(error);
    });
  }

  load(source: PlayerSource): void {
    this.pendingTracks = source.fileTracks && Object.keys(source.fileTracks).length ? source.fileTracks : undefined;
    this.source = source;
    this.seekingTo = undefined;
    this.seekingSetAt = undefined;
    this.activeSidecarUrl = undefined;
    this.commandedState = source.autoplay ? 'playing' : 'paused';
    this.settledPlayback = false;
    this.lastPollAt = undefined;
    this.reading = {
      generation: source.generation,
      state: 'loading',
      positionMs: source.startPositionMs,
      rate: 1,
      volume: this.desiredVolume ?? this.reading.volume ?? 1,
      muted: this.desiredMuted ?? this.reading.muted ?? false,
    };
    this.settling = true;
    const title = this.currentTitle?.()?.trim();
    const args: Record<string, unknown> = {
      url: this.resolveUrl(source.url),
      startMs: source.startPositionMs,
      autoplay: source.autoplay,
      ...(title ? {title} : {}),
    };
    void this.invoke('mpv_load', args).then(() => {
      if (this.source !== source) return;
      this.loaded = source.generation;
      this.settling = false;
      if (this.desiredVolume !== undefined) {
        this.send('volume', this.desiredVolume * 100);
      }
      if (this.desiredMuted !== undefined) {
        this.send('mute', this.desiredMuted ? 1 : 0);
      }
      if (this.desiredAudioPassthrough !== undefined) {
        this.send('audio-spdif', this.desiredAudioPassthrough ? 1 : 0);
      }
      if (this.desiredAudioExclusive !== undefined) {
        this.send('audio-exclusive', this.desiredAudioExclusive ? 1 : 0);
      }
      // A reading half a second after the last one answered, never two at once.
      this.following ??= repeat(() => this.poll(), {everyMs: 500, immediate: false, backoff: {baseMs: 500, maxMs: 2000, jitter: 'none'}});
    }, error => { if (this.source === source) this.fail(error); });
  }

  private async poll() {
    const source = this.source;
    if (!source) return;
    const now = await this.invoke<Reading>('mpv_observe').catch(() => undefined);
    if (!now || this.source !== source) return;
    const pollTime = Date.now();
    const prev = this.reading;
    const prevPollAt = this.lastPollAt;
    this.lastPollAt = pollTime;

    const windowClosed = now.state === 'idle';
    // A closed window is paused where it was; everything else is mpv's own reading.
    const state: PlayerState = windowClosed ? 'paused' : now.state;
    const positionMs = windowClosed ? prev.positionMs : now.positionMs;
    const volume = windowClosed ? (prev.volume ?? 1) : Math.max(0, Math.min(1, now.volume / 100));
    const muted = windowClosed ? (prev.muted ?? false) : now.muted;
    const changed = state !== prev.state || volume !== prev.volume || muted !== prev.muted;

    this.reading = {generation: source.generation, state, positionMs, rate: now.rate, volume, muted};

    if (this.pendingTracks && now.state !== 'loading' && !windowClosed) {
      const tracks = this.pendingTracks;
      this.pendingTracks = undefined;
      void this.invoke('mpv_tracks', {audio: tracks.audio ?? null, subtitle: tracks.subtitle ?? null}).catch(error => {
        // Degrade gracefully when a requested embedded track index is unavailable instead of killing playback.
        if (String(error).includes('track_unavailable')) return;
        if (this.source === source) this.fail(error);
      });
    }

    const wasSettled = this.settledPlayback;
    if (now.state !== 'loading' && !windowClosed) {
      this.settledPlayback = true;
    }

    // Relay unsolicited state changes made inside mpv's own window (Space to pause/play, window close).
    if (state === 'ended') {
      this.commandedState = 'paused';
    } else if (windowClosed && wasSettled && this.commandedState === 'playing') {
      this.commandedState = 'paused';
      this.notice({type: 'unsolicited', state: 'paused'});
    } else if (wasSettled && !windowClosed && state === 'paused' && this.commandedState === 'playing') {
      this.commandedState = 'paused';
      this.notice({type: 'unsolicited', state: 'paused'});
    } else if (wasSettled && !windowClosed && state === 'playing' && this.commandedState === 'paused') {
      this.commandedState = 'playing';
      this.notice({type: 'unsolicited', state: 'playing'});
    }

    if (this.seekingTo !== undefined && (Math.abs(positionMs - this.seekingTo) < 1500 || (this.seekingSetAt !== undefined && pollTime - this.seekingSetAt > 5000))) {
      this.seekingTo = undefined;
      this.seekingSetAt = undefined;
      this.emit({type: 'seeked', observation: this.reading});
    } else if (this.seekingTo === undefined && wasSettled && !windowClosed && (state === 'playing' || state === 'paused') && (prev.state === 'playing' || prev.state === 'paused')) {
      const elapsedMs = prevPollAt !== undefined ? Math.max(0, pollTime - prevPollAt) : 500;
      const expectedDelta = prev.state === 'playing' ? elapsedMs * (prev.rate || 1) : 0;
      const actualDelta = positionMs - prev.positionMs;
      const drift = Math.abs(actualDelta - expectedDelta);
      const threshold = prev.state === 'paused' ? 1500 : 4000;
      if (drift > threshold) {
        this.emit({type: 'seeked', observation: this.reading});
      }
    }

    this.emit({type: changed ? 'state' : 'time', observation: this.reading});
  }

  play(): void {
    this.commandedState = 'playing';
    // After its window was closed, mpv opens again at the place it stopped.
    if (this.source && this.reading.state === 'paused' && this.loaded) {
      const source = this.source;
      void this.invoke<Reading>('mpv_observe').then(now => {
        if (this.source !== source || this.commandedState !== 'playing') return;
        if (now.state === 'idle') this.load({...source, startPositionMs: this.reading.positionMs, autoplay: true});
        else this.send('play');
      }, error => {
        if (this.source === source) this.fail(error);
      });
      return;
    }
    this.send('play');
  }
  pause(): void {
    this.commandedState = 'paused';
    this.send('pause');
  }
  seek(positionMs: number): void {
    if (!Number.isFinite(positionMs)) return;
    const clamped = Math.max(0, positionMs);
    this.seekingTo = clamped;
    this.seekingSetAt = Date.now();
    this.send('seek', clamped);
  }
  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.send('rate', rate);
  }
  setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this.desiredVolume = clamped;
    this.reading = {...this.reading, volume: clamped};
    if (this.loaded) this.send('volume', clamped * 100);
  }
  setMuted(muted: boolean): void {
    this.desiredMuted = muted;
    this.reading = {...this.reading, muted};
    if (this.loaded) this.send('mute', muted ? 1 : 0);
  }
  setFullscreen(fullscreen: boolean): void {
    if (this.loaded) this.send('fullscreen', fullscreen ? 1 : 0);
  }
  setAudioPassthrough(enabled: boolean): void {
    this.desiredAudioPassthrough = enabled;
    if (this.loaded) this.send('audio-spdif', enabled ? 1 : 0);
  }
  setAudioExclusive(enabled: boolean): void {
    this.desiredAudioExclusive = enabled;
    if (this.loaded) this.send('audio-exclusive', enabled ? 1 : 0);
  }
  selectSidecarSubtitle(trackId: string | null): void {
    const source = this.source;
    const url = trackId === null ? null : source?.subtitles.find(subtitle => subtitle.trackId === trackId)?.url;
    if (url === undefined) return;
    const resolved = url === null ? null : this.resolveUrl(url);
    if (this.activeSidecarUrl === resolved) return;
    this.activeSidecarUrl = resolved;
    void this.invoke('mpv_subtitle', {url: resolved}).catch(error => {
      if (this.source === source) {
        if (this.activeSidecarUrl === resolved) this.activeSidecarUrl = undefined;
        this.fail(error);
      }
    });
  }
  observe(): PlayerObservation { return this.reading; }
  onEvent(listener: (event: PlayerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  onNotice(listener: (notice: WebPlayerNotice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => { this.noticeListeners.delete(listener); };
  }
  unload(): void {
    this.source = undefined;
    this.loaded = 0;
    this.settling = false;
    this.pendingTracks = undefined;
    this.seekingTo = undefined;
    this.seekingSetAt = undefined;
    this.lastPollAt = undefined;
    this.commandedState = undefined;
    this.settledPlayback = false;
    this.activeSidecarUrl = undefined;
    this.following?.stop();
    this.following = undefined;
    void this.invoke('mpv_command', {action: 'stop', value: 0}).catch(() => {});
  }
  suspend(): void {}
  resume(): void {}
  dispose(): void { this.unload(); this.listeners.clear(); this.noticeListeners.clear(); }
}
