import {qualityControlModel, type TextEnvironment} from '../../../../../packages/client-core/src/presentation/kit-model';
import {qualityLadder, qualityOptionSelected, type QualityOption} from '../../../../../packages/client-core/src/playback-v1/quality';
import {qualityPresentation} from '../../../../../packages/client-core/src/playback-v1/quality-presentation';
import {videoTrackName, videoTrackWords} from '../../../../../packages/client-core/src/video-track-labels';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {sameFence} from '../../../../../packages/player-core/src';
import {summarizePlan} from '../../../../../packages/client-core/src/playback-v1/options';
import type {NativePlaybackRuntimeSnapshot} from '../../platform/playback/types';
import type {NativeWatchPanelNames} from './panel-model';
import {nativeWatchLossNotice} from './playback-info';
import {reconciledPlaybackLosses} from '../../../../../packages/client-core/src/playback-info-projection';

/** What the server converts in the playback in force. Its own decision for this presentation comes before the plan it was
 * offered under. Repackaging alone converts nothing: the picture and sound are the file's. */
function converts(source: NativePlaybackRuntimeSnapshot): 'picture' | 'sound' | undefined {
  const decision = source.session?.presentation.decision, plan = source.options?.plan;
  if (decision?.video || decision?.audio) return decision.video?.action === 'transcode' || decision.subtitles?.action === 'burn' ? 'picture'
    : decision.audio?.action === 'transcode' ? 'sound' : undefined;
  if (!plan) return undefined;
  const planned = summarizePlan(plan);
  return planned.convertsVideo ? 'picture' : planned.convertsAudio ? 'sound' : undefined;
}

/** Track names from the actual offers. Codec, layout and subtitle origin are
 * file facts; none of them establishes how the engine is rendering the track. */
export function createNativeWatchPanelNames(text: TextEnvironment): NativeWatchPanelNames {
  const words = videoTrackWords(defaultI18n.t, text.locale);
  const unnamed = (rows: readonly {id: string}[], id: string) => text.t('next.kit.track', {number: Math.max(0, rows.findIndex(row => row.id === id)) + 1});
  const qualityName = (choice: QualityOption, source?: Parameters<NativeWatchPanelNames['quality']>[1]) => {
    if (choice.mode === 'cd-quality') return {primary: defaultI18n.t('quality.cdQuality'), unavailable: choice.applicable === false};
    const step = choice.mode === 'fixed' && choice.id ? qualityLadder.find(rung => rung.id === choice.id) : undefined;
    const height = choice.maxHeight ?? step?.height;
    const bitrateKbps = choice.maxVideoBitrateKbps ?? step?.videoKbps;
    if (choice.mode === 'limit' && !height && !bitrateKbps && choice.maxAudioBitrateKbps) {
      return {primary: defaultI18n.t('pref.unit.kbps', {value: choice.maxAudioBitrateKbps}), unavailable: choice.applicable === false};
    }
    const model = qualityControlModel({
      choice: choice.mode === 'fixed' || choice.mode === 'limit' ? {kind: 'fixed', height, bitrateKbps} : {kind: choice.mode},
    }, 'viewer', text);
    const primary = step ? qualityPresentation(step.id, choice.sameAsOriginal === true, defaultI18n).label : model.optionName;
    const converted = choice.mode === 'original' && source && qualityOptionSelected(choice, source.session?.presentation.quality) ? converts(source) : undefined;
    if (converted) return {primary, secondary: defaultI18n.t(converted === 'picture' ? 'player.quality.originalConvertedDetail' : 'player.quality.originalSoundConverted'),
      ...(converted === 'picture' ? {inForce: defaultI18n.t('player.quality.originalConverted')} : {}), unavailable: choice.applicable === false};
    const details = [...model.detail.map(part => part.text), ...(choice.sameAsOriginal ? [defaultI18n.t('quality.sameAsOriginal')] : [])];
    return {primary, secondary: details.join(' · ') || undefined, unavailable: choice.applicable === false};
  };
  return {
    audio: (track, source) => {
      const version = source.options?.versions.find(value => value.id === source.session?.versionId);
      const rows = source.fence?.kind === 'local' ? source.localTracks?.audio ?? [track] : version?.audio ?? [track];
      const name = videoTrackName(track, words);
      // Keep the canonical ordinal fallback when neither a title nor a language
      // was supplied; counts alone never become an invented speaker layout.
      return {primary: name.first || unnamed(rows, track.id), secondary: name.rest || undefined};
    },
    subtitle: (track, source) => {
      const version = source.options?.versions.find(value => value.id === source.session?.versionId), plan = source.subtitles?.plan;
      const actual = source.fence?.kind === 'local' ? source.localTracks?.subtitles ?? []
        : [...(version?.subtitles ?? []), ...(plan?.resources ?? []).filter(value => !version?.subtitles.some(offered => offered.id === value.id))];
      const rows = actual.some(value => value.id === track.id) ? actual : [track];
      const origin = 'origin' in track ? track.origin === 'embedded' || track.origin === 'sidecar' ? track.origin : track.origin === 'provider' ? 'downloaded' : 'other' : track.source;
      const name = videoTrackName({...track, source: origin}, words);
      return {primary: name.first || unnamed(rows, track.id), secondary: name.rest || undefined};
    },
    quality: (choice, source) => qualityName(choice, source),
    // tv-player 4 / phone-player 3: the audio footer names what this device loses,
    // and the quality footer says what the server is doing with the picture.
    audioFooter: source => {
      const session = source.session, fence = source.fence;
      if (source.retired || !session || !fence || fence.kind !== 'queue' || !sameFence(source.dock.local?.fence, fence)
        || session.kind !== 'vod' || session.role !== 'local' || session.end || session.state === 'ended'
        || session.id !== fence.sessionId || session.itemId !== fence.itemId || session.versionId !== fence.sourceId
        || session.presentation.generation !== fence.generation || session.queue?.entryId !== fence.entryId || !session.playbackInfo) return [];
      // Offered/default tracks and transcode codec names cannot establish an
      // audible loss or an output layout. Use only this presentation's committed
      // audio losses; absent handling observations never imply passthrough.
      // FMT-22: the same reconciled losses as Playback info.
      const losses = reconciledPlaybackLosses(session.playbackInfo, session.observedPlayback);
      const notice = nativeWatchLossNotice({losses: losses.filter(loss => loss.feature === 'atmos' || loss.feature === 'dtsx')});
      return notice ? [notice.message] : [];
    },
    qualityFooter: source => {
      const plan = source.options?.plan;
      if (!plan) return [];
      const inForce = source.session?.presentation.quality;
      const option = source.options?.qualities.find(value => qualityOptionSelected(value, inForce));
      const label = option ? qualityName(option, source).primary : undefined;
      return [plan.mode === 'direct' || option?.mode === 'original' && !converts(source) ? defaultI18n.t('player.quality.playingOriginal') : defaultI18n.t('player.quality.converting', {quality: label ?? defaultI18n.t('player.opt.automatic')}),
        ...(plan.streams.some(stream => stream.reasons.includes('transcoding_disabled')) ? [defaultI18n.t('player.quality.conversionOff')] : [])];
    },
  };
}
