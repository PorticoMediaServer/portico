import type {RefObject} from 'react';
import {defaultI18n} from '@i18n';
import {Dialog} from '../kit/overlays';
import {MetadataEditor} from '../screens/metadata/MetadataEditor';
import styles from '../screens/metadata/metadata.module.css';
import type {ShellArtwork} from './artwork';

export type OpenedMetadataDialogProps = Readonly<{
  artwork?: ShellArtwork;
  api: Parameters<typeof MetadataEditor>[0]['api'];
  scope: Parameters<typeof MetadataEditor>[0]['scope'];
  target: Parameters<typeof MetadataEditor>[0]['target'];
  initialTab?: Parameters<typeof MetadataEditor>[0]['initialTab'];
  returnFocusRef: RefObject<HTMLElement | null>;
  showCloseButton?: boolean;
  onClose: () => void;
}>;

export function OpenedMetadataDialog({artwork, api, scope, target, initialTab, returnFocusRef, showCloseButton, onClose}: OpenedMetadataDialogProps) {
  return <Dialog open responsive={false} onOpenChange={open => {if (!open) onClose();}} title={defaultI18n.t('next.home.editSelection')}
    returnFocusRef={returnFocusRef} placement="right" width={720} showCloseButton={showCloseButton} headerClassName={styles.hostTitle} bodyClassName={styles.hostBody}>
    <MetadataEditor artwork={artwork} api={api} scope={scope} target={target} initialTab={initialTab} onClose={onClose}/>
  </Dialog>;
}
