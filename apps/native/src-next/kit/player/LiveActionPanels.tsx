import {serverNow} from '../../../../../packages/client-core/src/server-clock';
import React, {useCallback, useSyncExternalStore} from 'react';
import {Text} from 'react-native';
import {legacyChannel, legacyProgramme} from '../../../../../packages/client-core/src/guide/legacy-source';
import {Dialog, Menu, type MenuEntry} from '../overlays';
import {StateView} from '../states';
import {useTheme} from '../theme';
import type {NativeShellRuntime} from '../../shell/runtime';
import type {NativeShellBootstrapContext} from '../../shell/bootstrap';
import {ProgrammeDetails} from '../live/ProgrammeDetails';
import {NativeSeriesRuleSheet} from '../live/SeriesRuleSheet';
import type {NativeTVLiveActions} from '../../screens/watch/live-actions';

const noPlaybackSubscribe = () => () => {};
const notCurrentSheet = () => false;

/** Composition over the existing More menu, programme details and DVR rule sheet.
 * Their services and every callback belong to the supplied original opening. */
export function NativeLiveActionPanels({actions, context, runtime}: {actions: NativeTVLiveActions; context: NativeShellBootstrapContext; runtime: NativeShellRuntime}) {
  const state = useSyncExternalStore(actions.subscribe, actions.getSnapshot);
  const sheet = state.sheet;
  // Subscribe to playback only while a sheet is open and select only its boolean lifetime validity,
  // avoiding 4x/sec whole-panel re-renders on every playback progress tick.
  const subscribePlayback = useCallback((listener: () => void) => sheet ? context.playback.subscribe(listener) : noPlaybackSubscribe(), [context.playback, sheet]);
  const getSheetCurrent = useCallback(() => !!sheet && sheet.lifetime.isCurrent(), [sheet]);
  const sheetCurrent = useSyncExternalStore(sheet ? subscribePlayback : noPlaybackSubscribe, sheet ? getSheetCurrent : notCurrentSheet, notCurrentSheet);
  const theme = useTheme(), t = runtime.text.t;
  if (!sheet || !sheetCurrent) return null;
  const channel = legacyChannel(sheet.offer.channel), programme = legacyProgramme(sheet.offer.programme);
  if (!channel || !programme) return null;
  const close = () => {if (sheet.lifetime.isCurrent()) actions.close(sheet);};
  if (sheet.kind === 'series') return <NativeSeriesRuleSheet key={sheet.id} controller={sheet.port.recordings} draft={{channel, programme, series: true}}
    defaults={sheet.defaults} runtime={runtime} open lifetime={sheet.lifetime} onOpenChange={value => {if (!value) close();}}
    onCreated={() => actions.seriesCreated(sheet)}/>;
  if (sheet.kind === 'details') return <Dialog key={sheet.id} open onOpenChange={value => {if (!value) close();}} restoreFocus={false}
    title={sheet.offer.programme.title} placement="side" width={640} testID="watch-live-details">
    <ProgrammeDetails programme={sheet.offer.programme} now={serverNow()} runtime={runtime}/>
  </Dialog>;
  const items: MenuEntry[] = [
    ...(sheet.offer.channel.kind === 'live' && sheet.offer.channel.recordAvailable ? [{id: 'series', label: t('guide.recordSeries'), icon: 'i-repeatrule' as const,
      disabled: state.busy, closeOnSelect: false, onSelect: () => {if (sheet.lifetime.isCurrent()) void actions.series(sheet);}}] : []),
    {id: 'favorite', label: t(sheet.offer.channel.favorite ? 'channels.removeFavorite' : 'channels.addFavorite'), icon: 'i-heart', selected: sheet.offer.channel.favorite,
      disabled: state.busy, closeOnSelect: false, onSelect: () => {if (sheet.lifetime.isCurrent()) void actions.favorite(sheet, runtime.reportError);}},
    {id: 'details', label: t('action.details'), icon: 'i-info', disabled: state.busy, closeOnSelect: false,
      onSelect: () => {if (sheet.lifetime.isCurrent()) actions.details(sheet);}},
  ];
  return <Menu key={sheet.id} open onOpenChange={value => {if (!value) close();}} restoreFocus={false} title={t('next.controls.more')}
    description={sheet.offer.programme.title} items={items} presentation="sideSheet" width={640} testID="watch-live-more-menu"
    context={state.error ? <StateView {...runtime.error(state.error, () => actions.dismissError(sheet))} primaryAction={undefined} secondaryAction={undefined} additionalActions={undefined}/> : <Text style={[theme.type.body, {color: theme.colors.textSecondary}]}>{sheet.offer.channel.name}</Text>}/>;
}
