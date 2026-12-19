import type React from 'react';
import type {PressableProps, StyleProp, TextStyle, View, ViewStyle} from 'react-native';
import type {TypeStyle} from '@portico/design';
import type {IconName} from '../Icon';

/** `covered`: the layer the overlay was opened from is now under a route or the player (TV); the overlay closes and is not done. */
export type OverlayReason = 'close-button' | 'outside' | 'escape' | 'back' | 'action' | 'gesture' | 'covered';
export type FocusTarget = {focus?: () => void; requestTVFocus?: () => void};
export type FocusRef = React.RefObject<FocusTarget | null>;
export type SurfaceProps = {
  open: boolean;
  onOpenChange: (open: boolean, reason: OverlayReason) => void;
  title: React.ReactNode;
  headerContext?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  initialFocusRef?: FocusRef;
  returnFocusRef?: FocusRef;
  /** Opt out only when the caller owns original-route focus restoration. */
  restoreFocus?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  /** Replaces the title's complete type style, including normal line-height handling. */
  titleType?: TypeStyle;
  titleTextStyle?: StyleProp<TextStyle>;
  descriptionTextStyle?: StyleProp<TextStyle>;
  /** BottomSheet backdrop alpha; defaults to .64 unless a composition opts in. */
  backdropOpacity?: number;
};
export type DialogProps = SurfaceProps & {
  /** Disable only when the body owns its scrolling container (for example Select's FlatList). */
  scrollable?: boolean;
  size?: 'sm' | 'md' | 'lg';
  width?: number;
  placement?: 'center' | 'side';
  dismissOnOutsidePress?: boolean;
  dismissOnBack?: boolean;
  dismissOnGesture?: boolean;
  showClose?: boolean;
  /** Flat face colour; the drawn gradient face is replaced when supplied. */
  faceColor?: string;
  /** Complete scrim colour including its alpha; the platform default is used when absent. */
  scrimColor?: string;
  /** Space between the description and the footer; the platform default is used when absent. */
  footerMarginTop?: number;
};
export type SidePanelProps = SurfaceProps & {
  topInset?: number;
  width?: number;
  closeOnOutsidePress?: boolean;
  dismissOnBack?: boolean;
  showClose?: boolean;
  /** The title block's own spacing, where a panel is drawn as another kind of side panel than a menu sheet. */
  headerStyle?: StyleProp<ViewStyle>;
  /** TV-only authored canvas; style applies inside its uniformly scaled physical portal. */
  logicalCanvas?: {width: number; height: number};
};
export type BottomSheetProps = SurfaceProps & {
  /** A shell-root caller can retain the same content in its own window. */
  host?: 'modal' | 'inline';
  /** Inline Settings becomes an ordinary pane at wider widths without reparenting its edits. */
  presentation?: 'sheet' | 'page';
  /** Called once the closing surface has finished its exit and left the tree. */
  onExited?: () => void;
  /** A custom header can draw its own grabber within its authored height. */
  showGrabber?: boolean;
  /** Visible heights in points, sorted by the component. The controlled detent is an index. */
  detents?: readonly number[];
  width?: number;
  detent?: number;
  defaultDetent?: number;
  onDetentChange?: (index: number) => void;
  dismissOnOutsidePress?: boolean;
  dismissOnBack?: boolean;
  dismissOnGesture?: boolean;
  scrollable?: boolean;
  /** With `scrollable` off: the content scrolls and clears the bottom itself (Settings' list), so the sheet adds no
   * bottom room round it and the list runs under the home indicator, as phone-app 21 draws it. */
  contentClearsBottom?: boolean;
  /** Inset phone sheet content horizontally to align with the standard header (20pt); tablet and TV side sheets already pad their body. */
  contentInset?: boolean;
  showClose?: boolean;
  fitContent?: boolean;
  /** Content clearance above a fixed footer; defaults to 16 points. */
  contentFooterGap?: number;
  /** Text-entry sheets move content and footer together above the native keyboard. */
  keyboardAvoiding?: boolean;
  /** Authored footer padding; bottom includes the actual safe area minimum. */
  footerPadding?: {top: number; bottom: number; keyboardBottom: number};
  /** Footer divider is present unless the authored surface omits it. */
  showFooterSeparator?: boolean;
  headerAction?: React.ReactNode;
  /** Replaces only the standard heading row; context and sheet gestures remain. */
  headerContent?: React.ReactNode;
};
export type PopoverProps = SurfaceProps & {
  anchorRef: React.RefObject<View | null>;
  width?: number;
  /** The surface takes its content's width between `width` and this (packages/design `popoverWidth`). */
  maxWidth?: number;
  modal?: boolean;
  /** Native focus containment can hold an in-window TV menu independently of window modality. */
  holdFocus?: boolean;
  showTitle?: boolean;
  backdropOpacity?: number;
  placement?: 'bottom-start' | 'bottom-center' | 'bottom-end' | 'top-start' | 'top-center' | 'top-end' | 'right-end';
  offset?: number;
  /** Cross-axis adjustment in the authored surface's points; positive moves down. */
  alignOffset?: number;
  dismissOnOutsidePress?: boolean;
};
export type MenuAction = {
  id: string;
  label: React.ReactNode;
  icon?: IconName;
  description?: React.ReactNode;
  trailing?: React.ReactNode;
  selected?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  tone?: 'default' | 'owner';
  /** A nested picker can replace the menu without closing it. */
  closeOnSelect?: boolean;
  onSelect: () => void;
};
export type MenuEntry = MenuAction | {id: string; separator: true} | {id: string; section: true; label: React.ReactNode; tone?: 'default' | 'owner'};
export type MenuProps = Omit<SurfaceProps, 'children' | 'headerContext'> & {
  items: readonly MenuEntry[];
  anchorRef?: React.RefObject<View | null>;
  width?: number;
  presentation?: 'anchored' | 'sheet' | 'sideSheet';
  placement?: PopoverProps['placement'];
  offset?: number;
  alignOffset?: number;
  initialFocusId?: string;
  secondaryTitle?: React.ReactNode;
  context?: React.ReactNode;
  /** A touch sheet's shape; the frames draw two, so the caller picks by the frame it follows.
   * - `list` (default): a card's menu (select.html 1, "Press and hold"): its own heading (`touchHeader`), a flat list of
   *   rows with bare icons, an owner card at the end.
   * - `groups`: a title page's own ⋯ (phone-detail 9, 10): the title with its secondary line and Done, the runs between
   *   separators as raised card groups with icon tiles, an owner section as its label over an accent-outlined card.
   * Popovers and TV's side sheet keep their own forms either way. */
  form?: 'list' | 'groups';
};
export type MenuRowProps = Omit<PressableProps, 'children' | 'hasTVPreferredFocus'> & {
  /** TV: take focus once when this becomes true (TV-FOCUS-REVIEW step 4). */
  preferredFocus?: boolean;
  focusId?: string;
  label: React.ReactNode;
  icon?: IconName;
  description?: React.ReactNode;
  selected?: boolean;
  destructive?: boolean;
  tone?: 'default' | 'owner';
  trailing?: React.ReactNode;
  variant?: 'compact' | 'grouped' | 'tv';
  onMenu?: () => void;
};
export type ToastMessage = {
  id: string;
  message: React.ReactNode;
  accessibilityLabel?: string;
  icon?: IconName;
  leading?: React.ReactNode;
  action?: {label: string; onPress: () => void};
  /** Explicit TV compositions with an authored Undo action opt in. */
  actionOnTV?: boolean;
  durationMs?: number;
};
export type ToastDismissReason = 'timeout' | 'gesture' | 'action' | 'accessibility';
export type ToastProps = ToastMessage & {
  onDismiss: (id: string, reason: ToastDismissReason) => void;
  onPauseChange?: (paused: boolean, reason?: 'touch' | 'focus' | 'gesture') => void;
  testID?: string;
};
export type ToastHostProps = {
  toast: ToastMessage | null;
  onDismiss: (id: string, reason: ToastDismissReason) => void;
  /** Height of tab bar or dock, excluding the safe-area inset. */
  bottomOffset?: number;
  /** Optional presentation-only clearance: the top of whatever actually occupies the
   * bottom of this screen, measured from the viewport bottom. Omitted by every
   * existing caller, which then keeps the original bottomOffset + safe area + 12. */
  obstructionTop?: number;
  topOffset?: number;
  /** R12: inside the player a wider form stands the card at the start (desktop-player), not centred. */
  placement?: 'player';
  testID?: string;
};
export type BannerProps = {
  message: React.ReactNode;
  accessibilityLabel?: string;
  variant?: 'quiet' | 'notice';
  tone?: 'info' | 'warning' | 'error' | 'success';
  icon?: IconName;
  action?: {label: string; onPress: () => void};
  visible?: boolean;
  placement?: 'overlay' | 'inline';
  topInset?: number;
  testID?: string;
};
