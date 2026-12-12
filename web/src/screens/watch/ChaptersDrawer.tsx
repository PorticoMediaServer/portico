import {useLayoutEffect, useRef, type RefObject} from 'react';
import {defaultI18n} from '@i18n';
import type {VideoChapter} from '@core/presentation/video-chapters.ts';
import {restoreFocus, trapFocusTab} from '../../kit/overlays/focus-trap';
import {PlayerControl} from '../../kit/player';
import {watchClock} from './model';
import styles from '../../kit/player/episodes.module.css';

const t = defaultI18n.t;

/** The Chapters drawer: a title with chapters but no episodes (INTEGRATION.md §7: the Chapters box goes; chapter ticks
 * stay on the seek bar). It is the Episodes drawer's own surface and cards: each chapter's number, title and start,
 * the one playing marked; choosing one moves playback to its start. */
export function WatchChaptersDrawer({chapters, onSeek, onClose, returnFocusRef}: {chapters: readonly VideoChapter[]; onSeek: (seconds: number) => void; onClose: () => void; returnFocusRef?: RefObject<HTMLElement | null>}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = root.current;
    const opener = returnFocusRef?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    node?.focus({preventScroll: true});
    return () => {
      const doc = node?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
      const active = doc?.activeElement;
      if (!active || active === doc?.body || node?.contains(active)) restoreFocus(opener, doc);
    };
  }, [returnFocusRef]);
  return <div ref={root} tabIndex={-1} className={styles.drawer} role="dialog" aria-modal="true" aria-label={t('player.opt.chapters')} data-watch-chapters onKeyDown={event => {
    if (event.key === 'Tab') { trapFocusTab(event, root.current); return; }
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation(); onClose();
  }}>
    <div className={styles.head}>
      <h3>{t('player.opt.chapters')}</h3>
      <span className={styles.count}>{t('next.watch.chapterCount', {count: chapters.length})}</span>
      <span className={styles.close}><PlayerControl onPicture icon="i-x" label={t('next.overlays.close')} onPress={onClose} /></span>
    </div>
    <div className={styles.track}>
      {chapters.map(chapter => <button key={chapter.id} type="button" className={styles.ep} data-playing={chapter.current || undefined} aria-current={chapter.current ? 'true' : undefined}
        onClick={() => { onSeek(chapter.startSeconds); onClose(); }}>
        <span className={styles.still}>
          <span className={styles.blank} aria-hidden="true" />
          {chapter.current && <span className={styles.playing}><span className={styles.eq} aria-hidden="true"><i /><i /><i /></span>{t('next.dock.playing')}</span>}
          <span className={styles.duration}>{watchClock(chapter.startSeconds)}</span>
        </span>
        <span className={styles.title}>{chapter.title}</span>
        <span className={styles.when}><span>{t('next.watch.chapterNumber', {number: chapter.index})}</span></span>
      </button>)}
    </div>
  </div>;
}
