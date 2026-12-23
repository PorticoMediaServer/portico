import React from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {useNativeStackPlacement} from '../../../kit/navigation/stack-slot';
import {ReaderFrame} from '../../../kit/frames/ReaderFrame';
import {ToastHost} from '../../../kit/overlays';
import {useReaderSession, type ReaderPageProps} from '../../shared/reading/useReaderSession';
import {ReaderGuestPage} from './ReaderGuestPage';

export function ReaderPage(props: ReaderPageProps) {
  const {target, active, preferences, onBack, onOpenSettings, resident = true, binding, onGuestState} = props;
  const place = useNativeStackPlacement(target), t = defaultI18n.t;
  const {owner, snapshot, failed, busy, ended, tooLarge, retryDisabled, retryOriginal, reopenEnded, back, hint, unsynced, dismissUnsynced} = useReaderSession(props);
  if (!resident) return null;
  if (snapshot.phase === 'ready') return place(<ReaderGuestPage owner={owner} active={active} preferences={preferences}
    onBack={onBack} onSettings={onOpenSettings} contentsTarget={target.contentsTarget} onGuestState={onGuestState} activeCurrent={binding?.activeCurrent} hint={hint}
    notice={<ToastHost testID="native-read-unsynced-notes" onDismiss={dismissUnsynced} toast={unsynced > 0
      ? {id: `unsynced-notes-${unsynced}`, message: t('next.reader.annotationsUnsynced', {count: unsynced}), durationMs: 8000} : null}/>}/>);
  return place(<ReaderFrame active={active} back={{testID: 'native-read-host-back', label: t('action.back'), onPress: back}}
      state={ended ? {title: t('next.reader.sessionEndedTitle'), body: t('next.reader.sessionEndedBody'),
        primaryAction: {id: 'reopen', label: t('next.reader.openAgain'), disabled: retryDisabled, onPress: reopenEnded}}
        : tooLarge ? {title: t('next.reader.publicationTooLargeTitle'), body: t('next.reader.publicationTooLargeBody')}
        : failed ? {title: t('next.states.pageFailed'), body: t(busy ? 'error.busy' : 'next.states.pageFailedBody'),
          primaryAction: {id: 'retry', label: t('next.states.tryAgain'), disabled: retryDisabled, onPress: retryOriginal}}
          : undefined}/>);
}
