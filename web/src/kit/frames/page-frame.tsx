import type {ReactNode} from 'react';
import {Button} from '../controls';
import type {IconName} from '../Icon';
import {StateLayout, type StateAction, type StateDetails, type StateRetry, type StateTone} from '../states';
import styles from './frames.module.css';

export type FrameBack = Readonly<{label: string; onPress: () => void}>;

export function FrameBackButton({back}: {back: FrameBack}) {
  return <Button variant="text" size="small" icon="i-left" className={styles.back} onClick={back.onPress}>{back.label}</Button>;
}

export type PageHeaderProps = Readonly<{
  title: string;
  /** A page that was pushed: Back on its own line, named after the page it returns to. */
  back?: FrameBack;
  /** Header actions (Filters, sort), beside the title. */
  trailing?: ReactNode;
}>;
/** Rule 3, the one header of a page that is not a title page and not in a sheet. The title wraps and is never cut. */
export function PageHeader({title, back, trailing}: PageHeaderProps) {
  return <header className={styles.header} data-back={back ? true : undefined} data-owns-phone-header={back ? 'true' : undefined}>{back && <FrameBackButton back={back} />}<div className={styles.headerRow}><h1 className={styles.pageTitle}>{title}</h1>{trailing}</div></header>;
}

export type PageStateProps = Readonly<{
  icon: IconName; tone?: StateTone; title: string;
  /** One sentence: the flexible region. */
  body?: string;
  primaryAction?: StateAction; secondaryAction?: StateAction;
  retry?: StateRetry;
  /** The owner-only Details block. */
  details?: StateDetails;
  /** What still works: "Your downloads still play" (states 4a), between the retry line and the buttons. */
  downloads?: ReactNode;
  /** One paragraph under the buttons ("If the server is asleep…", states 4a, 5). */
  help?: ReactNode;
}>;
/** Under a frame's header (a library's title and tabs, a page's title) the state fills the room the frame leaves and its words
 * start a header gap below the header; at the whole page's 170 from the top they were cut off under a library header. */
const pageStateRegion = {flex: '1 1 auto', height: 'auto'} as const;
const pageStateContent = {top: 'var(--frame-header-gap)', transform: 'none', maxHeight: 'calc(100% - 2 * var(--frame-header-gap))'} as const;
/** Frame 9: the whole page can't load, or is waiting the first time. Once per screen, in place of the page. */
export function PageStateFrame({primaryAction, secondaryAction, downloads, belowHeader = false, ...state}: PageStateProps & Readonly<{belowHeader?: boolean}>) {
  return <StateLayout {...state} primary={primaryAction} secondary={secondaryAction} style={belowHeader ? pageStateRegion : undefined} contentStyle={belowHeader ? pageStateContent : undefined}>{downloads}</StateLayout>;
}
