import React, {useRef, type Ref, type RefObject} from 'react';
import {Text, View} from 'react-native';
import {frameSpec} from '@portico/design';
import type {IconName} from '../Icon';
import {alpha} from '../shell/visual';
import {useTheme} from '../theme';
import {Button, ResumeButton} from './Button';

/** One button after the primary. */
export type RowAction = Readonly<{icon: IconName; label: string;
  /** Called with the button itself, so a menu it opens can be anchored to it (a tablet's menus are anchored). */
  onPress: (anchor?: RefObject<View | null>) => void; disabled?: boolean; testID?: string;
  /** Anchor for the action's own sheet or popover. */
  anchorRef?: Ref<View>;
  /** Shown with its label where there is room (a tablet on its side and TV): Start over, My List, Shuffle. Round elsewhere. */
  labelled?: boolean;
  /** The words drawn on a labelled button when they are shorter than `label` (tablet f6, tv-detail 2: "My List", "Watched");
   * `label` stays its spoken name ("Add to My List"). */
  shortLabel?: string;
  /** On (in My List, watched, a favourite): tinted in the accent (phone-detail d1 frame 3). */
  active?: boolean;
  /** Also on a title page's collapsed bar, after the primary (desktop-detail f3: Play and +). */
  pinned?: boolean;
  /** Drawn only on a tablet on its side and TV. On a phone and an upright tablet it is in More, so the primary keeps the
   * room for its label (phone-detail d1: Play, My List, Download, More; Watched is in More). */
  wide?: boolean;
  /** Shares the row with the primary at its width, labelled, on a phone and an upright tablet too (phone-app frames 13 and
   * 15b: Play and Shuffle side by side, then the round buttons). */
  split?: boolean}>;
/** The one flexible button. With `progress` it is drawn as Resume, the played part along its lower edge and the time
 * left beside its label; with `startOver` that is the button after it. */
export type RowPrimary = Omit<RowAction, 'labelled' | 'pinned' | 'wide' | 'onPress'> & Readonly<{onPress: () => void; progress?: number; remaining?: string; startOver?: Readonly<{label: string; onPress: () => void}>;
  /** The focus id the page starts on. */
  focusId?: string}>;
export type ActionRowProps = Readonly<{primary?: RowPrimary; actions?: readonly RowAction[];
  /** The primary's own view: a TV title page's frame points a focus guide at it (tvOS moves only to what is on screen). */
  primaryRef?: Ref<View>;
  /** The page is still loading: every button keeps its place, none can be pressed, and the primary can still take focus. */
  loading?: boolean}>;

/**
 * A row of buttons, primary first, as the mock-ups draw it per form (`frameSpec.actionRow`). Never more than one line:
 * - a phone: the primary takes the room the round buttons leave; every other button is a round
 *   glass disc of the hero button's height; a `wide` action is not drawn (it is in More);
 * - an upright tablet: the same, centred, with the primary at its own width;
 * - both put the time left and Start over on a line of their own under the row: beside Resume they would leave its
 *   label no room;
 * - a tablet on its side: from the start, the primary, Start over, then each action, labelled where it
 *   says so; a label that does not fit takes a second line inside its button, it is never cut;
 * - TV: as a tablet on its side, one line 72 high with the gap of 18, except that an
 *   extra (`wide`) action such as Watched is a round disc there, like More: only Start over and My List carry words.
 */
export function ActionRow({primary, actions = [], loading = false, primaryRef}: ActionRowProps) {
  const theme = useTheme(), spec = frameSpec.actionRow, {form} = theme;
  const stacked = form === 'phone' || form === 'medium', height = theme.spec.button.hero.height[theme.column];
  const side = (action: RowAction) => <SideButton key={action.testID ?? action.label} action={action}
    labelled={Boolean((action.split && stacked) || (action.labelled && !stacked && !(form === 'tv' && action.wide)))}
    style={action.split && stacked ? shared : undefined} round={{width: height, height}} disabled={action.disabled || loading}/>;
  const width = spec.primaryWidth[form];
  // A split row (frames 13, 15b) halves its width between the primary and the split action, whatever their labels say.
  // No side padding on either: their words are centred, and padding would count towards one half (on Android a glass
  // button pads its inner face, the primary its own box), leaving the halves unequal.
  const split = stacked && actions.some(action => action.split), shared = {flex: 1, flexBasis: 0, paddingHorizontal: 0};
  const lead = primary && {icon: primary.icon, disabled: primary.disabled || loading, onPress: primary.onPress, testID: primary.testID, focusId: primary.focusId ?? primary.testID,
    focusableWhenDisabled: loading, align: stacked ? 'stretch' as const : 'start' as const, style: split ? shared : form === 'phone' ? {flex: 1} : width ? {width} : undefined};
  // While loading the row keeps its buttons but says nothing it does not know yet (the time left).
  const startOver = loading ? undefined : primary?.startOver;
  const row = <View style={{minHeight: height, alignSelf: stacked ? 'stretch' : undefined, flexDirection: 'row', alignItems: 'center', justifyContent: stacked ? 'center' : 'flex-start', gap: spec.gap[form]}}>
    {lead && (primary.progress !== undefined && !loading
      ? <ResumeButton {...lead} ref={primaryRef} size="hero" progress={primary.progress} remaining={stacked && startOver ? undefined : primary.remaining}>{primary.label}</ResumeButton>
      : <Button {...lead} ref={primaryRef} variant="primary" size="hero">{primary.label}</Button>)}
    {startOver && !stacked && <Button focusId="start-over" variant="glass" size="hero" icon="i-restart"
      onPress={startOver.onPress}>{startOver.label}</Button>}
    {actions.filter(action => !action.wide || !stacked).map(side)}
  </View>;
  if (!startOver || !stacked) return row;
  return <View style={{alignSelf: 'stretch', gap: theme.space.tight}}>
    {row}
    <View style={{flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm}}>
      <Text style={[theme.type.captionStrong, {flexShrink: 1, color: theme.colors.textSecondary}]}>{primary?.remaining}</Text>
      <Button focusId="start-over" variant="link" size="xs" icon="i-restart" onPress={startOver.onPress}>{startOver.label}</Button>
    </View>
  </View>;
}

/** One button after the primary; it hands itself to its action, so a menu it opens is anchored to it. */
function SideButton({action, labelled, style, round, disabled}: Readonly<{action: RowAction; labelled: boolean; style?: object; round: {width: number; height: number}; disabled: boolean}>) {
  const theme = useTheme(), ref = useRef<View>(null), press = () => action.onPress(ref);
  const setRef = (node: View | null) => {
    ref.current = node;
    const outer = action.anchorRef;
    if (typeof outer === 'function') outer(node);
    else if (outer && 'current' in outer) (outer as {current: View | null}).current = node;
  };
  return labelled
    ? <Button ref={setRef} focusId={action.testID ?? action.label} variant="glass" size="hero" icon={action.icon} style={style} accessibilityState={{selected: action.active}} iconColor={action.active ? theme.colors.accentStrong : undefined} disabled={disabled} onPress={press} testID={action.testID}
      accessibilityLabel={action.shortLabel ? action.label : undefined}>{action.shortLabel ?? action.label}</Button>
    : <Button ref={setRef} focusId={action.testID ?? action.label} variant="glass" size="hero" iconOnly icon={action.icon} accessibilityLabel={action.label} accessibilityState={{selected: action.active}} iconColor={action.active ? theme.colors.accentStrong : undefined} disabled={disabled} onPress={press} testID={action.testID}
      style={[round, action.active && {backgroundColor: alpha(theme.colors.accentStrong, 0.18)}]}/>;
}
