import {defaultI18n} from '@i18n';
import type {LocalAudioControlsPort, LocalAudioState} from './offline-downloads';

const t = defaultI18n.t;
const AUDIO_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

function formatTime(seconds: number | undefined): string {
  const safe = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

/** The controls of a download this computer plays by itself, wherever it was started. */
export function LocalAudioControls({state, controls, className}: {state: LocalAudioState; controls: LocalAudioControlsPort; className?: string}) {
  const position = state.positionSeconds ?? 0, parts = state.partCount ?? 1, part = state.partIndex ?? 0;
  return <section data-offline-audio-controls className={className} aria-label={t('next.dock.nowPlaying')}>
    <div>
      <b>{state.title ?? t('next.dock.nowPlaying')}</b>
      {state.artist ? <span>{state.artist}</span> : null}
      {parts > 1 ? <span>{`${part + 1} / ${parts}`}</span> : null}
    </div>
    <div>
      <span>{formatTime(state.positionSeconds)}</span>
      <input type="range" min={0} max={Math.max(1, Math.floor(state.durationSeconds ?? 0))} value={Math.floor(position)}
        aria-label={t('player.position')} onChange={event => controls.seek(Number(event.currentTarget.value))} />
      <span>{formatTime(state.durationSeconds)}</span>
    </div>
    <div>
      {parts > 1 && <button type="button" disabled={part <= 0} onClick={() => { void controls.previousPart().catch(() => {}); }}>{t('player.previous')}</button>}
      <button type="button" onClick={() => controls.seek(Math.max(0, position - 10))}>-10s</button>
      <button type="button" onClick={() => {
        if (state.phase === 'playing') controls.pause();
        else void controls.resume().catch(() => {});
      }}>{state.phase === 'playing' ? t('action.pause') : t('action.play')}</button>
      <button type="button" onClick={() => controls.seek(position + 10)}>+10s</button>
      {parts > 1 && <button type="button" disabled={part + 1 >= parts} onClick={() => { void controls.nextPart().catch(() => {}); }}>{t('player.next')}</button>}
      <label>
        <span>{t('player.opt.speed')}</span>
        <select aria-label={t('player.opt.speed')} value={String(state.playbackRate ?? 1)} onChange={event => controls.setRate(Number(event.currentTarget.value))}>
          {AUDIO_SPEEDS.map(rate => <option key={rate} value={String(rate)}>{`${rate}×`}</option>)}
        </select>
      </label>
      <button type="button" onClick={() => controls.stop()}>{t('web.downloads.stop')}</button>
    </div>
  </section>;
}
