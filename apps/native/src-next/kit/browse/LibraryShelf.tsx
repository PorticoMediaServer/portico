import React, {type ReactNode} from 'react';
import {View, type LayoutChangeEvent, type ViewProps} from 'react-native';
import type Animated from 'react-native-reanimated';
import type {AnimatedRef} from 'react-native-reanimated';
import {Row} from '../layout';
import {cardCaptionHeight} from '../cards/caption-metrics';
import {useTheme} from '../theme';
import type {RowProps} from '../layout/Row';
import type {LayoutItemContext} from '../layout/types';

const noSelection = {active: false, isSelected: () => false, onToggle: () => {}, onEnter: () => {}};

export function LibraryShelf<T>({title, items, shape, getKey, onVisibleRange, onSeeAll, onRepeatingChange, onLayout, focus, renderItem}: {
  title: string; items: readonly T[]; shape: 'wide' | 'square' | 'poster'; getKey: (item: T) => string;
  focus?: RowProps<T>['focus'];
  onVisibleRange: (first: number, last: number) => void; onSeeAll?: () => void;
  onRepeatingChange?: (repeating: boolean) => void;
  onLayout?: ViewProps['onLayout'];
  renderItem: (item: T, context: LayoutItemContext, width: number, onCaptionLayout?: (height: number) => void) => ReactNode;
}) {
  const theme = useTheme(), card = theme.spec.card, width = card.width[shape][theme.column];
  const [measuredCaption, setMeasuredCaption] = React.useState(0);
  const onCaptionLayout = React.useCallback((height: number) => setMeasuredCaption(previous => Math.max(previous, height)), []);
  // cardCaptionHeight already scales by theme.fontScale. On TV, keep row geometry strictly deterministic
  // (no async onCaptionLayout height mutations) and do not pass captionHeight to Row again (which would
  // multiply by fontScale a second time via captionItemHeight).
  const deterministicCaption = cardCaptionHeight(theme, 2);
  const caption = theme.isTV ? deterministicCaption : Math.max(deterministicCaption, measuredCaption);
  const captionReporter = theme.isTV ? undefined : onCaptionLayout;
  const renderShelfItem = React.useCallback((item: T, context: LayoutItemContext) => renderItem(item, context, width, captionReporter), [captionReporter, renderItem, width]);
  const row = <Row title={title} items={items} selection={noSelection} itemWidth={width} itemHeight={width / card.aspect[shape] + caption} captionHeight={0}
    getKey={getKey} focus={focus} onVisibleRange={onVisibleRange} onSeeAll={onSeeAll} onRepeatingChange={onRepeatingChange}
    renderItem={renderShelfItem}/>;
  return onLayout ? <View collapsable={false} onLayout={onLayout}>{row}</View> : row;
}

export function useLibraryMixAnchor(scroll: AnimatedRef<Animated.ScrollView>, enabled: boolean) {
  const rows = React.useRef(0), mix = React.useRef<number | undefined>(undefined), done = React.useRef(false);
  React.useEffect(() => {if (!enabled) done.current = false;}, [enabled]);
  const reveal = React.useCallback(() => {
    if (!enabled || done.current || mix.current === undefined || !scroll.current) return;
    done.current = true;
    scroll.current.scrollTo({y: rows.current + mix.current, animated: false});
  }, [enabled, scroll]);
  return {reveal,
    rowsLayout: (event: LayoutChangeEvent) => {rows.current = event.nativeEvent.layout.y;},
    layout: (event: LayoutChangeEvent) => {mix.current = event.nativeEvent.layout.y; reveal();},
  };
}
