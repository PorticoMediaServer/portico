import React, {useEffect, useState} from 'react';
import {ActivityIndicator, View} from 'react-native';
import {playbackWaitingDelayMs} from '../../../../../packages/client-core/src/presentation/playback-waiting';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {useTheme} from '../theme';
import {Layer, LayerStatusBar} from '../shell/Layer';
import Animated from 'react-native-reanimated';
import {playerSurround, type PlayerRect} from '../../platform/layout/player-presentation';
import {TVPanelTransition, TVPanelSlide, TVPanelScrim, useTVPanelPresence} from '../overlays/TVPanelMotion';
import {WatchChromePage} from '../../pages/shared/player/WatchChromePage';
// Named through kit/ so a test that loads the watch host gets the harness's PlaybackWaiting stand-in, as it did before.
import {PlaybackWaiting} from '../../kit/states/PlaybackWaiting';
import {NativeWatchPicture} from '../../shell/watch-picture';
import {NativeHandheldMiniGuide} from './HandheldMiniGuide';
import type {NativeWatchHostContext, NativeWatchHostBindings, WatchHostProps, useWatchHost} from '../../pages/shared/player/useWatchHost';

export type WatchHostViewProps = Pick<WatchHostProps, 'authority' | 'playback' | 'outlet' | 'runtime' | 'controls' | 'bindings' | 'isTV'> & NonNullable<ReturnType<typeof useWatchHost>>;

const positioned = (pane: PlayerRect) => ({position: 'absolute' as const, left: pane.x, top: pane.y, width: pane.width, height: pane.height});

/** The watch host's drawing: the measured picture slot, the TV canvas or the page panes (content, details, episodes,
 * controls, waiting, panel, failure, post-play) and the player's status bar, from what `useWatchHost` returns. */
