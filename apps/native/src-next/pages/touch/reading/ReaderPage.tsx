import React, {useEffect} from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {presentError} from '../../../../../../packages/client-core/src/presentation/errors';
import {useNativeStackPlacement} from '../../../kit/navigation/stack-slot';
import {ReaderFrame} from '../../../kit/frames/ReaderFrame';
import {ToastHost} from '../../../kit/overlays';
import {useReaderSession, type ReaderPageProps} from '../../shared/reading/useReaderSession';
import {ReaderGuestPage} from './ReaderGuestPage';
import {useDownloadedCopy} from './useDownloadedCopy';

export function ReaderPage(props: ReaderPageProps) {
  const {target, active, preferences, onBack, onOpenSettings, resident = true, binding, onGuestState} = props;
  const place = useNativeStackPlacement(target), t = defaultI18n.t, copy = useDownloadedCopy(props.context, target);
  const {owner, snapshot, failed, busy, ended, tooLarge, retryDisabled, retryOriginal, reopenEnded, back, hint, unsynced, dismissUnsynced} = useReaderSession({...props, target: copy.target});
  const error = (snapshot as {error?: {code?: unknown}}).error, code = typeof error?.code === 'string' ? error.code : undefined;
  // The reading client reports every request that never reached the server with this one code.
  const unreached = active && failed && code === 'network_error', openCopy = copy.use;
  useEffect(() => {if (unreached) openCopy(target);}, [unreached, openCopy, target]);
  if (!resident) return null;
  if (snapshot.phase === 'ready') return place(<ReaderGuestPage owner={owner} active={active} preferences={preferences}
    onBack={onBack} onSettings={onOpenSettings} contentsTarget={target.contentsTarget} onGuestState={onGuestState} activeCurrent={binding?.activeCurrent} hint={hint}
    notice={<ToastHost testID="native-read-unsynced-notes" onDismiss={dismissUnsynced} toast={unsynced > 0
      ? {id: `unsynced-notes-${unsynced}`, message: t('next.reader.annotationsUnsynced', {count: unsynced}), durationMs: 8000} : null}/>}/>);
  return place(<ReaderFrame active={active} back={{testID: 'native-read-host-back', label: t('action.back'), onPress: back}}
      state={ended ? {title: t('next.reader.sessionEndedTitle'), body: t('next.reader.sessionEndedBody'),
        primaryAction: {id: 'reopen', label: t('next.reader.openAgain'), disabled: retryDisabled, onPress: reopenEnded}}
        : tooLarge ? {title: t('next.reader.publicationTooLargeTitle'), body: t('next.reader.publicationTooLargeBody')}
        : failed && !copy.searching ? {title: t('next.states.pageFailed'), body: busy ? t('error.busy') : code && presentError(error, 'detail').body || t('next.states.pageFailedBody'),
          help: code && `${t('next.states.code', {count: 1})}: ${code}`,
          primaryAction: {id: 'retry', label: t('next.states.tryAgain'), disabled: retryDisabled, onPress: retryOriginal}}
          : undefined}/>);
}
