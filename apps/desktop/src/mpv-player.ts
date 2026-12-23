import {withMpvEngine, type CapabilityDocument, type ClientAudioPassthrough} from '../../../packages/client-core/src/client-profile.ts';
import type {PlayerEvent, PlayerObservation, PlayerSource, PlayerState} from '../../../packages/client-core/src/playback-v1/port.ts';
import {probeMediaStatus} from '../../../packages/client-core/src/playback-v1/http.ts';
import {repeat, type Repeating} from '../../../packages/client-core/src/timer.ts';
import type {WebPlayerNotice} from '../../../web/src/platform/playback/web-media-player.ts';
import type {PlaybackMediaPort} from '../../../web/src/platform/playback/web-playback.ts';
import {fragmentedTracks, readText, type ReadText} from './fragmented-stream.ts';

export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
/** mpv's state as the app reads it (src-tauri/src/mpv.rs `Reading`). */
type Reading = Readonly<{
  state: PlayerState | 'idle'; positionMs: number; durationMs: number; rate: number; volume: number; muted: boolean;
  /** `state: 'error'`: the player failure it is, and mpv's own words for it. */
  error?: string; detail?: string;
  fullscreen?: boolean;
  /** `state: 'idle'`: the person closed mpv's window. */
  closed?: boolean;
  /** Which opening this reads (`mpv_load` answers its own). A download opened since is another. */
  opening?: number;
}>;

export type DesktopMpvOptions = Readonly<{
  passthrough?: boolean;
  passthroughCodecs?: readonly string[];
  audioExclusive?: boolean;
  /** `false`: the web view has no H.264 decoder, so nothing in H.264 is to be sent to it. */
  webViewPlaysH264?: boolean;
}>;

/** How long the server gets to say whether a stream mpv could not open is there. */
const OPEN_PROBE_MS = 3000;
/** How long the server gets to list a repackaged stream's parts before mpv opens the address itself. */
const PARTS_MS = 20_000;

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

/** One subtitle can be offered twice: as the server's plain text copy, which the page draws, and as
 * the styled original. mpv draws the styling, so it is given the original whenever there is one. */
function sidecarOf(subtitles: PlayerSource['subtitles'], trackId: string) {
  const offered = subtitles.filter(subtitle => subtitle.trackId === trackId);
  return offered.find(subtitle => STYLED_FORMATS.has(subtitle.format.toLowerCase())) ?? offered[0];
}
const STYLED_FORMATS = new Set(['ass', 'ssa']);

/** The page's own player plus mpv (src-tauri/src/mpv.rs). Desktop CPUs decode 4K in software;
 * mpv draws HDR/Dolby Vision (via gpu-next/libplacebo) and every subtitle kind, picks a file's own
 * tracks, and supports S/PDIF/HDMI bitstream passthrough & exclusive hi-res output when configured. */
export function withDesktopMpv(document: CapabilityDocument, options: DesktopMpvOptions = {}): CapabilityDocument {
  const built = withMpvEngine(
    // The web view's limits size mpv's own H.264, so they are read before H.264 is taken from it.
    {...document, client: {...document.client, form: 'desktop', app: document.client.app || 'Portico Desktop'}},
    {softwareMaxHeight: 2160, dolbyVisionProfiles: [5, 7, 8], ...(options.passthrough ? {passthrough: true} : {})},
  );
  if (options.webViewPlaysH264 === false && built.engines.mpv) {
    return withPassthrough({...built, engines: {...built.engines, native: withoutH264(built.engines.native)}}, options);
  }
  return withPassthrough(built, options);
}

/** The web view as a player that has no H.264: titles in it, converted or not, are planned for mpv. */
function withoutH264(native: CapabilityDocument['engines']['native']): CapabilityDocument['engines']['native'] {
  const rest = (codecs?: readonly string[]) => (codecs ?? []).filter(codec => codec !== 'h264');
  return {
    ...native,
    video: native.video?.filter(video => video.codec !== 'h264'),
    // A way of sending video that carried only H.264 carries nothing now; music files have none to lose.
    transports: native.transports?.filter(way => !way.video?.length || rest(way.video).length).map(way => ({...way, video: rest(way.video)})),
  };
}

