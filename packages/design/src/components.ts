/**
 * Portico component specification.
 *
 * Exact measurements and states for the shared primitives, so web
 * (`web/src/kit`) and native (`apps/native/src-next/kit`) build the
 * same components. Numbers are CSS px on web and points on iOS/iPadOS; the
 * `tv` column is design pixels on the 1920×1080 ten-foot canvas. Colours are
 * token names from `colors` (never literals). The prose rules are in
 * `packages/design/COMPONENTS.md`.
 *
 * Platform columns: `web` (desktop/tablet browsers), `phone` (iPhone and
 * phone-width web), `tablet` (iPad), `tv` (Apple TV, Android TV).
 */
import type {ColorToken, TypeRole} from './index.ts';
import {emphasis, formSizes, iconClass, type ByForm} from './scale.ts';

type Platforms<T> = Readonly<{web: T; phone: T; tablet: T; tv: T}>;
const all = <T>(web: T, phone: T, tablet: T, tv: T): Platforms<T> => ({web, phone, tablet, tv});
const same = <T>(value: T, tv: T): Platforms<T> => all(value, value, value, tv);
/** A form-scale role (scale.ts) as this file's columns: `tablet` is the expanded tablet's. The sizes that follow the
 * form are written once, in `formSizes`; a part that draws `medium` differently reads the form scale itself. */
const scaled = <T>(role: ByForm<T>): Platforms<T> => all(role.web, role.phone, role.expanded, role.tv);

export type Fill = Readonly<{background: ColorToken | 'transparent'; backgroundAlpha?: number; foreground: ColorToken; border?: ColorToken; borderAlpha?: number}>;

/** Focus: one system per control (PC-VISUAL §8.4–8.5). Web/iPad pointer: a ring; TV: ring + scale. */
export const focus = {
  ringWidth: same(3, 4),
  ringColor: 'focus' as ColorToken,
  /** Free-standing controls (buttons, chips, switches, card art). */
  offsetOuter: all(3, 2, 2, 4),
  /** Items inside a container (rows, menu items, tabs, segments, table rows). */
  offsetInner: same(-3, -4),
  /** Only television scales on focus. */
  /** R1, TV: a focused row (settings, panel, menu, queue) keeps its size and draws the ring inside its own edges over this
   * much of the text colour. */
  rowFillAlpha: .1,
  /** R1, TV: inset for an active indicator pill inside a TV row so it clears the 4px white inner focus ring + 4px ink gap (8px total) with a 4px margin. */
  rowIndicatorInset: 12,
  scale: {button: same(1, 1.05), row: same(1, 1.02), card: same(1, 1.08), chip: same(1, 1.05), field: same(1, 1)},
  /** Never add a fill as well as the ring on keyboard focus; hover may change the fill. */
  fillOnFocus: false,
  glow: {color: 'accentStrong' as ColorToken, alpha: 0.45, x: 0, y: 0, blur: 20, spread: 0},
  durationMs: 120,
  exactlyOneOnTv: true,
} as const;

/** R1, TV: the room a focused control needs round its own box so no scroller or clipping card cuts its focus: its growth
 * on focus, plus its outer ring and its glow's visible tail on each side. Every TV scroller or card that holds focusables
 * gives this room and takes it back with negative margins, so the layout does not move. A row (`kind: 'row'`) draws its
 * ring inside itself and does not grow, so only its glow needs room; a field suppresses glow, so only its ring does. */
