import React, {useRef, type ReactNode} from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {ReadingGuestView} from '../../../kit/reading/ReadingGuestView';
import {ReaderFrame} from '../../../kit/frames/ReaderFrame';
import {useTheme} from '../../../kit/theme';
import {useReaderGuest, type ReaderGuestProps} from '../../shared/reading/useReaderGuest';

export function ReaderGuestPage(props: ReaderGuestProps & {notice?: ReactNode}) {
  const {active, notice} = props, theme = useTheme(), t = defaultI18n.t;
  const {state, view, currentReader, onFailure, back, retryDisabled, retryOriginal, safeTop, lightPage, typing, onTyping} = useReaderGuest(props);
  // What the web view itself reported, so a page that failed can be told from one that never loaded.
  const reported = useRef<string | undefined>(undefined);
  if (state.url && state.reader && !state.failed) return <ReaderFrame active={active} notice={notice} lightPage={lightPage}>
    <ReadingGuestView url={state.url} view={view} reader={state.reader} currentReader={currentReader}
      backgroundColor={theme.colors.ink} observeBridge={() => {}} active={active} onBack={back} onFailure={event => {
        const failure = event?.nativeEvent; reported.current = failure?.code !== undefined ? String(failure.code) : failure?.description; onFailure();
      }} safeTop={safeTop} typing={typing} onTyping={onTyping}/>
  </ReaderFrame>;
  return <ReaderFrame active={active} back={{testID: 'native-read-host-back', label: t('action.back'), onPress: back}}
    state={state.failed ? {title: t('next.states.pageFailed'), body: t('next.states.pageFailedBody'), help: reported.current && `${t('next.states.code', {count: 1})}: ${reported.current}`,
      primaryAction: {id: 'retry', label: t('next.states.tryAgain'), disabled: retryDisabled, onPress: retryOriginal}} : undefined}/>;
}
