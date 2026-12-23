import {Suspense, useEffect, useRef, useState} from 'react';
import {lazy} from '../../shell/lazy-part';
import {defaultI18n} from '@i18n';
import type {HomeService} from '@core/home-service.ts';
import {Button} from '../../kit/controls';
import {useShellWidth} from '../../shell/viewport';
import type {HomeCustomization, HomeCustomizationBindings} from './customization';
import styles from './customize.module.css';

const t = defaultI18n.t;
const LazyHomeCustomizeDialog = lazy(() => import('./Customize').then(module => ({default: module.HomeCustomizeDialog})));

/** Entry button at the foot of Home; loads the drag-and-drop customization dialog only on demand. */
export function HomeCustomizeEntry({service, binding, inline = false}: {service: HomeService; binding: HomeCustomizationBindings; inline?: boolean}) {
  const compact = useShellWidth() < 600;
  const trigger = useRef<HTMLButtonElement>(null), active = useRef<HomeCustomization | undefined>(undefined), opening = useRef(false);
  const [opened, setOpened] = useState<{controller: HomeCustomization; service: HomeService; binding: HomeCustomizationBindings; copy: ReturnType<typeof import('./Customize')['homeCopy']>}>();
  const close = () => {opening.current = false; active.current?.dispose(); active.current = undefined; setOpened(undefined);};
  useEffect(() => () => {opening.current = false; active.current?.dispose(); active.current = undefined;}, [service]);
  return <div className={inline ? `${styles.entry} ${styles.inline}` : styles.entry}>
    <Button ref={trigger} variant="glass" icon="i-sliders" onClick={() => {
      if (!binding.isCurrent() || active.current || opening.current) return;
      opening.current = true;
      void Promise.all([import('./customization'), import('./Customize')]).then(([{HomeCustomization: Customization}, {homeCopy}]) => {
        if (!opening.current || !binding.isCurrent() || active.current) return;
        const next = new Customization(service, binding);
        active.current = next;
        setOpened({controller: next, service, binding, copy: homeCopy(compact)});
        void next.load();
      }).catch(() => {opening.current = false;});
    }}>{t('home.customize.action')}</Button>
    {!inline && <p>{t('next.home.customizeDescription')}</p>}
    {opened && opened.service === service && opened.binding.isCurrent() && <Suspense fallback={null}>
      <LazyHomeCustomizeDialog controller={opened.controller} createSavedViews={opened.binding.createSavedViews} isCurrent={opened.binding.isCurrent} copy={opened.copy} onClose={close} returnFocusRef={trigger}/>
    </Suspense>}
  </div>;
}