export function tvFocusRoom(width: number, height: number, kind: keyof typeof focus.scale): Readonly<{side: number; top: number; bottom: number}> {
  const scale = kind === 'row' ? 1 : focus.scale[kind].tv, ring = kind === 'row' ? 0 : (focus.offsetOuter.tv + focus.ringWidth.tv) * scale;
  const glow = kind === 'field' && !field.focusGlow ? 0 : Math.max(0, focus.glow.blur * 1.25 + focus.glow.spread) * scale;
  const growX = width * (scale - 1) / 2, growY = height * (scale - 1) / 2;
  const edgeX = ring + glow + Math.abs(focus.glow.x) * scale;
  const edgeTop = ring + Math.max(0, glow - focus.glow.y * scale);
  const edgeBottom = ring + Math.max(0, glow + focus.glow.y * scale);
  return {side: Math.ceil(growX + edgeX), top: Math.ceil(growY + edgeTop), bottom: Math.ceil(growY + edgeBottom)};
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive' | 'link';
export type ButtonSize = 'sm' | 'md' | 'lg';
export type ButtonState = 'rest' | 'hover' | 'pressed' | 'selected' | 'disabled';

/** Buttons (CON-13, CON-14, §4.7). On TV nothing focusable is below 64 px (APL-SYS-01), so `sm` and `md` share a height there. */
export const button = {
  height: {sm: all(32, 32, 32, 64), md: all(40, 44, 44, 64), lg: all(48, 50, 50, 72)} as Readonly<Record<ButtonSize, Platforms<number>>>,
  /** Minimum hit area; a 32 px/pt `sm` button extends its hit area to this on touch. */
  minHit: all(32, 44, 44, 64),
  paddingX: {sm: same(12, 20), md: same(16, 28), lg: same(24, 40)} as Readonly<Record<ButtonSize, Platforms<number>>>,
  gap: same(8, 12),
  icon: {sm: same(16, 26), md: same(18, 30), lg: same(20, 32)} as Readonly<Record<ButtonSize, Platforms<number>>>,
  label: {sm: 'captionStrong', md: 'bodyStrong', lg: 'bodyStrong'} as Readonly<Record<ButtonSize, TypeRole>>,
  /** Sizes use drawn radii; hero geometry has its own platform columns. */
  radius: all(10, 10, 10, 14),
  hero: {height: scaled(formSizes.button.standard.height), radius: scaled(formSizes.button.standard.radius), paddingX: scaled(formSizes.button.standard.paddingX), gap: scaled(formSizes.button.standard.gap), icon: scaled(formSizes.button.standard.icon), label: 'button' as TypeRole},
  compact: {height: 46, radius: 12, paddingX: 26, gap: 10, label: 'compactButton' as TypeRole},
  phoneMockGap: 10,
  glass: {color: 'text' as ColorToken, alpha: 0.14, hoverAlpha: 0.22, focusedTvAlpha: 0.28, blur: 20, nativeBlur: {phone: true, appleTv: true, androidTv: false, fireTv: false}, fallback: {background: 'text' as ColorToken, backgroundAlpha: 0.14}},
  /** Icon-only buttons are square (width = height) and always carry a label (tooltip on web, accessibilityLabel on Apple). */
  iconOnlySquare: true,
  variants: {
    primary: {rest: {background: 'text', foreground: 'ink'}, hover: {background: 'white', foreground: 'ink'}, pressed: {background: 'text', foreground: 'ink'}, selected: {background: 'text', foreground: 'ink'}, disabled: {background: 'text', foreground: 'ink'}},
    secondary: {rest: {background: 'text', backgroundAlpha: 0.14, foreground: 'text'}, hover: {background: 'text', backgroundAlpha: 0.22, foreground: 'text'}, pressed: {background: 'text', backgroundAlpha: 0.14, foreground: 'text'}, selected: {background: 'accent', backgroundAlpha: 0.28, foreground: 'text', border: 'accent', borderAlpha: 0.45}, disabled: {background: 'text', backgroundAlpha: 0.14, foreground: 'text'}},
    ghost: {rest: {background: 'transparent', foreground: 'textSecondary'}, hover: {background: 'raisedHigh', foreground: 'text'}, pressed: {background: 'raised', foreground: 'text'}, selected: {background: 'accent', backgroundAlpha: 0.16, foreground: 'text'}, disabled: {background: 'transparent', foreground: 'textSecondary'}},
    destructive: {rest: {background: 'danger', backgroundAlpha: 0.12, foreground: 'danger', border: 'danger', borderAlpha: 0.3}, hover: {background: 'danger', backgroundAlpha: 0.16, foreground: 'danger', border: 'danger', borderAlpha: 0.45}, pressed: {background: 'danger', backgroundAlpha: 0.18, foreground: 'danger', border: 'danger', borderAlpha: 0.45}, selected: {background: 'danger', backgroundAlpha: 0.16, foreground: 'danger'}, disabled: {background: 'danger', backgroundAlpha: 0.12, foreground: 'danger'}},
    link: {rest: {background: 'transparent', foreground: 'accent'}, hover: {background: 'transparent', foreground: 'accentStrong'}, pressed: {background: 'transparent', foreground: 'accent'}, selected: {background: 'transparent', foreground: 'accentStrong'}, disabled: {background: 'transparent', foreground: 'accent'}},
  } as Readonly<Record<ButtonVariant, Readonly<Record<ButtonState, Fill>>>>,
  disabledOpacity: 0.45,
  tvDisabledPrimary: {background: 'text', backgroundAlpha: 0.16, foreground: 'textTertiary'} satisfies Fill,
  /** Link press is shown by an underline, not a darker blue (accentDeep text fails contrast on dark surfaces). */
  /** Press feedback: web/phone scale 0.97; TV uses focus scale instead. */
  pressedScale: same(0.97, 1),
  /** Loading keeps the geometry and the label; a spinner the size of the icon replaces the leading icon. Labels never change to "Saving…". */
  loading: {keepsLabel: true, spinnerSize: 'icon'},
} as const;

/**
 * Player transport controls (TV-PLAYER-02): round, icon-only. `primary` is Play/Pause; `control`
 * is everything beside it (skip, previous/next, captions). TV: 72 px with 40 px icons, 88 px Play/Pause.
 */
export const transport = {
  /** R4: every transport glyph is the `primary` icon class's size; the discs keep their own. */
  control: {size: all(48, 48, 48, 72), icon: scaled(iconClass.primary.size)},
  primary: {size: all(62, 76, 72, 88), icon: scaled(iconClass.primary.size)},
  gap: all(14, 16, 20, 32),
} as const;

/** Text fields (X-11, PC-VISUAL §11). */
export const field = {
  height: all(40, 44, 44, 84),
  paddingX: same(12, 28),
  radius: same(8, 16),
  fill: {rest: 'raised', hover: 'raisedHigh', focus: 'raisedHigh', disabled: 'raised'} as Readonly<Record<string, ColorToken>>,
  border: {rest: 'lineControl', hover: 'lineControl', focus: 'accent', invalid: 'danger'} as Readonly<Record<string, ColorToken>>,
  borderWidth: same(1, 2),
  text: 'body' as TypeRole,
  placeholder: 'placeholder' as ColorToken,
  label: {role: 'captionStrong' as TypeRole, color: 'textSecondary' as ColorToken, gap: same(8, 8)},
  help: {role: 'caption' as TypeRole, color: 'textTertiary' as ColorToken},
  /** The error line under a field or above a form (design/ui-v1 `.help.err`: 13/600 in danger; 6 px under
   * what it is about, 14 px before what follows when it heads a form). Native draws it once, `kit/controls/FormError`. */
  error: {role: 'captionStrong' as TypeRole, color: 'danger' as ColorToken, icon: 'error', gap: same(6, 10), blockGap: same(14, 20)},
  /** Keyboard focus shows the focus ring (focus.offsetOuter) on top of the accent border. No glow. */
  focusGlow: false,
  tv: {rest: {background: 'ink', backgroundAlpha: 0.62, foreground: 'text'} satisfies Fill,
    value: 'fieldValue' as TypeRole, placeholder: 'fieldPlaceholder' as TypeRole, label: 'fieldLabel' as TypeRole,
    muted: 'textTertiary' as ColorToken, labelGap: 12},
  search: {height: all(80, 44, 44, 80), radius: all(18, 12, 12, 16), paddingX: all(26, 12, 12, 24), gap: all(18, 10, 10, 16), focusRing: 4, focusAlpha: 0.16},
  /** The Search page's own field, where it is larger than a find field: a tablet's is tablet.html `.sf`, 64 high, corners 16, 20 in, 14 between. */
  searchPage: {height: all(80, 44, 64, 80), radius: all(18, 12, 16, 16), paddingX: all(26, 12, 20, 24), gap: all(18, 10, 14, 16)},
  /** TV: the small find field over a list (tv.html `.s-find`, Settings): a plain fill, no outline, at rest. */
  findTV: {height: 64, radius: 14, paddingX: 20, gap: 16, icon: 26, fillAlpha: 0.06, type: 'meta' as TypeRole},
} as const;

/** connect36 / auth8: one TV account column, title and form rhythm. */
export const tvAccount = {column: 900, fieldsWidth: 860, titleGap: 22, ledeGap: 48, eyebrowGap: 14, fieldGap: 22, actionGap: 20, beforeActionsGap: 32,
  wordmark: {top: 72, width: 174, height: 40}, footerBottom: 64,
  /** connect24 .sgr .si: a server or certificate row's glyph sits in its own tile. */
  rowIcon: {box: 52, radius: 14, glyph: 28},
  /** connect 35 to 38, a Portico Account with nowhere to go yet: the page's column starts at the TV gutter (200) under a top of
   * 96, its lede at most 1000 wide; the two doors are 440 high with a 76 glyph chip and the set-up door's 220 code; the
   * invitation's fields and keyboard are 860 wide with the help 100 beside them; the offline servers' list is 1300 wide. The title
   * sits 6 over the lede and a notice 30 under it; the links under the doors stand 96 apart so a focus ring never covers a neighbour.
   * Under a notice (connect 38) the doors are 400 high with a 180 code, so the links stay inside the safe area. */
  wide: {left: 200, top: 96, right: 96, ledeMax: 1000, titleGap: 6, noticeGap: 30, sectionGap: 32, linkGap: 96,
    door: {height: 440, padding: 48, radius: 28, chip: 76, glyph: 34, code: 220, codePad: 16, codeRise: 40, gap: 40, short: {height: 400, code: 180}},
    form: {width: 860, helpGap: 100, keyColumns: 9}, list: {width: 1300, gap: 16}},
  /** connect-24 on TV: the Switch server Settings page's chooser reaches this far down the page, beside every row of the list. */
  settingsPanelMinHeight: 720} as const;

/** R11, TV key hints (tv.html, tv-detail, tv-player, tv-more `.key-cap` and `.hint`): a key cap 36 high with its key in
 * the badge role, then what the key does in the caption role, quieter than the cap. */
export const keyHints = {cap: {height: 36, minWidth: 44, paddingX: 10, radius: 9, border: 1.5, borderAlpha: .3, role: 'badge' as TypeRole, color: 'textSecondary' as ColorToken},
  label: {role: 'captionStrong' as TypeRole, color: 'textTertiary' as ColorToken}, keyGap: 12} as const;

/** Drawn switch geometry; focus/interaction belongs to the containing row on TV. */
export const toggle = {
  track: {width: all(38, 48, 48, 56), height: all(22, 29, 29, 32)},
  thumb: all(16, 23, 23, 24),
  inset: same(3, 4),
  on: {track: 'accent', thumb: 'text'} as Readonly<Record<string, ColorToken>>,
  off: {track: 'raisedBright', trackAlpha: 1, thumb: 'textTertiary'},
  disabledOpacity: 0.45,
  /** A row with a switch toggles when the row is pressed; role = switch; the accessible name never changes with state ("Show X on Home"). */
  wholeRowToggles: true,
  motionMs: 120,
  compact: {track: {width: 38, height: 22}, thumb: 16, inset: 3},
  phone: {track: {width: 48, height: 29}, thumb: 23, inset: 3, onLeft: 22},
} as const;

/** Chips: quick filters and removable filter tokens (CON-13 browse bar). */
export const chip = {
  height: scaled(formSizes.row.chip), minHit: all(40, 44, 44, 64), paddingX: all(16, 13, 16, 26), gap: all(8, 6, 8, 10), icon: same(16, 24),
  radius: all(10, 9, 9, 14), label: 'chip' as TypeRole,
  rest: {background: 'raisedHigh', foreground: 'text'} as Fill,
  hover: {background: 'raisedBright', foreground: 'text'} as Fill,
  selected: {background: 'accent', backgroundAlpha: 0.28, foreground: 'text', border: 'accent'} as Fill,
  selectedTv: {background: 'accent', backgroundAlpha: 0.24, foreground: 'text', border: 'accentStrong', borderAlpha: 0.7} as Fill,
  removableIcon: 'close', barGap: same(8, 12),
  quickFilter: {height: 40, radius: 20, paddingX: 15, gap: 7},
  facet: {height: all(34, 34, 34, 56), radius: all(17, 17, 17, 12), paddingX: same(12, 20)},
} as const;

/** Segmented control (peer choices, 2–5 options). */
export const segmented = {
  height: all(32, 32, 32, 64),
  /** Touch: the 32 pt control extends its hit area vertically to 44. */
  minHit: all(32, 44, 44, 64),
  padding: same(4, 4),
  radius: same(8, 14),
  segmentRadius: same(6, 10),
  track: 'raisedSoft' as ColorToken,
  selected: {background: 'text', backgroundAlpha: 0.16, foreground: 'text'} as Fill,
  browseSelected: {background: 'raisedBright', foreground: 'text'} as Fill,
  rest: {background: 'transparent', foreground: 'textTertiary'} as Fill,
  label: 'captionStrong' as TypeRole,
} as const;

export type RowVariant = 'navigation' | 'value' | 'toggle' | 'action' | 'menu' | 'static' | 'media';

/** Rows and grouped lists (CON-04/05/08/09/10/11, §4.2). */
export const row = {
  minHeight: {single: all(48, 44, 44, 64), withSubtitle: all(64, 56, 56, 80), media: all(64, 64, 64, 96)},
  paddingX: all(16, 12, 16, 20),
  paddingY: same(8, 12),
  leadingBox: same(24, 32),
  leadingIcon: all(20, 22, 22, 30),
  leadingGap: same(12, 20),
  /** Row artwork width. Phone/iPad/TV columns are the Apple sizes tuned on 17 Sep (episode stills 116 / 220). */
  artwork: {poster: all(40, 52, 52, 96), square: all(48, 52, 52, 96), landscape: all(96, 116, 116, 220)},
  title: 'bodyStrong' as TypeRole,
  subtitle: {role: 'caption' as TypeRole, color: 'textTertiary' as ColorToken, lines: {settings: 3, media: 1}},
  trailing: {
    navigation: {glyph: 'forward', size: same(16, 24), color: 'textTertiary'},
    value: {text: 'textSecondary', glyph: 'chevronUpDown', size: same(16, 24)},
    toggle: {control: 'toggle'},
    action: {glyph: null, title: 'accent'},
    destructive: {glyph: null, title: 'danger'},
    menu: {glyph: 'more', size: same(18, 26), color: 'textTertiary'},
    static: {glyph: null, focusable: false},
  },
  hover: {background: 'raisedHigh' as ColorToken},
  selected: {background: 'accent' as ColorToken, backgroundAlpha: 0.16},
  /** One group = one surface; rows are never individually bordered (PC-VISUAL §12.5). */
  group: {
    radius: all(10, 14, 14, 18),
    background: 'raised' as ColorToken,
    border: 'lineSoft' as ColorToken,
    separator: 'lineSoft' as ColorToken,
    /** The separator starts where the row's text starts (paddingX + leadingBox + leadingGap when there is a leading element). */
    separatorInsetToText: true,
    header: {role: 'label' as TypeRole, color: 'textTertiary' as ColorToken, gapBelow: same(8, 12)},
    footer: {role: 'caption' as TypeRole, color: 'textTertiary' as ColorToken, gapAbove: same(8, 12)},
    gapBetweenGroups: same(24, 40),
  },
} as const;

export type OverlayKind = 'form' | 'picker' | 'acknowledge';

/** Sheets and dialogs (CON-01, CON-02, CON-29, §4.1). */
export const overlay = {
  surface: 'raised' as ColorToken,
  /** Only desktop web with working backdrop blur may use `overlaySurfaceTranslucent`. */
  translucentAllowed: all(true, false, false, false),
  border: {color: 'lineStrong' as ColorToken, alpha: 0.7, width: 1},
  radius: all(16, 24, 24, 24),
  scrim: {color: 'ink' as ColorToken, alpha: all(0.62, 0.72, 0.62, 0.8)},
  inset: all(20, 16, 20, 28),
  width: {sm: all(440, 0, 440, 520), md: all(520, 0, 520, 640), lg: all(640, 0, 640, 760)},
  /** `side` placement (the episode panel): a full-height panel on the trailing edge. Phones use the bottom sheet instead. */
  sideWidth: all(440, 0, 440, 640),
  /** Phones: a `half` detent opens the sheet at this fraction of the screen; dragging up expands it to maxHeight. */
  halfDetent: 0.5,
  /** Phone: bottom sheet, full width (0 = full width), with a grabber. Others: centred. */
  presentation: all('centered', 'bottomSheet', 'centered', 'centered'),
  maxHeight: all(0.88, 0.9, 0.82, 0.82),
  grabber: {width: 36, height: 4, color: 'textTertiary' as ColorToken, alpha: 0.5, top: 8},
  title: 'heading' as TypeRole,
  subtitle: {role: 'caption' as TypeRole, color: 'textSecondary' as ColorToken},
  headerPaddingTop: all(20, 16, 20, 28),
  headerGap: same(4, 8),
  /** ✕ appears only on pickers (and never on TV): 44 × 44 (web 40), top-trailing, label "Close". */
  closeButton: {size: all(40, 44, 44, 0), kinds: ['picker'] as readonly OverlayKind[]},
  /** Body horizontal padding = inset − row.paddingX, so row text aligns with the title; non-row content adds row.paddingX back. */
  bodyAlignsRowsToTitle: true,
  footer: {
    kinds: ['form', 'acknowledge'] as readonly OverlayKind[],
    background: 'overlaySurface' as ColorToken,
    hairline: 'lineSoft' as ColorToken,
    paddingY: same(12, 20),
    gap: same(8, 16),
    /** Order: leading ghost action (Reset, Clear all) at the leading edge · spacer · Cancel (ghost) · primary. TV: primary first and focused. Phone web: stacked full width, primary on top. */
    order: ['leading', 'spacer', 'cancel', 'primary'] as const,
    buttonSize: all('md', 'lg', 'md', 'md') as Platforms<ButtonSize>,
  },
  motion: {enterMs: 180, exitMs: 120, sideMs: 320, translate: 24, scaleFrom: 0.98, spring: 'settle', reducedMs: 160},
} as const;

/** Menus (card menu, More, sort, pickers on web; anchored panels on iPad). CON-05. */
export const menu = {
  /** R9, TV: the gap between a side sheet's rows, so one row's ring never touches the next. */
  tvSheetRowGap: 12,
  surface: 'raisedHigh' as ColorToken,
  radius: all(14, 14, 14, 24),
  phoneMaterial: {color: 'raisedBright' as ColorToken, alpha: 0.96, blur: 30},
  padding: same(8, 12),
  width: {min: same(220, 360), max: same(320, 520)},
  maxVisibleRows: 12,
  visualRowHeight: all(36, 42, 42, 64),
  row: {minHeight: all(40, 44, 44, 64), paddingX: same(12, 20), icon: same(18, 28), gap: same(12, 16), label: 'body' as TypeRole, radius: same(8, 14)},
  highlight: {background: 'accent' as ColorToken, backgroundAlpha: 0.16},
  sectionLabel: {role: 'label' as TypeRole, color: 'textTertiary' as ColorToken, paddingTop: same(8, 12), paddingBottom: same(4, 8)},
  separator: {color: 'lineSoft' as ColorToken, insetX: same(4, 8), marginY: same(4, 8)},
  destructive: {foreground: 'danger' as ColorToken, groupLast: true},
  selected: {glyph: 'check', color: 'accent' as ColorToken},
  submenu: {glyph: 'forward'},
  /** Section order for entry actions (shared model, CON-24). */
  entryGroups: ['play', 'together', 'personal', 'organize', 'open', 'manage'] as const,
} as const;

/** Inline notices, state views and toasts (CON-07, CON-17, CON-18). */
export const feedback = {
  notice: {
    padding: same(12, 20), gap: same(12, 16), radius: same(10, 18), icon: same(18, 28), text: 'caption' as TypeRole, title: 'bodyStrong' as TypeRole,
    tones: {
      info: {icon: 'info', color: 'accent', tintAlpha: 0.12, borderAlpha: 0.3},
      success: {icon: 'success', color: 'healthy', tintAlpha: 0.12, borderAlpha: 0.3},
      warning: {icon: 'warning', color: 'amber', tintAlpha: 0.12, borderAlpha: 0.3},
      error: {icon: 'error', color: 'danger', tintAlpha: 0.12, borderAlpha: 0.3},
    },
    action: {variant: 'secondary' as ButtonVariant, size: 'sm' as ButtonSize},
  },
  stateView: {
    iconCircle: same(56, 88), icon: same(24, 38), gap: same(12, 20), maxWidth: same(440, 760), title: 'subheading' as TypeRole, body: 'body' as TypeRole,
    action: {variant: 'primary' as ButtonVariant, size: 'md' as ButtonSize}, secondaryAction: {variant: 'secondary' as ButtonVariant},
  },
  toast: {
    surface: 'overlaySurface' as ColorToken, radius: same(12, 20), paddingX: same(16, 28), paddingY: same(12, 20), maxWidth: all(560, 0, 560, 900),
    position: all('bottomCenter', 'aboveTabBar', 'bottomCenter', 'topTrailing'), durationMs: 4000, durationWithActionMs: 8000,
    action: {variant: 'secondary' as ButtonVariant},
  },
  /** Loading label copy is "Loading {thing}" without an ellipsis; skeletons match final geometry and don't pulse under Reduce Motion. */
  spinner: {size: {inline: same(16, 26), region: same(28, 44), screen: same(44, 64)}, stroke: same(2, 3), track: 'textTertiary' as ColorToken, trackAlpha: 0.35, arc: 'accent' as ColorToken, periodMs: 1000},
} as const;

/** Confirmation tiers (CON-06, §4.5). */
export const confirmation = {
  tiers: {
    0: {dialog: false, undoToast: true, examples: ['Remove from queue', 'Remove from My List', 'Archive', 'Mark as read']},
    1: {dialog: true, confirmVariant: 'destructive' as ButtonVariant, typed: false, examples: ['Delete profile', 'Remove device', 'Revoke key', 'End group', 'Sign out everywhere']},
    2: {dialog: true, confirmVariant: 'destructive' as ButtonVariant, typed: true, examples: ['Delete files from disk', 'Empty trash', 'Clean up a folder', 'Remove a library']},
  },
  /** Non-destructive checks (verify a backup, disconnect) use a normal form with a primary and no typed field. */
  typedTokenIsHumanWord: true,
  /** Title "Verb object?"; body = the consequence; confirm label = the verb ("Delete profile"), never "OK". */
  copy: {title: 'verbObjectQuestion', confirmLabel: 'verb'},
} as const;

/** A scrim stop: `at` is 0–1 along the gradient, `alpha` the ink opacity there. */
export type ScrimStop = Readonly<{at: number; alpha: number}>;

/** Hero geometry follows the frames, independent of viewport height. kit.css:40–93,164–172,247–265. */
export const hero = {
  mobileWeb: {homeHeight: 486, titleHeight: 330},
  tvHome: {spotlight: 820, preview: 520, previewCopyTop: 110, artwork: 900, canvasWidth: 1920, canvasHeight: 1080, channelWidth: 400, channelHeight: 225, bottomClear: 96},
  tabletHome: {landscapeHeight: 440, landscapeCopy: {inset: 32, width: 440, bottom: 118},
    portraitCopy: {left: 56, right: 56, bottom: 44}, landscapeArtwork: .74, portraitArtwork: {x: .36, y: .28},
    thumbnails: {width: 104, height: 58, labelSize: 11.5, bottom: 20, gap: 10, right: 32}},
  homeHeight: all(720, 560, 560, 1080), titleHeight: all(660, 396, 396, 1080),
  backdropWidth: all(1920, 800, 800, 1920), backdropOpacity: same(1, 1),
  backdrop: {widthFraction: all(0.76, 1, 1, 1500 / 1920), titleWidthFraction: all(0.72, 1, 1, 1500 / 1920), tvHeight: 900, position: {home: 'center 30%', title: '30% 25%', phoneHome: '38% 30%', phoneTitle: '44% 20%'}},
  ambient: {insetFraction: -0.12, sizeFraction: 1.24, blur: all(90, 60, 60, 90), saturation: 1.4, alpha: all(0.32, 0.45, 0.45, 0.3)},
  mask: {leftOpaqueAt: 0.38, bottomOpaqueAt: 0.42, phoneBottomOpaqueAt: 0.48, composite: 'intersect', webkitComposite: 'source-in'},
  scrim: {
    color: 'ink' as ColorToken,
    phoneOverlay: [{at: 0, alpha: 0}, {at: 0.38, alpha: 0}, {at: 0.62, alpha: 0.7}, {at: 1, alpha: 0.96}] as readonly ScrimStop[],
    tvLeft: [{at: 0, alpha: 0.86}, {at: 0.3, alpha: 0.62}, {at: 0.56, alpha: 0.12}, {at: 0.7, alpha: 0}] as readonly ScrimStop[],
  },
  /** phone-detail `.th` and `.amb-l`: the backdrop fades out by alpha (opaque to 48 %), an ink overlay runs past the hero and
   * ends clear, and behind both the blurred backdrop washes the top 760 pt at .42, opaque to 25 % and clear at its end. */
  phoneTitle: {
    artOpaqueAt: 0.48,
    overlay: [{at: 0, alpha: 0.5}, {at: 0.16, alpha: 0}, {at: 0.36, alpha: 0}, {at: 0.68, alpha: 0.8}, {at: 0.84, alpha: 0.55}, {at: 1, alpha: 0}] as readonly ScrimStop[],
    wash: {height: 760, alpha: 0.42, opaqueAt: 0.25},
  },
  paddingX: all(64, 20, 20, 200),
  copy: {width: all(600, 350, 350, 960), titleWidth: all(620, 350, 350, 960), homeBottom: all(150, 24, 24, 0), titleBottom: all(64, 4, 4, 0)},
  identity: {eyebrow: 'eyebrow' as TypeRole, title: 'lockup' as TypeRole, longTitle: 'lockupLong' as TypeRole, gap: same(20, 22)},
  facts: {role: 'meta' as TypeRole, strongWeight: 700, color: 'textSecondary' as ColorToken, gap: all(18, 12, 12, 26), rowGap: all(8, 6, 6, 10), separatorWidth: same(12, 16)},
  synopsis: {role: 'synopsis' as TypeRole, color: 'textSecondary' as ColorToken, lines: all(3, 2, 2, 2), maxWidth: all(540, 350, 350, 800)},
  /** kit.css `.actions` draws 12 px on web, phone and tablet; TV `.tv .actions` draws 18. */
  actions: {gap: all(12, 12, 12, 18), phonePrimaryFullWidth: false, progress: {height: 4, insetX: 0, track: 'ink' as ColorToken, trackAlpha: 0.14, fill: 'accent' as ColorToken}},
  rotation: {intervalMs: 8000, crossfadeMs: 900, copyMs: 600, copyTranslate: 6, copyStaggerMs: 60, driftMs: 11000, driftScaleFrom: 1.07, pausesOnHover: true, pausesOnFocus: true, tvOnlyWhileHeroFocused: true, reducedMs: 160, reducedRotates: false},
  thumbnail: {width: 132, height: 74, radius: 8, gap: 12, bottom: 64, opacity: 0.62, hoverOpacity: 0.9, progressHeight: 3, progressGap: 8, labelGap: 6, labelSize: 12, label: 'thumbnailLabel' as TypeRole},
  phoneDots: {size: 6, activeWidth: 18, gap: 6, marginTop: 18, alpha: 0.3},
} as const;

/** Artwork scales; the label stays still. Shadow is a fixed layer faded in (motion.html#1). */
export const card = {
  width: {poster: scaled(formSizes.card.poster), wide: scaled(formSizes.card.wide), phoneMockWide: 260, square: scaled(formSizes.card.square), artist: scaled(formSizes.card.artist)},
  aspect: {poster: 2 / 3, wide: 16 / 9, square: 1, circle: 1, magazine: 3 / 4}, radius: scaled(formSizes.card.radius),
  title: 'cardTitle' as TypeRole, subtitle: 'cardSubtitle' as TypeRole, titleMargin: scaled(formSizes.card.caption.gap), subtitleMargin: scaled(formSizes.card.caption.subtitleGap),
  hover: {artScale: 1.045, liveScale: 1.03, episodeScale: 1.03, durationMs: 260, playMs: 200, playTranslate: 6,
    shadow: {x: 0, y: 22, blur: 40, spread: -16, color: 'shadow' as ColorToken, alpha: 0.85}, ring: {width: 1, color: 'text' as ColorToken, alpha: 0.16}},
  play: {size: 40, wideSize: 52, episodeSize: 48, inset: 10, wideScaleFrom: 0.9},
  /** kit.css `.gap` between on-art facts: 12 px, 16 on TV. */
  wide: {insetX: same(14, 20), insetBottom: same(14, 18), title: 'wideTitle' as TypeRole, scrimStart: 0.45, scrimAlpha: 0.85, factsGap: all(12, 12, 12, 16)},
  progress: {height: same(4, 6), marginTop: same(10, 12), track: emphasis.progress.track, trackAlpha: emphasis.progress.trackAlpha, fill: emphasis.progress.fill},
  badge: {radius: same(6, 8), inset: same(8, 12), paddingX: all(8, 8, 8, 11), paddingY: same(3, 4), role: 'badge' as TypeRole, ...emphasis.badge},
  live: {width: {web: 316, phone: 244}, height: {web: 178, phone: 140}, padding: {web: 18, phone: 14}, radius: 12, channelGap: 10, monogramSize: 34, monogramRadius: 8, title: 'liveTitle' as TypeRole, channel: 'liveChannel' as TypeRole, timeGap: 3, dotSize: 7, dotGap: 6, dotAnimated: false, monogram: 'liveMonogram' as TypeRole},
} as const;

export const shelf = {
  marginTop: all(44, 28, 28, 44), heading: 'rowHeading' as TypeRole, subtitle: 'rowSubtitle' as TypeRole, seeAll: 'seeAll' as TypeRole, headingGap: all(14, 14, 14, 18), headingMargin: all(14, 4, 4, 22),
  gap: scaled(formSizes.card.gap), paddingTop: same(10, 10), phonePaddingTop: 8, paddingBottom: same(14, 14), phonePaddingBottom: 10,
  homeOverlap: -40, pageBottom: 72, arrowWidth: 56, arrowTop: 38, arrowBottom: 50, revealMs: 200,
  rank: {width: 262, numberWidth: 92, numberHeight: 255, overlap: -22, posterWidth: 170, strokeWidth: 2, role: 'rank' as TypeRole},
} as const;
/** Home's rows beyond the shared card and shelf sizes (phone-app.html 1, 2; tablet.html 2; foldable.html 7; tv.html 1):
 * the phone's row gap, the ranked card, the caption under a card, the collection banner, Continue your books' resume
 * card, the medium window's cards and the pending (still loading) row. */
export const homeRows = {
  phone: {rowGap: 28},
  ranked: {phone: {width: 186, posterWidth: 116}, tv: {width: 318, posterWidth: 214}},
  /** Under a card: a poster's caption is this plus its title line; a square's is fixed. */
  caption: {poster: {touch: 48, tv: 80}, square: {touch: 54, tv: 80}},
  collection: {touch: 236, tv: 360},
  continueBooks: {phone: {width: 296, height: 150}, tablet: {width: 392, height: 176}, tv: {width: 560, height: 216}},
  medium: {card: {poster: 140, wide: 292}, uprightTablet: {poster: 152, wide: 296}, title: 14, caption: 12.5, titleMargin: 9, heading: 21,
    gutter: {uprightTablet: 28, other: 24}, gap: 14},
  pending: {gap: {touch: 10, tv: 28}, headingMargin: {touch: 12, tv: 22}, rowBottom: {tv: 30}, radius: {touch: 8, tv: 14}, rows: {touch: 2, tv: 3}},
} as const;
export const banner = {
  height: 300, radius: 16, surface: 'collection' as ColorToken, imageWidthFraction: 0.7, imagePosition: '60% 30%', maskOpaqueAt: 0.45,
  hoverScale: 1.03, hoverMs: 600, paddingLeft: 56, copyMaxWidth: 520, kind: 'bannerKind' as TypeRole, title: 'bannerTitle' as TypeRole, body: 'bannerBody' as TypeRole,
  titleMarginTop: 8, titleMarginBottom: 10, bodyMarginBottom: 22, miniGap: 8, miniMarginBottom: 24, miniWidth: 52, miniHeight: 78, miniRadius: 6,
} as const;
export const episode = {
  width: all(316, 136, 136, 384), aspect: 16 / 9, radius: same(10, 14), title: 'episodeTitle' as TypeRole, body: 'episodeBody' as TypeRole,
  titleMargin: same(14, 16), metaMargin: same(3, 4), bodyMargin: 8, bodyLines: 3,
  fallback: {cropScale: 2.6, saturation: 0.55, brightness: 0.42, numeral: false, labelBelowTitle: true},
  duration: {inset: same(12, 14), paddingX: same(8, 10), paddingY: same(3, 4), radius: same(6, 8), inkAlpha: 0.65, size: same(12, 18)},
  progressHeight: same(4, 6),
  /** TV: a watched episode is a check in a disc at the still's top left, over a still dimmed nearly to ink (tv-detail 4 `.ep .wk`, `.ep.seen`). */
  watchedTV: {disc: 38, inset: 14, glyph: 22, inkAlpha: 0.72, stillDim: 0.8},
} as const;
export const generatedArt = {
  height: 236, radius: 14, surface: 'raisedSoft' as ColorToken, marginBottom: 20,
  label: {right: 16, top: 14, paddingX: 9, paddingY: 4, radius: 6, inkAlpha: 0.7, role: 'fallbackLabel' as TypeRole},
  copy: {left: 36, bottom: 34, width: 420, role: 'fallbackLockup' as TypeRole},
  ambient: {insetFraction: -0.2, sizeFraction: 1.4, blur: 70, saturation: 1.5, alpha: 0.55},
  backdrop: {widthFraction: 0.72, maskOpaqueAt: 0.4, position: 'center 30%'},
  poster: {right: 44, top: 26, height: 184, radius: 10}, glyph: {role: 'generatedGlyph' as TypeRole, right: 56, bottom: -58, alpha: 0.09},
  gradient: {blue: 'accentDeep' as ColorToken, green: 'generatedGreen' as ColorToken},
  people: {width: 120, circle: 96, gap: 28, role: 'initials' as TypeRole, labelMargin: 10, title: 'personTitle' as TypeRole, subtitle: 'cardSubtitle' as TypeRole},
  forbiddenBackgroundGlyph: {auth: true, state: true, serverBand: true},
} as const;
export const tag = {radius: same(6, 8), paddingX: same(9, 12), paddingY: 3, borderColor: 'text' as ColorToken, borderAlpha: 0.28, borderWidth: same(1, 1.5), role: 'tag' as TypeRole} as const;
/** `insetX`: a TV tab's own side inset, so its focus ring stands clear of the label (live 8, detail-tv-4); the strip's gap and
 * its first tab's lead take it back, so the labels sit where they always did. */
export const tabs = {gap: all(34, 24, 24, 44), insetX: all(0, 0, 0, 16), paddingTop: all(16, 12, 12, 0), paddingBottom: all(14, 11, 11, 16), underline: same(3, 4), role: 'tab' as TypeRole,
  /** TV: a library's tabs beside its title (tv.html 4 `.piv`): 24/700, 34 apart, the labels centred on the title's line and
   *  the underline 10 under them; a title page keeps the tabs above (`.ttab`, 26, the underline 16 under). */
  pivot: {size: 24, gap: 34, paddingY: 8, insetX: 12}} as const;
export const navigation = {
  // Justin's web logo override, 28 Oct: shared by auth, Services and the player shell.
  webWordmarkScale: 1.25,
  top: {height: 76, gap: 40, linkGap: 26, linkPaddingY: 6, underlineHeight: 2, markHeight: 20, toolsGap: 6, iconSize: 40, iconDrawing: 22, iconHoverAlpha: 0.1, iconRadius: 999, avatarSize: 34, avatarMarginLeft: 8, overArtAlpha: 0.78, solidAlpha: 0.88, solidBlur: 22, solidSaturation: 1.2},
  phone: {height: 100, paddingTop: 50, solidHeight: 96, solidPaddingTop: 46, markHeight: 16, avatarSize: 30, solidAlpha: 0.82, blur: 24, saturation: 1.3,
    tabBar: {height: 84, paddingTop: 9, paddingX: 14, gap: 3, alpha: 0.82, blur: 24, borderAlpha: 0.08, label: 'tabBar' as TypeRole}},
  mobileWeb: {topHeight: 56, topPaddingLeft: 20, topPaddingRight: 16, tabBar: {height: 56, paddingTop: 7, paddingX: 14, gap: 2, alpha: 0.9, blur: 24, borderAlpha: 0.08}},
  tv: {width: 260, openWidth: 560, itemSize: 64, openItemWidth: 320, insetLeft: 72, paddingTop: 58, paddingBottom: 56, itemGap: 8, labelGap: 22, itemRadius: 14, contentShift: 270, dimAlpha: 0.5,
    /** R1: the room left of the closed rail's items kept unclipped, so the current page's accent bar shows. */
    markRoom: 24},
} as const;
/** desktop-activity.html#1–6. Glyph A is selected by accepted Q38. */
export const activity = {
  glyph: 'levels', height: 40, minWidth: 40, icon: 22, gap: 5, paddingX: 9, countPaddingRight: 3, countPaddingEnd: 11, radius: 20,
  hoverAlpha: 0.1, busyAlpha: 0.14, busyHoverAlpha: 0.22, openAlpha: 0.12, count: 'activityCount' as TypeRole,
  dot: {size: 7, top: 9, left: 23, ring: 2}, underline: {width: 16, height: 2, bottom: -6},
  panel: {width: 420, radius: 18, surface: 'raised' as ColorToken, alpha: 0.94, blur: 30, saturation: 1.3, paddingBottom: 8,
    headerPadding: [20, 20, 14], headerGap: 14, title: 'activityTitle' as TypeRole, rowMargin: 8, rowPaddingX: 12, rowRadius: 12, rowGap: 14, icon: 32,
    dashboardHeight: 46, dashboardRadius: 10, dimAlpha: 0.62, dimColor: 'dim' as ColorToken, navDimAlpha: 0.4,
    motion: {enterMs: 180, exitMs: 120, scaleFrom: 0.98, translateY: -4, reducedMs: 160}},
  progress: {height: 3, trackAlpha: 0.12, ringSize: 32, ringStroke: 2.6, ringTrackAlpha: 0.13, indeterminate: false},
} as const;

export const componentSpec = {focus, button, transport, field, tvAccount, toggle, chip, segmented, row, overlay, menu, feedback, confirmation, hero, card, shelf, banner, episode, generatedArt, tag, tabs, navigation, activity} as const;
export type ComponentSpec = typeof componentSpec;
