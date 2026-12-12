import type {RefObject} from 'react';
import {defaultI18n} from '@i18n';
import {Button, Select} from '../kit/controls';
import {Dialog} from '../kit/overlays';
import type {TitleRatingPhase} from './title-menu-host';

const t = defaultI18n.t;

export type RatingDialogProps = Readonly<{
  title: string;
  phase: TitleRatingPhase;
  /** The chosen rating, 0-10, or null for none; absent until the title's own rating is read. */
  value?: number | null;
  error?: string;
  returnFocusRef: RefObject<HTMLElement | null>;
  onValue: (value: number | null) => void;
  onSave: () => void;
  onRetry: () => void;
  onClose: () => void;
}>;
/** The rating dialog (Home's and every other title menu's): the title's own 0-10 rating, saved through its Detail. */
export function RatingDialog({title, phase, value, error, returnFocusRef, onValue, onSave, onRetry, onClose}: RatingDialogProps) {
  const busy = phase === 'loading' || phase === 'saving', ready = phase === 'ready';
  return <Dialog footerDismisses open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t('title.rate', {title})}
    returnFocusRef={returnFocusRef} dismissOnOutsidePress={!busy} dismissOnBack={!busy} footer={<>
      <Button onClick={onClose} disabled={busy}>{t('action.close')}</Button>
      {ready && <Button variant="primary" onClick={onSave}>{t('action.save')}</Button>}
      {(phase === 'uncertain' || phase === 'error') && <Button variant="primary" onClick={onRetry}>{t('next.states.tryAgain')}</Button>}
    </>}>
    {value !== undefined && <Select label={t('next.home.yourRating')} aria-label={t('next.home.yourRating')} value={value === null ? 'none' : String(value)}
      options={[{value: 'none', label: t('next.home.noRating')}, ...Array.from({length: 11}, (_, stars) => ({value: String(stars), label: t('next.home.ratingValue', {value: stars})}))]}
      disabled={!ready} onValueChange={next => onValue(next === 'none' ? null : Number(next))} />}
    {busy && <p role="status">{t('next.selection.checking')}</p>}
    {phase === 'result' && <p role="status">{t('next.selection.saved')}</p>}
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
