import {useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Link, useNavigate} from '@tanstack/react-router';
import {defaultI18n} from '@i18n';
import type {Library} from '@core/index.ts';
import {Icon} from '../kit/Icon';
import {Menu} from '../kit/overlays';
import {desktopLibraryLimit} from './model';
import {desktopLibraryCount, desktopLibraryItems, type DesktopLibraryItem} from './desktop-library-fit';
import {DesktopNavigationUnderline} from './DesktopNavigationUnderline';
import styles from './shell.module.css';

const t = defaultI18n.t;
export function DesktopNavigation({libraries, liveAvailable, activeLibraryId, liveActive = false, moreOpen, onMoreOpenChange}: {
  libraries: readonly Library[]; liveAvailable: boolean; activeLibraryId?: string; liveActive?: boolean; moreOpen: boolean; onMoreOpenChange: (open: boolean) => void;
}) {
  const destinations = useRef<HTMLUListElement>(null), measurements = useRef<HTMLLIElement>(null);
  const [visibleCount, setVisibleCount] = useState(desktopLibraryLimit);
  const navigate = useNavigate();
  const liveLabel = t('next.home.shell.live');
  const items = useMemo(() => desktopLibraryItems(libraries, liveAvailable, liveLabel), [libraries, liveAvailable, liveLabel]);
  useLayoutEffect(() => {
    const list = destinations.current, ruler = measurements.current;
    if (!list || !ruler) return;
    let disposed = false;
    const measure = () => {
      if (disposed) return;
      const labels = Array.from(ruler.children, element => element.getBoundingClientRect().width);
      const count = desktopLibraryCount({available: list.getBoundingClientRect().width, home: labels[0], more: labels[1],
        libraries: labels.slice(2), gap: Number.parseFloat(getComputedStyle(list).columnGap) || 0});
      setVisibleCount(previous => previous === count ? previous : count);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    for (const label of ruler.children) observer.observe(label);
    measure();
    void document.fonts.ready.then(measure);
    return () => { disposed = true; observer.disconnect(); };
  }, [items]);
  const isSelected = (item: DesktopLibraryItem) => item.kind === 'live' ? liveActive : item.id === activeLibraryId;
  const visible = items.slice(0, visibleCount), overflow = items.slice(visibleCount);
  return <ul ref={destinations} className={styles.destinations} data-desktop-destinations>
    <li data-window-no-drag><Link to="/" activeProps={{'aria-current': 'page'}} activeOptions={{exact: true}}>{t('next.home.shell.home')}</Link></li>
    {visible.map(item => item.kind === 'live'
      ? <li key={item.key} data-window-no-drag><Link to="/live" activeProps={{'aria-current': 'page'}}>{item.name}</Link></li>
      : <li key={item.key} data-window-no-drag><Link to="/library/$libraryId" params={{libraryId: item.id}} aria-current={activeLibraryId === item.id ? 'page' : undefined}>{item.name}</Link></li>)}
    {overflow.length > 0 && <li data-window-no-drag><Menu className={styles.libraryMenu} title={t('next.home.shell.libraries')} open={moreOpen} onOpenChange={onMoreOpenChange}
      trigger={<button type="button" className={styles.more} data-active={overflow.some(isSelected)}>{t('next.home.shell.more')}<Icon name="i-down" size={14} /></button>}
      items={overflow.map(item => ({id: item.key, label: item.name, selected: isSelected(item),
        onSelect: () => { if (item.kind === 'live') void navigate({to: '/live'}); else void navigate({to: '/library/$libraryId', params: {libraryId: item.id}}); }}))} /></li>}
    {/* Noninteractive intrinsic text measurements never enter navigation or the accessibility tree. */}
    <li ref={measurements} className={styles.destinationMeasurements} aria-hidden="true">
      <span className={styles.destinationMeasure}>{t('next.home.shell.home')}</span>
      <span className={styles.destinationMeasure}>{t('next.home.shell.more')}<Icon name="i-down" size={14} /></span>
      {items.map(item => <span className={styles.destinationMeasure} key={item.key}>{item.name}</span>)}
    </li>
    <DesktopNavigationUnderline list={destinations} />
  </ul>;
}
