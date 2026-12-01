import {Fragment} from 'react';
import {locale} from './text';
import styles from './detail.module.css';

export function GenreNames({names, onOpen, limit, middot = false}: {names: readonly string[]; onOpen?: (genre: string) => void; limit?: number; middot?: boolean}) {
  const list = limit !== undefined ? names.slice(0, limit) : names;
  if (middot) {
    return <>{list.map((name, index) => <Fragment key={`${name}-${index}`}>
      {index > 0 && <span className={styles.factDot} aria-hidden="true">·</span>}
      {onOpen ? <button type="button" className={styles.inlineLink} onClick={() => onOpen(name)}>{name}</button> : name}
    </Fragment>)}</>;
  }
  return <>{new Intl.ListFormat(locale(), {type: 'unit', style: 'long'}).formatToParts(list).map((part, index) => part.type === 'element' && onOpen
    ? <button key={index} type="button" className={styles.inlineLink} onClick={() => onOpen(part.value)}>{part.value}</button>
    : <Fragment key={index}>{part.value}</Fragment>)}</>;
}