export function WatchHostView({surface, tuning, authority, playback, outlet, runtime, controls, bindings, isTV, noticesEnabled, source, liveGuide, window, safeTop, fence, expanded, guideOpen, panelOpen, lossNotice, waitingBottomInset, setWaitingBottomInset, noticeKey, television, layout, fullWindow, fullWindowRequest, measuredCurrent, ink, initialPlayer, paneFadeStyle, statusBandStyle, context, chromePane, postPlay, failureAction, failed, waiting}: WatchHostViewProps) {
  // The watch page sits over the route stack, which keeps its own pages (the title page that started playback, or
  // wherever the viewer went). Its panes are opaque ink, as the shell is under its routes, so no page shows through.
  const pagePane = (rect: Parameters<typeof positioned>[0]) => isTV ? positioned(rect) : {...positioned(rect), backgroundColor: ink};
  const content = <Animated.View testID="watch-panes" collapsable={false} pointerEvents={initialPlayer && !initialPlayer.controlsAdmitted ? 'none' : 'box-none'} accessibilityElementsHidden={!!initialPlayer && !initialPlayer.controlsAdmitted}
    importantForAccessibility={initialPlayer && !initialPlayer.controlsAdmitted ? 'no-hide-descendants' : 'auto'} style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, paneFadeStyle]}>
    {postPlay ? <Layer testID="watch-post-play-pane" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>{postPlay}</Layer> : <>
    {!isTV && (layout.hingeBand || layout.panelPaged) && playerSurround(window, surface).map((box, index) => <View key={index} testID="watch-surround" collapsable={false} style={pagePane(box)}/>)}
    {layout.content && <View testID="watch-content-pane" collapsable={false} style={pagePane(layout.content)} pointerEvents={isTV ? 'box-none' : 'auto'}>{bindings.content?.(context)}</View>}
    {layout.details && <View testID="watch-details-pane" collapsable={false} style={pagePane(layout.details)} pointerEvents={isTV ? 'box-none' : 'auto'}>{bindings.details?.(context)}</View>}
    {layout.episodes && <View testID="watch-episodes-pane" collapsable={false} style={pagePane(layout.episodes)} pointerEvents={isTV ? 'box-none' : 'auto'}>{bindings.episodes?.(context)}</View>}
    {chromePane && <View testID="watch-controls-pane" collapsable={false} pointerEvents="box-none" style={positioned(television ? {x: 0, y: 0, width: television.canvas.width, height: television.canvas.height} : chromePane)}>
      <WatchChromePage {...bindings.chrome(source, runtime)} waiting={waiting.waiting || tuning} onPictureControlsLayout={setWaitingBottomInset} notice={(noticesEnabled || lossNotice?.value.required) && expanded && lossNotice && lossNotice.key === noticeKey && layout.mode !== 'watch' && layout.mode !== 'book' ? {key: lossNotice.key, value: lossNotice.value, shownAt: 0} : undefined} source={source} controls={controls} playback={playback} text={runtime.text}
        width={television?.canvas.width ?? chromePane.width} height={television?.canvas.height ?? chromePane.height} compact={layout.mode === 'watch' || layout.mode === 'book'} fullWindowRequest={fullWindowRequest} tablet={!isTV && Math.min(window.width, window.height) >= 600}
        tabletop={!isTV && layout.mode === 'tabletop' && layout.episodes && layout.controls ? (layout.controls.width < window.width ? 'column' : 'stacked') : undefined}
        bar={!isTV && layout.mode === 'full-window' && window.width >= 1024}
        failureAction={failureAction}
        edgeInsets={layout.mode === 'book' && layout.controls ? {right: surface.width - layout.controls.width} : undefined}/>
    </View>}
    {/* Over the picture and the controls’ gradient, below panels: "Getting ready" while the server converts the stream, or the connection
        line while media stops arriving (the web player's same rule). */}
    <View testID="watch-waiting-pane" collapsable={false} pointerEvents="none" style={positioned(television ? {x: 0, y: 0, width: television.canvas.width, height: television.canvas.height} : surface)}>
      {tuning && <ChannelTuning lined={waiting.waiting}/>}
      <PlaybackWaiting {...waiting} bottomInset={chromePane === surface ? waitingBottomInset : 0}/>
    </View>
    {isTV ? <TVWatchPanel context={context} render={bindings.panel}/> : panelOpen && <View testID="watch-panel-pane" collapsable={false} pointerEvents="box-none" style={context.renderer.panel ? positioned(context.renderer.panel) : {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>
      {guideOpen && bindings.liveGuide ? <NativeHandheldMiniGuide key={JSON.stringify(fence)} context={context} guide={bindings.liveGuide} snapshot={liveGuide}/> : bindings.panel(context)}
    </View>}
    {failed && <View testID="watch-failed-pane" collapsable={false} pointerEvents="box-none" style={isTV ? {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0} : positioned(surface)}>{failed}</View>}
    </>}
  </Animated.View>;
  // Keep the non-TV status band container mounted across upright <-> full-window rotations so
  // Android Fabric never unmounts an Animated.View in the same commit as rotating layout.mode.
  const statusBandVisible = layout.mode === 'watch' && !isTV && !!layout.surface && layout.surface.y > 0;
  return <View testID="watch-host" collapsable={false} pointerEvents="box-none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>
    <NativeWatchPicture authority={authority} fence={fence} outlet={outlet} current={measuredCurrent} style={positioned(surface)}/>
    {/* Upright, the picture starts under the status bar, which sits on a black band of its own, solid from the first frame. */}
    {!isTV && <Animated.View collapsable={false} pointerEvents="none" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, statusBandStyle]}>
      {statusBandVisible && <View testID="watch-status-band" collapsable={false} pointerEvents="none" style={{position: 'absolute', left: 0, top: 0, width: layout.surface!.width, height: layout.surface!.y, backgroundColor: '#000'}}/>}
    </Animated.View>}
    {television ? <View testID="watch-tv-canvas" collapsable={false} pointerEvents="box-none" style={{position: 'absolute', left: television.canvas.left, top: television.canvas.top,
      width: television.canvas.width, height: television.canvas.height, transformOrigin: 'top left', transform: [{scale: television.canvas.scale}]}}>{content}</View> : content}
    {fullWindow && !isTV && <LayerStatusBar kind="player"/>}
  </View>;
}

/** The ring over a channel that has no picture yet. Once the wait is long enough for `PlaybackWaiting` to draw its own
 * ring and line (`lined`), this one gives way to it. */
function ChannelTuning({lined}: {lined: boolean}) {
  const theme = useTheme(), [replaced, setReplaced] = useState(false);
  useEffect(() => {
    setReplaced(false);
    if (!lined) return;
    const timer = setTimeout(() => setReplaced(true), playbackWaitingDelayMs);
    return () => clearTimeout(timer);
  }, [lined]);
  if (replaced) return null;
  return <View testID="watch-channel-tuning" accessible accessibilityLabel={defaultI18n.t('status.loading')} accessibilityState={{busy: true}}
    style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center'}}>
    <ActivityIndicator size="large" color={theme.colors.text}/>
  </View>;
}

/** The live controls state closes immediately; only inert outgoing paint is retained. */
function TVWatchPanel({context, render}: {context: NativeWatchHostContext; render: NativeWatchHostBindings['panel']}) {
  const presence = useTVPanelPresence(context.state.panel ? context : undefined, JSON.stringify(context.fence));
  const shown = presence.value;
  if (!shown) return null;
  const pane = shown.renderer.panel;
  return <TVPanelTransition open={presence.open} onExited={() => {presence.exited(); context.panelExited();}}>
    <TVPanelScrim/>
    <View testID="watch-panel-pane" pointerEvents="box-none" style={pane ? positioned(pane) : {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>
      <TVPanelSlide width={pane?.width ?? shown.renderer.width}>{render(shown)}</TVPanelSlide>
    </View>
  </TVPanelTransition>;
}
