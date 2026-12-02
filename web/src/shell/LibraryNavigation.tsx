import {useCallback, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {Link} from '@tanstack/react-router';
import {defaultI18n} from '@i18n';
import {libraryNavigationIcon, type Library} from '@core/index.ts';
import {Icon} from '../kit/Icon';
import styles from './shell.module.css';

/** One unified vertical scroll container below the rail/sidebar brand header, fading whichever edge has more items. */
export function RailScroll({scrollKey, children}: {scrollKey: string; children: ReactNode}) {
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({start: false, end: false});
  const measure = useCallback(() => {
    const element = track.current;
    if (!element) return;
    const start = element.scrollTop > 1, end = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
    setEdges(previous => previous.start === start && previous.end === end ? previous : {start, end});
  }, []);
  useLayoutEffect(() => {
    const element = track.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    measure();
    return () => observer.disconnect();
  }, [scrollKey, measure]);
  return <div ref={track} className={styles.railScroll} data-rail-scroll data-fade-start={edges.start || undefined} data-fade-end={edges.end || undefined} onScroll={measure}>
    {children}
  </div>;
}

/** Entitled library links plus Live TV as a peer library item inside the unified rail scroller. */
export function LibraryNavigation({libraries, liveAvailable = false, sidebar, activeLibraryId}: {
  libraries: readonly Library[]; liveAvailable?: boolean; sidebar: boolean; activeLibraryId?: string;
}) {
  if (libraries.length === 0 && !liveAvailable) return null;
  return <div className={styles.libraryGroup} data-window-no-drag>
    {sidebar ? <div className={styles.libraryHeading}>{defaultI18n.t('next.home.shell.libraries')}</div> : <div className={styles.railDivider} />}
    <div className={styles.railLibraries} data-navigation-libraries>
      {libraries.map(library => <Link className={styles.railItem} key={library.id} to="/library/$libraryId" params={{libraryId: library.id}} aria-current={library.id === activeLibraryId ? 'page' : undefined}><Icon name={libraryNavigationIcon(library.kind, 'touch')} size={22} /><span data-nav-label>{library.name}</span></Link>)}
      {liveAvailable && <Link className={styles.railItem} to="/live" activeProps={{'aria-current': 'page'}}><Icon name="i-live" size={22} /><span data-nav-label>{defaultI18n.t('next.home.shell.live')}</span></Link>}
    </div>
  </div>;
}