function withPassthrough(built: CapabilityDocument, options: DesktopMpvOptions): CapabilityDocument {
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
 *
 * What the person set (speed, volume, the sidecar subtitle, full screen) is remembered here and
 * given to mpv again each time it opens a file, because a closed window takes its settings with it.
 */
export class MpvPlayer implements PlaybackMediaPort {
  private source?: PlayerSource;
  private reading: PlayerObservation = {generation: 0, state: 'idle', positionMs: 0, rate: 1, volume: 1, muted: false};
  private following?: Repeating;
  private seekingTo?: number;
  private seekingSetAt?: number;
  /** The seek waits for mpv to have the file open; before that mpv refuses it. */
  private seekHeld = false;
  /** The file's own tracks still to pick for the loaded presentation, once mpv has opened it. */
  private pendingTracks?: PlayerSource['fileTracks'];
  /** What this port last commanded (`play` / `pause` / `load`), to detect unsolicited changes in mpv's window. */
  private commandedState?: 'playing' | 'paused';
  /** True once the current load has left the initial `loading` phase. */
  private settledPlayback = false;
  /** The person closed mpv's window: nothing is open until Play opens it again. */
  private windowClosed = false;
  /** The address mpv was given, to tell whether the server has since moved. */
  private openedUrl?: string;
  private opening?: number;
  private suspended = false;
  private lastPollAt?: number;
  private desiredRate = 1;
  /** The speed mpv was last given; a running mpv keeps it from one file to the next. */
  private appliedRate = 1;
  private desiredVolume?: number;
  private desiredMuted?: boolean;
  private desiredAudioPassthrough?: boolean;
  private desiredAudioExclusive?: boolean;
  private activeSidecarUrl?: string | null;
  /** The sidecar subtitle to show again once a reopened file is open. */
  private pendingSidecar?: string;
  private sidecarTrack?: string;
  private readonly listeners = new Set<(event: PlayerEvent) => void>();
  private readonly noticeListeners = new Set<(notice: WebPlayerNotice) => void>();
  loaded = 0;
  settling = false;
  fullscreen = false;
  readonly ownWindow = true;

  constructor(
    private readonly invoke: Invoke,
    private readonly resolveUrl: (path: string) => string,
    private readonly currentTitle?: () => string | undefined,
    options?: DesktopMpvOptions,
    private readonly probe: typeof probeMediaStatus = probeMediaStatus,
    private readonly read: ReadText = readText,
  ) {
    if (options?.passthrough !== undefined) this.desiredAudioPassthrough = options.passthrough;
    if (options?.audioExclusive !== undefined) this.desiredAudioExclusive = options.audioExclusive;
  }

  private emit(event: PlayerEvent) { for (const listener of [...this.listeners]) listener(event); }
  private notice(notice: WebPlayerNotice) { for (const listener of [...this.noticeListeners]) listener(notice); }
  private fail(code: string, detail: unknown) {
    this.settling = false;
    this.reading = {...this.reading, state: 'error'};
    this.stopFollowing();
    this.emit({type: 'error', observation: this.reading, code, detail: String(detail)});
  }
  private stopFollowing() {
    this.following?.stop();
    this.following = undefined;
  }
  /** mpv has been given the presentation and takes commands for it. */
  private get ready(): boolean { return this.loaded > 0 && !this.settling && !this.windowClosed && !this.suspended; }
  private follow() {
    // A reading half a second after the last one answered, never two at once.
    this.following ??= repeat(() => this.poll(), {everyMs: 500, immediate: false, backoff: {baseMs: 500, maxMs: 2000, jitter: 'none'}});
  }
  /** A setting mpv did not take is not a failure to play: the next reading says what mpv is doing,
   * and a window the person closed has no settings to change. */
  private send(action: string, value = 0) {
    void this.invoke('mpv_command', {action, value}).catch(() => {});
  }

  load(source: PlayerSource): void {
    this.suspended = false;
    this.sidecarTrack = undefined;
    this.pendingSidecar = undefined;
    this.open(source);
  }

  /** Opens the same presentation again at `positionMs`, with the subtitle that was showing. */
  private reopen(positionMs: number, autoplay: boolean) {
    const source = this.source;
    if (!source) return;
    const sidecar = this.sidecarTrack;
    this.open({...source, startPositionMs: positionMs, autoplay});
    this.pendingSidecar = sidecar;
  }

  private open(source: PlayerSource) {
    this.pendingTracks = source.fileTracks && Object.keys(source.fileTracks).length ? source.fileTracks : undefined;
    this.source = source;
    this.seekingTo = undefined;
    this.seekingSetAt = undefined;
    this.seekHeld = false;
    this.activeSidecarUrl = undefined;
    this.commandedState = source.autoplay ? 'playing' : 'paused';
    this.settledPlayback = false;
    this.windowClosed = false;
    this.lastPollAt = undefined;
    this.reading = {
      generation: source.generation,
      state: 'loading',
      positionMs: source.startPositionMs,
      rate: this.desiredRate,
      volume: this.desiredVolume ?? this.reading.volume ?? 1,
      muted: this.desiredMuted ?? this.reading.muted ?? false,
    };
    this.settling = true;
    const title = this.currentTitle?.()?.trim();
    const url = this.resolveUrl(source.url);
    this.openedUrl = url;
    const args: Record<string, unknown> = {
      url,
      startMs: source.startPositionMs,
      autoplay: source.autoplay,
      ...(title ? {title} : {}),
    };
    const loading = source.mode === 'direct'
      ? this.invoke<number | undefined>('mpv_load', args)
      : fragmentedTracks(url, this.read, AbortSignal.timeout(PARTS_MS)).then(tracks =>
        this.source === source ? this.invoke<number | undefined>('mpv_load', tracks ? {...args, tracks} : args) : undefined);
    void loading.then(opening => {
      if (this.source !== source) return;
      this.opening = opening;
      this.loaded = source.generation;
      this.settling = false;
      if (this.appliedRate !== this.desiredRate) {
        this.appliedRate = this.desiredRate;
        this.send('rate', this.desiredRate);
      }
      if (this.desiredVolume !== undefined) this.send('volume', this.desiredVolume * 100);
      if (this.desiredMuted !== undefined) this.send('mute', this.desiredMuted ? 1 : 0);
      if (this.desiredAudioPassthrough !== undefined) this.send('audio-spdif', this.desiredAudioPassthrough ? 1 : 0);
      if (this.desiredAudioExclusive !== undefined) this.send('audio-exclusive', this.desiredAudioExclusive ? 1 : 0);
      if (this.fullscreen) this.send('fullscreen', 1);
      // Commands given while mpv was still opening the file.
      if (this.commandedState === 'playing' && !source.autoplay) this.send('play');
      if (this.commandedState === 'paused' && source.autoplay) this.send('pause');
      if (this.suspended) this.send('pause');
      else this.follow();
    }, error => { if (this.source === source) this.fail('engine_error', error); });
  }

  private async poll() {
    const source = this.source;
    if (!source || this.suspended) return;
    const reading = await this.invoke<Reading>('mpv_observe').catch(() => undefined);
    if (!reading || this.source !== source || this.suspended) return;
    // The window went to something else (a downloaded film): for this title it is closed.
    const taken = this.opening !== undefined && reading.opening !== undefined && reading.opening !== this.opening;
    const now: Reading = taken ? {...reading, state: 'idle', closed: true} : reading;
    const pollTime = Date.now();
    const prev = this.reading;
    const prevPollAt = this.lastPollAt;
    this.lastPollAt = pollTime;

    if (now.state === 'error') {
      // A file that never opened has no position of its own; one that was cut off stops where it was.
      if (this.settledPlayback) {
        if (now.positionMs > 0) this.reading = {...prev, positionMs: now.positionMs};
        this.fail(now.error ?? 'engine_error', now.detail ?? 'mpv_failed');
      } else {
        this.stopFollowing();
        void this.notOpened(source, now.error ?? 'engine_error', now.detail ?? 'mpv_failed');
      }
      return;
    }
    // Nothing open, though no one closed the window: mpv gave the file up.
    if (now.state === 'idle' && !now.closed && !this.settledPlayback) {
      this.fail('engine_error', 'mpv_did_not_open');
      return;
    }

    const windowClosed = now.state === 'idle';
    if (windowClosed) {
      this.windowClosed = true;
      this.fullscreen = false;
      this.appliedRate = 1;
    } else if (now.fullscreen !== undefined && now.state !== 'loading') this.fullscreen = now.fullscreen;
    // A closed window is paused where it was; everything else is mpv's own reading.
    const state: PlayerState = now.state === 'idle' ? 'paused' : now.state;
    const positionMs = windowClosed || now.state === 'loading' ? prev.positionMs : now.positionMs;
    const volume = windowClosed ? (prev.volume ?? 1) : Math.max(0, Math.min(1, now.volume / 100));
    const muted = windowClosed ? (prev.muted ?? false) : now.muted;
    const changed = state !== prev.state || volume !== prev.volume || muted !== prev.muted;

    this.reading = {generation: source.generation, state, positionMs, rate: windowClosed ? this.desiredRate : now.rate, volume, muted};

    if (now.state !== 'loading' && !windowClosed) {
      this.applyPendingTracks(source);
      if (this.seekHeld && this.seekingTo !== undefined) this.send('seek', this.seekingTo);
      this.seekHeld = false;
    }

    const wasSettled = this.settledPlayback;
    if (now.state !== 'loading' && !windowClosed) this.settledPlayback = true;

    // Relay unsolicited state changes made inside mpv's own window (Space to pause/play, window close).
    if (state === 'ended') {
      this.commandedState = 'paused';
    } else if ((windowClosed || (wasSettled && state === 'paused')) && this.commandedState === 'playing') {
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

  private applyPendingTracks(source: PlayerSource) {
    const tracks = this.pendingTracks, sidecar = this.pendingSidecar;
    this.pendingTracks = undefined;
    this.pendingSidecar = undefined;
    // A requested track that is not there leaves mpv's own choice playing.
    if (tracks) void this.invoke('mpv_tracks', {audio: tracks.audio ?? null, subtitle: tracks.subtitle ?? null}).catch(() => {});
    if (sidecar !== undefined && this.source === source) this.selectSidecarSubtitle(sidecar);
  }

  /** mpv says only that loading failed. The server is asked once whether the stream is there, so a
   * lost connection or an ended session is never counted against what this computer can play. */
  private async notOpened(source: PlayerSource, code: string, detail: string) {
    const url = this.openedUrl ?? this.resolveUrl(source.url);
    const status = await this.probe(url, {isPlaylist: source.mode !== 'direct', signal: AbortSignal.timeout(OPEN_PROBE_MS)}).catch(() => 0);
    if (this.source !== source || this.suspended) return;
    if (status === 0 || status === 408 || status === 429 || status >= 500) this.fail('network_error', status ? `HTTP ${status}` : detail);
    else if ([401, 403, 404, 410].includes(status)) this.fail('stream_gone', `HTTP ${status}`);
    else this.fail(code, detail);
  }

  play(): void {
    this.commandedState = 'playing';
    if (this.suspended || !this.source) return;
    if (this.windowClosed) { this.reopen(this.reading.positionMs, true); return; }
    if (!this.ready) return;
    const source = this.source;
    void this.invoke('mpv_command', {action: 'play', value: 0}).catch(error => {
      if (this.source !== source || this.commandedState !== 'playing') return;
      // The window was closed since the last reading: open it again where it was.
      if (String(error).includes('mpv_closed')) this.reopen(this.reading.positionMs, true);
      else this.fail('engine_error', error);
    });
  }
  pause(): void {
    this.commandedState = 'paused';
    if (this.ready) this.send('pause');
  }
  seek(positionMs: number): void {
    if (!Number.isFinite(positionMs)) return;
    const clamped = Math.max(0, positionMs);
    this.seekingTo = clamped;
    this.seekingSetAt = Date.now();
    // With nothing open, the place is where the file will next be opened.
    if (this.windowClosed || this.suspended) this.reading = {...this.reading, positionMs: clamped};
    else if (!this.settledPlayback) this.seekHeld = true;
    else this.send('seek', clamped);
  }
  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.desiredRate = rate;
    if (!this.ready || rate === this.appliedRate) return;
    this.appliedRate = rate;
    this.send('rate', rate);
  }
  setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this.desiredVolume = clamped;
    this.reading = {...this.reading, volume: clamped};
    if (this.ready) this.send('volume', clamped * 100);
  }
  setMuted(muted: boolean): void {
    this.desiredMuted = muted;
    this.reading = {...this.reading, muted};
    if (this.ready) this.send('mute', muted ? 1 : 0);
  }
  setFullscreen(fullscreen: boolean): void {
    this.fullscreen = fullscreen;
    if (this.ready) this.send('fullscreen', fullscreen ? 1 : 0);
  }
  setAudioPassthrough(enabled: boolean): void {
    this.desiredAudioPassthrough = enabled;
    if (this.ready) this.send('audio-spdif', enabled ? 1 : 0);
  }
  setAudioExclusive(enabled: boolean): void {
    this.desiredAudioExclusive = enabled;
    if (this.ready) this.send('audio-exclusive', enabled ? 1 : 0);
  }
  selectSidecarSubtitle(trackId: string | null): void {
    const source = this.source;
    const url = trackId === null ? null : sidecarOf(source?.subtitles ?? [], trackId)?.url;
    if (url === undefined) return;
    this.sidecarTrack = trackId ?? undefined;
    this.pendingSidecar = undefined;
    if (this.windowClosed || this.suspended) return;
    const resolved = url === null ? null : this.resolveUrl(url);
    if (this.activeSidecarUrl === resolved) return;
    this.activeSidecarUrl = resolved;
    void this.invoke('mpv_subtitle', {url: resolved}).catch(error => {
      if (this.source !== source) return;
      if (this.activeSidecarUrl === resolved) this.activeSidecarUrl = undefined;
      // A closed window is not a subtitle that failed; it is shown again when the file is.
      if (!String(error).includes('mpv_closed')) this.fail('engine_error', error);
    });
  }
  /** mpv reads ahead of the picture itself, so an open file outlives a short loss of the server. */
  hasBufferedMedia(): boolean {
    return this.loaded > 0 && this.settledPlayback && !this.windowClosed && !this.suspended && (this.reading.state === 'playing' || this.reading.state === 'paused');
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
    this.openedUrl = undefined;
    this.loaded = 0;
    this.settling = false;
    this.pendingTracks = undefined;
    this.pendingSidecar = undefined;
    this.sidecarTrack = undefined;
    this.seekingTo = undefined;
    this.seekingSetAt = undefined;
    this.seekHeld = false;
    this.lastPollAt = undefined;
    this.commandedState = undefined;
    this.settledPlayback = false;
    this.windowClosed = false;
    this.suspended = false;
    this.activeSidecarUrl = undefined;
    this.stopFollowing();
    void this.invoke('mpv_command', {action: 'stop', value: 0}).catch(() => {});
  }
  /** The server has no usable address for now: mpv holds its picture where it is. */
  suspend(): void {
    if (!this.source || this.suspended) return;
    if (this.ready) this.send('pause');
    this.suspended = true;
    this.stopFollowing();
  }
  /** Carries on with what mpv has open, or opens the title again at the server's new address. */
  resume(): void {
    const source = this.source;
    if (!source || !this.suspended) return;
    this.suspended = false;
    const playing = this.commandedState === 'playing';
    if (this.windowClosed) {
      if (playing) this.reopen(this.reading.positionMs, true);
      else this.follow();
      return;
    }
    if (this.settling) return; // still opening: following starts when it has
    const failed = this.reading.state === 'error' || !this.settledPlayback;
    const landed = this.seekingTo === undefined;
    if (failed || !landed || this.resolveUrl(source.url) !== this.openedUrl) {
      this.reopen(this.seekingTo ?? this.reading.positionMs, playing);
      return;
    }
    this.follow();
    if (playing) this.play();
  }
  dispose(): void { this.unload(); this.listeners.clear(); this.noticeListeners.clear(); }
}
