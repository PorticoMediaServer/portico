/**
 * The screen frames' measurements: the system rules (design/ui-v1 `system-rules.html`, rules 3 to 14) as data.
 * Gutters are `layout.gutter` and type roles are `typeScale` (index.ts); this file holds what neither has.
 *
 * Written once here; the native frames (`apps/native/src-next/kit/frames`) read it directly and the web frames
 * (`web/src/kit/frames`) read its CSS projection (`--frame-*` in tokens.css). A screen never types one of these
 * numbers: it picks a frame, and the frame applies them.
 *
 * Forms are size classes, not devices: `phone` under 600 wide (a phone, a folded foldable, phone-width web) and a
 * phone on its side (wider than 600 but under 600 high); `medium` 600 to 1023 (a small tablet, an open foldable);
 * `expanded` 1024 and up (a large tablet, the web); `tv` the 1920 x 1080 ten-foot canvas. `frameForm` is the one
 * test: the native theme (`createTheme`) and the frames both call it, so they cannot disagree about a window.
 */

export type FrameForm = 'phone' | 'medium' | 'expanded' | 'tv';
type Forms<T> = Readonly<Record<FrameForm, T>>;
const forms = <T>(phone: T, medium: T, expanded: T, tv: T): Forms<T> => ({phone, medium, expanded, tv});
export function frameForm(width: number, isTV = false, height?: number): FrameForm {
  if (isTV) return 'tv';
  if (width < 600 || (height !== undefined && width < 1024 && height < 600)) return 'phone';
  return width < 1024 ? 'medium' : 'expanded';
}
/** A tablet, upright (`medium`) or on its side (`expanded`): the one test for a tablet-only part or datum. */
export const isTabletForm = (form: FrameForm): boolean => form === 'medium' || form === 'expanded';

export const frame = {
  /** Rule 4: on a phone a grouped card sits 16 from the edge and its text 14 inside it. On wider forms a card starts at the gutter. */
  card: {phoneInset: 16, padding: forms(14, 14, 24, 28), radius: forms(14, 14, 14, 20)},
  /* Card art rule (owner, 18 Nov): real art is never cut. A card slot draws art of another shape whole (contain), centred over
     its own blurred wash; art of the slot's own shape (within 8%) fills it as before (kit PosterCard, both apps). */
  /** Rule 5 and R5. The frame is the one owner of the space between sections: a kit `Row`, `Shelf`, `Section` or
   * `SectionCard` adds no margin or padding of its own, and a screen types none.
   * `section` and `headingGap` are for a block that is not a row of cards (a grouped list, a paragraph, a grid): the
   * block's edge to the next heading, and a heading to its block.
   * `rowSection` and `rowHeadingGap` are for a row of cards: the bottom of one row's captions to the next row's
   * heading, and a heading to the cards' art. They are the mock-ups' drawn distances (kit.css draws rule 5's 28 and 8
   * and then pads its rows by 8 and 10, which is how a phone's rows come to sit 38 apart). */
  rhythm: {
    section: forms(28, 28, 44, 44),
    headingGap: forms(8, 8, 14, 22),
    rowSection: {...forms(38, 40, 40, 44), web: 58},
    rowHeadingGap: {...forms(12, 16, 16, 22), web: 24},
    /** The room a row keeps round its cards for a card's hover or focus growth and its shadow. The row takes it back
     * with a negative margin of the same size, so it is not part of the rhythm. */
    rowBleed: {...forms(10, 10, 10, 28), web: 14},
    headerGap: forms(12, 12, 16, 28),
    /** The page title's top edge: under the status bar on a phone, 60 on a tablet, 112 on the web (under the 76 nav), 64 on TV. */
    titleTop: {...forms(0, 60, 60, 64), web: 112},
    /** What the last content clears, on top of the tab bar (phone) or the window's bottom edge. */
    bottomClear: forms(12, 12, 88, 56),
    /** A list row with a second line; an in-section state row is this high. */
    rowTwoLine: forms(64, 64, 76, 84),
  },
  /** Rule 3. */
  header: {bar: 56, backRow: 44, wordmarkBar: 50},
  /** Rule 14, the moderate hero, in fixed sizes (never a share of the window). `mobileWeb` is the phone form in a browser. */
  hero: {
    home: {
      height: {...forms(470, 470, 390, 500), web: 640, mobileWeb: 410},
      lockup: {...forms(42, 42, 52, 100), web: 76, webLong: 60},
      copyBottom: {...forms(14, 14, 36, 36), web: 120},
      copyTop: {tv: 110},
      synopsisLines: forms(0, 0, 2, 2),
      /** Where the first row's heading starts after the hero's bottom edge. The web's first row rides up over the art's fade. */
      rowOffset: {...forms(18, 18, 18, 56), web: -40},
    },
    title: {
      height: {...forms(330, 420, 420, 628), web: 560, mobileWeb: 290},
      /** TV, a page whose first row shows whole under the head on arrival (tv-detail frame 11, a collection: its buttons end
       * about 110 higher than a film's, so the head ends there). */
      tvShortHeight: 518,
      lockup: {...forms(40, 52, 52, 100), web: 72},
      // R5 interim (family C): TV's action row ends about 72 above the art box's edge, and its tabs start a double header gap under it (detail-tv-2).
      // TV (tv.html 3, current): the action row (and its ring) ends at 532 and the tab labels sit at 653 of the 1080 canvas.
      copyBottom: {...forms(0, 36, 36, 106), web: 64},
      tabsGap: forms(0, 0, 0, 16),
      synopsisLines: forms(2, 2, 2, 2),
      /** A tablet on its side: the tagline, synopsis and credits keep this width over the art (tablet.html f6 `.t-hero .blurb` 530); the
       * art fades into its own wash by alpha behind them, with no shade of ink (the AmbientArt mask). */
      copyWidth: 530,
      /** The tagline over the synopsis and the credits line under it are drawn inside the art box from tablet width. */
      creditsGap: 6,
      /** TV: the synopsis, then the Starring line 20 under it (tv.html `.tv .blurb` margin 30, `.tv .starring` -10). */
      tvCreditsGap: 20,
      /** The fixed action row: 18 under the art box on a phone, under the synopsis inside it elsewhere. Its height is the hero button's. */
      actionGap: forms(18, 24, 24, 30),
      /** R5 interim (family C): a biography with Read more shows this many lines (desktop-detail f7, phone-detail d3). */
      /** A cover page's paragraph before Read more: two on a phone (phone-detail d3 frame 7), four from a tablet up. */
      readMoreLines: forms(2, 4, 4, 4),
      /** TV with focus in the panel (detail-tv-4, 5a): the art stays behind the title and tabs, dimmed to this. R5 interim. */
      tvCollapsedArt: .4,
      /** TV with focus in the panel (detail-tv-3): the folded title at the TV display size (it measures 62 on the frame), and
       * the wash of ink behind it and the tabs, solid to just above its foot, so a row moving up passes under it. */
      tvFoldedLockup: 62, tvBand: [[1, 0], [1, .88], [0, 1]] as readonly (readonly [number, number])[],
      /** TV, folded (detail-tv 2 to 5): fixed places from the screen's top, as rule 12 asks of a header and its tab bar: the tabs
       * at 170 (`.ttabs`) and the section that holds focus from 262 (`.rows-tv`, `.seasons`, `.eps`). The title page's tabs on TV
       * have the frames' rule under them, gutter to safe edge (`.ttabs` border-bottom 1.5, frames 1 to 5). */
      tvFoldedTabsTop: 170, tvFoldedSectionTop: 262, tvTabRule: 1.5,
      /** A cover page's cover, its width per form (a poster is 1.5 times as tall): phone-app 13 and phone-detail d3 frame 7
       * (220 square, 180 poster, 104 circle), tablet f8, desktop-listen album, artist and book (340); TV's square is tv-more frame 6's
       * album (480). R5 interim. */
      cover: {square: {...forms(220, 280, 300, 480), web: 340}, poster: {...forms(180, 220, 260, 340), web: 340}, circle: {...forms(104, 160, 300, 280), web: 340}},
      /** A cover page's name: smaller than a title's lockup on a phone (phone-detail d3 frame 7's person, 28/800). */
      coverLockup: {...forms(28, 52, 52, 100), web: 72},
      /** A small row of posters on a phone (phone-detail d3 frame 7's Known for); wider forms keep the poster width. */
      smallPoster: 96,
      /** Between a cover and its words, side by side (desktop-listen 56), and the played line's width under them. R5 interim. */
      coverGap: 56, coverResumeWidth: 320,
      /** A cover page's glow (phone-detail d3 frame 7: a person's films behind the circle): drawn this tall from the top. */
      coverGlow: 560,
      /** The side column beside the panel (desktop-listen 360). R5 interim. */
      side: 360,
      /** The same column on a tablet on its side (tablet-play 11's Details, about 260), so the songs keep the room their titles need. */
      tabletSide: 260,
      /** The panel's parts (kit `title-parts`), R5 interim: About's label column (desktop-detail f3 140,
       * phone 104 on the web); the native phone's About card (phone-detail d1 `.kv`: label 92, gap 12, row padding 8); cast circles (phone-detail 64, tablet and web 96, TV 150); Films in order's number column and still
       * (desktop-detail f8 56 / 106, phone 56, TV 140); Previous / Next's still (desktop-detail f5, 112 wide, 16:9); a
       * choice row's label and the narrowest its choices go (desktop-detail f4 120 / 200). */
      // coverCirclePhone: a native phone's cover circle (phone-detail d3 frame 7's person, 96); the web keeps `cover.circle`.
      // coverCircleLargePhone: a native phone's large cover circle (phone-app frame 15b's artist, about 40 % of the width: 164).
      // artistCircleTV: an artist's circle on TV (tv-more frame 8): 360 across, at the right with its edge 280 from the
      // screen's, and room for its outer ring (80) on both sides; its head starts 150 from the top, so the rings (40 and 80 out) show above it.
      // bylineCircle: the small initials circle before a byline's name (phone-read 7's author, 28).
      // listRow: a title in a phone's list of titles (phone-detail d3 frame 8's films in a collection): poster 56 wide, the
      // watched bar 72, the ⋯ target 44; a book's square cover in such a list 66 (collections 41b/41c).
      parts: {aboutLabel: forms(104, 140, 140, 170), /* TV: detail-tv 4 `.about dl` 170 */ aboutPhone: {label: 92, gap: 12, pad: 8}, coverCirclePhone: 96, coverCircleLargePhone: 164, bylineCircle: 28, /** TV cover page (tv-more 6 `.mrow`): the artist's circle 44 and the row's facts 26 apart. */ bylineRowTV: {circle: 44, gap: 26},
        // A saved list's cover mosaic on TV (collections 18 to 21): 280 square at the head's top, its name at 72.
        savedCoverTV: {size: 280, top: 70, lockup: 72}, artistCircleTV: {size: 360, right: 280, ring: 80, top: 150, rings: [40, 80] as readonly number[]}, /** TV list row (collections 18, 20 `.trow`): a 76 picture box (square 76, poster 51 wide), the title 28/700, its line 22, 28 apart; the item's library in a 360 column before it (collections 18), the state at the right in a 240 column; 14 above and below, 20 in at the left and 28 at the right (the focus fill's room; the rule runs 20 in). */ listRowTV: {box: 76, poster: 51, title: 28, gap: 28, library: 360, state: 240, pad: 14, bar: 42, insetLeft: 20, insetRight: 28, radius: 16, focusFill: .1}, listRow: {poster: 56, square: 66, gap: 14, bar: 72, more: 44, moreIcon: 20, check: 16},
        /** An episode row's still from a tablet up (tablet f7, 210) and the narrowest a Previous / Next card goes before the pair stacks (desktop-detail f5). */
        episodeArt: 210, neighbourMin: 220,
        /** A tablet on its side: the season's episodes are a sideways row of tiles this wide (tablet f7, three and a bit in view), and the
         * opened episode's plate under the row puts its still this wide at the left, Previous and Next under it (tablet f7, desktop-detail f5). */
        episodeTile: 264, plateStillWide: 280,
        /** The opened episode's plate (phone-detail d2 frame 4 `.epo`): 12 in from the page's edge, 8 inside (14 at its foot), corners 18 (its still's 12),
         * a fill and edge of the text colour at these alphas; its credits' label column; guests shown before Show all; its close
         * on the still (`.epo .close`), a 34 glass circle with an 18 glyph on ink at .55, smaller than the bar's 38. */
        plate: {inset: 12, padding: 8, foot: 14, radius: 18, stillRadius: 12, fill: .045, edge: .06, badge: .65, labelColumn: 86, guests: 6, close: {size: 34, icon: 18, ink: .55}}, castCircle: forms(64, 96, 96, 150), number: 56, numberedArt: forms(56, 106, 106, 140), neighbourArt: 112,
        /** phone-detail d2 frame 4 `.pn button`: Previous and Next side by side as small raised cards with no still. */
        neighbour: {height: 50, radius: 12, chevron: 20, gap: 4}, choiceLabel: 120, choiceMin: 200,
        /** Details beside About from a tablet on its side: Cast & crew takes 1.6 shares to About's 1 (desktop-detail f3). */
        detailsCastShare: 1.6,
        /** TV Details (detail-tv-4): About's words in a column 860 wide, the facts 88 beside them; Cast & crew is one row under both. */
        tvAboutWidth: 860, tvAboutGap: 88},
    },
    /** A lockup's line box. The mock-ups' one-line lockups are set at .94; at that a title that wraps has its descenders in the next line's capitals, so the frames use 1.04. */
    lockupLine: 1.04, lockupTracking: -.045,
    /** The frames' own line box for a lockup (kit.css `.lockup` line-height .94): where its words sit. */
    lockupFrameLine: .94,
  },
  /** A row of buttons, primary first (kit `ActionRow`): phone-detail `.tact` and tablet `.tact` and `.t-hero .actions` draw
   * 10 between buttons, TV 18 (tv-detail 2). An upright tablet's primary is 300 wide (tablet `.tact .btn.play`); a phone's
   * takes the room the round buttons leave; elsewhere it is as wide as its label. An action that is on has an accent edge at `activeEdge`. */
  actionRow: {gap: forms(10, 10, 10, 18), primaryWidth: forms<number | undefined>(undefined, 300, undefined, undefined), activeEdge: .55},
  /** Settings list and page (frames 3 and 4). */
  /** tvTop: TV Settings starts its list and its page at 56 (tv-more 21-29 `.s-col`, `.s-page` top), 22 under each title
   * (`.s-col h1`, `.tv .s-page h2`), 18 under the search field (`.s-find`). */
  /** tvLead: a page's one paragraph (tv-more 22 `.lead`): 8 under the title, 26 over the first section. */
  /** tvLabelInset: a section's label and its note sit this far in from the card's edge on TV (tv-more 21-29 `.s-page h3`, `.grp-note`). */
  settings: {tvLabelInset: 24, tvTop: 56, tvTitleGap: 22, tvFindGap: 18, tvLead: {top: 8, bottom: 26}, listWidth: forms(0, 280, 280, 480), webListWidth: 296, gap: forms(0, 28, 32, 80), webGap: 64, pageMax: 952, paragraphMax: 720, tvSearchWidth: 500, languageWidth: 640, managementQR: 200, navigationRow: forms(44, 48, 48, 56)},
  /** Rule 2: a full-height sheet starts 62 from the top with corners of 16; a sheet's last row clears the home indicator by 34.
   * The bottom sheet's own surface, grab and scrim are the kit sheet's. */
  sheet: {fullTop: 62, fullRadius: 16, footerClear: 34},
  /** Frame 6: the centred column on a tablet. A phone uses its width; the web's column and inset are the auth stage's. */
  signIn: {column: forms(0, 380, 380, 0), keyboardClearance: 80},
  /** Frame 1, a library's fixed regions under its header (desktop-browse grid and filters, phone-app 4 to 6, tablet 3 to 5,
   * final3-tv-08). The regions are `frameRegions.browse`. R5 interim: these numbers move to the rules hand's rhythm table. */
  browse: {
    /** The page's foot under its rows (Home's Customize: phone-app notes, "not drawn but kept"): the action centred over
     * one line of description, this far apart. */
    foot: {gap: 12},
    /** The toolbar's last line to the grid's first row. The toolbar's own top padding is the gap under the tabs' rule (kit `BrowseToolbar`). */
    gridGap: forms(12, 12, 26, 24), // R5: a phone's is the header gap (phone-app .pg: 12 under the bar); desktop-browse .pgrid 26
    /** The poster grid: the narrowest a column's card may be (the columns stretch to both gutters), and the gaps between
     * columns and rows (desktop-browse .pgrid 20 / 30; phone-app 5; tablet 4 and 5). Its loading boxes use the same. */
    grid: {card: forms(100, 130, 160, 200), columnGap: forms(10, 16, 20, 32), rowGap: forms(16, 22, 30, 40)}, // R2 and R5 interim; TV: every TV grid frame (tv.html .lgrid, tv-more .sgrid) is 32 / 40
    /** TV toolbar (tv.html .sep): the rule between Jump to and the quick chips. */
    toolbarRule: {width: 1.5, height: 40, inset: 6},
    libraryTile: forms(108, 108, 108, 140),
    listRow: forms(76, 76, 76, 84),
    genreWidth: forms(150, 150, 160, 320),
    /** Phone 6: the sheet fills this share of an upright window at each stop. */
    phoneFilterDetents: [.69, .83] as const,
    filtersWidth: {...forms(0, 420, 380, 680), web: 520},
    /** TV Filters is a `.panel-r` (tv.html frame 4), not a menu `.sheet`: 60 above the title, the count line 8 under it and
     * 30 from the count line to the first group. */
    filtersPanelTV: {top: 60, countGap: 8, belowCount: 30},
    /** TV See all (collections 48): the back line's text at 64 from the top and 6 above the title, the reason line 12 under the
     * title and 24 above Play. The back line is a 64 button around 26 of text, so its box starts 19 higher and ends 19 lower. */
    listHeadTV: {top: 64 - 19, backGap: 6 - 19, introGap: 12, actionsGap: 24},
  },
  /** Frame 8 and rule 12: every region is placed from the frame's edges, so nothing moves when content is missing.
   * The phone (phone-app 14 and 15) is one column; the wide forms (desktop-listen "now" and "book-player", tablet-play
   * 9, 10 and 12, final3-tv-12) are their own layout: a column of the cover's width (title, scrubber with its times at
   * its ends, a compact transport, volume on the web) beside a raised queue panel. The backdrop is the layer's glow. */
  audio: {
    topBar: {...forms(46, 64, 64, 40), web: 84},
    /** A phone's and a TV's artwork size; a tablet's and the web's is the room there is, up to this. */
    artwork: {...forms(334, 370, 420, 600), web: 480},
    inset: forms(28, 40, 56, 96),
    /** A phone's audiobook cover is narrower than a song's (phone-app 15). */
    bookArtShare: .86,
    /** One title line and a byline on a phone (longer titles take room from the flexible space below the transport); the wide forms let the title take its lines. */
    titleSlot: forms(56, 104, 104, 200),
    /** The scrubber line and the time read-outs under it. */
    scrubber: forms(48, 48, 48, 72),
    transport: forms(80, 80, 80, 120),
    nextLine: forms(22, 22, 22, 32),
    /** A phone's next song under the transport (phone-app 16 `.peek`): a dim pill, the label quiet and the title a step brighter. */
    nextPill: {paddingX: 14, paddingY: 8, radius: 18, ink: .35, gap: 8},
    bottomRow: forms(64, 64, 64, 90),
    /** TV: the title and controls column beside the artwork (final3-tv-12: 540, the scrubber and transport 500). */
    controlsWidth: {...forms(0, 0, 0, 540), web: 0},
    /** The queue panel (desktop 452, tablet 380, upright tablet 366; TV's list starts at 1440 and runs to the safe edge). */
    upNextWidth: {...forms(0, 366, 380, 384), web: 452},
    /** Between the artwork column and the queue panel; on TV between the artwork and the title column. */
    gap: {...forms(24, 20, 20, 80), web: 32},
    /** The wide forms' column (R7): its gaps from the mock-ups. The cover to the title, the title to the scrubber, the
     * scrubber to the transport, the transport to the volume or the pill row. `bookArt` is the audiobook's cover beside its title. */
    wide: {
      titleGap: {...forms(0, 26, 26, 0), web: 30}, scrubberGap: {...forms(0, 18, 18, 0), web: 20}, transportGap: {...forms(0, 16, 16, 0), web: 18}, belowGap: {...forms(0, 18, 18, 0), web: 12},
      transportSpacing: {...forms(0, 18, 18, 0), web: 24}, timesWidth: 34, bookTimesWidth: 58, volume: 160,
      bookColumn: {...forms(0, 600, 600, 0), web: 660}, bookArt: {...forms(0, 250, 250, 0), web: 300}, bookArtGap: 30, chapterGap: 34, rowsGap: 22, rowLabel: 132,
      /** The panel's corners and inset from the window, a queue row and its artwork, a group label's padding. */
      panelRadius: 20, panelInset: {...forms(0, 20, 20, 0), web: 32}, row: 60, rowArt: 44, rowArtRadius: 6, handle: 22, foot: 70,
    },
    /** R4 interim: the music transport's classes. Play or Pause's disc, Previous and Next (primary, white), shuffle and
     * repeat (secondary: smaller and dimmer), on each form. A phone's are the owner's 76 (phone-app 14). */
    icons: {
      primary: {...forms(76, 74, 74, 96), web: 74}, primaryIcon: {...forms(32, 30, 30, 44), web: 30},
      control: {...forms(56, 52, 52, 72), web: 50}, stepIcon: {...forms(30, 26, 26, 34), web: 26}, secondaryIcon: {...forms(24, 22, 22, 32), web: 22},
      /** The heart and More beside the title (tertiary class, at the control's size). */
      inlineIcon: forms(24, 22, 22, 28),
    },
    /** TV (final3-tv-12): the title is a display line, the queue rows are 88 with 72 artwork. */
    // titleLine: tv.html 7 `.np-info h1` line-height .98 (the title sits on that line; the native line floor draws a taller box).
    tv: {fromTop: 124, artTop: 230, titleTop: 50, titleLine: .98, scrubberTop: 360, transportTop: 442, moreTop: 576, scrubberWidth: 500, row: 88, rowArt: 72, rowArtRadius: 10, moreHeight: 64},
  },
  /** Frame 7, the video player's chrome (desktop-player, tablet-play, phone-player and tv-player mock-ups; R6: the web's
   * values are its mock-ups', desktop-player 1 and 7). Scrims are stops of the dim colour: alpha, then how far from the edge. */
  player: {
    edge: forms(14, 32, 40, 96), top: forms(4, 26, 30, 64), bottom: forms(8, 32, 24, 56),
    /** Where a card over the picture (Up next, Still watching) ends above the bottom edge: the controls' bottom on a phone, a
     * tablet and the web; on TV it stands clear of the controls, its foot 288 up (player-tv 5, tv-focus 31). */
    cardBottom: forms(8, 32, 24, 288),
    /** Scrubber to the time read-outs, read-outs to the controls row, and between controls at either end. */
    timesGap: forms(8, 8, 8, 10), controlsGap: forms(10, 8, 10, 22), endGap: forms(2, 6, 6, 12), titleGap: forms(6, 16, 18, 24),
    scrim: {top: [[.84, 0], [.38, 130], [0, 240]], bottom: [[.94, 0], [.62, 150], [0, 340]]},
    pill: {height: forms(34, 44, 34, 56), paddingX: forms(12, 16, 12, 22)},
    volumeWidth: 84,
    /** The glyph in a pill and in a prompt. */
    pillIcon: 16, promptIcon: 20,
    /** A phone held upright (phone-player 4): the picture is a 16:9 strip under the status bar with the watch page below it. */
    portrait: {aspect: 16 / 9, top: 4, edge: 6, bottom: 8, timeInset: 14, scrubber: 3, shade: .44,
      promptHeight: 34, promptPaddingX: 12,
      /** The web places the prompt from the strip's right edge, clear of the quality pill and full screen. */
      promptRight: 168},
    /** R8: the upright form is a window taller than wide (a phone, a tablet in portrait); an open foldable, wider than
     * tall, gets the full-window player (foldable 3). On the web a window this short is a phone on its side and takes
     * the phone's sideways forms, whatever its width (phone-player 1). */
    upright: {maxAspect: 1}, sidewaysMaxHeight: 500,
    /** R4 interim and R6: the transport's icon classes per form (desktop-player 1, tablet-play 1 and 3, phone-player 1
     * and 4, tv-player 1). All of it is primary: white. `primary` is Play or Pause's disc and glyph; `control` the other
     * buttons' box; `skipIcon` the 10 and 30 arrows, drawn larger than `stepIcon` (Previous, Next, the channel steps),
     * and `numeral` the seconds in them; `gap` between transport buttons; `toolIcon` the bar's own glyphs (subtitles,
     * picture in picture, full screen: secondary). `upright` is the strip's: a phone's, then a tablet's (tablet-play 3). */
    transport: {
      primary: forms(76, 76, 62, 88), primaryIcon: forms(32, 32, 28, 38), control: forms(58, 58, 48, 64),
      skipIcon: forms(40, 40, 28, 34), stepIcon: forms(30, 30, 22, 28), numeral: forms(11.5, 11.5, 8.5, 12), gap: forms(72, 72, 14, 22), toolIcon: forms(22, 22, 24, 30),
      upright: {phone: {primary: 58, primaryIcon: 26, control: 46, skipIcon: 34, stepIcon: 24, numeral: 9.5, gap: 26}, tablet: {primary: 84, primaryIcon: 32, control: 62, skipIcon: 40, stepIcon: 30, numeral: 11.5, gap: 44}},
    },
    /** R6: the scrubber's track (6 on the web and a tablet, 4 on a phone, 8 on TV), one continuous line; a marked stretch is tinted on it. */
    track: forms(4, 6, 6, 8),
    /** The scrubber's knob: a small dot. The numeral inside a skip arrow is `typeScale.playerSkip`. */
    knob: {...forms(14, 20, 20, 20), web: 18},
    /** A tablet's knob under the finger (tablet-play 1 inset) and a TV's while scrubbing (tv-player 2). */
    knobHeld: forms(22, 30, 30, 44),
    /** TV scrubbing (tv-player 2): five pictures over the bar, the middle one large; chapter names under the bar; key hints in the controls row's place. */
    filmstrip: {small: {width: 256, height: 144}, large: {width: 480, height: 270}, gap: 20, radius: 12, lift: 12, dim: .78, labelGap: 12},
    /** TV: an options entry is a two-line tile (its name over its value) with the card's corners (tv-player 1). */
    tile: {radius: 14, paddingX: 16},
    /** With a panel open the TV picture is dimmed by this much of the dim colour. */
    panelDim: .5,
    /** Tints of the text colour: the scrubber's track, what has buffered and a marked stretch; a pill's fill; a preview's ring; `tag` is the ink under a TV control's name tag, `tagEdge` its edge. */
    tint: {track: .16, buffered: .26, mark: .5, pill: .1, open: .2, previewRing: .9, previewBand: .6, tag: .9, tagEdge: .12},
    /** The thumbnail over the scrubber while scrubbing, and how far above the bar it sits. */
    preview: {width: forms(178, 256, 256, 400), height: forms(100, 144, 144, 225), radius: forms(9, 10, 10, 14), lift: forms(22, 40, 30, 44)},
    /** The player's own panels (options, Subtitles, Audio, Quality, Speed, Episodes): a column on the picture's right edge from
     * tablet width (tablet-play 2, tv-player 4), a sheet from the bottom on a phone (phone-player 3). `still` is an episode row's picture. */
    panel: {width: forms(356, 380, 380, 680),
      /** A panel that asks to be wide (Playback info's table, playback-info 3 and 4): TV's is 960; every other form keeps `width`. */
      wideWidth: forms(356, 380, 380, 960), padding: forms(16, 24, 24, 56), row: forms(52, 52, 52, 64), still: forms(112, 132, 132, 200), iconTile: forms(30, 30, 30, 44), grab: {width: 36, height: 5, top: 8}},
    /** The web's Episodes drawer across the bottom (desktop-player f6), and the paused picture's resume disc above it: a
     * glass disc with a white Play glyph in the middle of what the drawer leaves (`PlayerChromeFrame` `resume`). */
    drawer: 480, resume: {disc: 88, icon: 36},
    /** Skip intro and Up next: the white prompt and the round dismiss beside it, and how far the corner sits above the bottom edge. */
    prompt: {height: forms(44, 52, 52, 72), radius: forms(10, 12, 12, 14), paddingX: forms(18, 24, 24, 36), dismiss: forms(0, 48, 44, 0), gap: 10, bottom: forms(26, 64, 64, 96)},
  },
  /** A page's second pane (`SplitFrame`): its width beside the page from tablet width (tablet-play 6 and 7, final3-tv-10;
   * the web from 1024 is desktop-live live-sheet). A phone draws the pane as a sheet. */
  pane: {width: {...forms(0, 380, 420, 640), web: 600}},
  /** TV Search: the keyboard column beside the results (final3-tv-09: 416 of 1600) and the Top result's 16:9 picture (400 of 1600). */
  /** Watch Together on TV (tv-more 11 to 16): the lobby card's width; the room's two columns (what is on, its controls and the
   * queue; the people and the invite) and the gap between them; the card of what is on; faces in the lobby and the people
   * list; a queue row's still; the form's side sheet narrow (Start a group) and wide (with the keyboard beside the fields). */
  together: {tv: {cardPad: {top: 48, x: 56, bottom: 52}, cardGaps: {faces: 26, title: 14, body: 38}, bodyMax: 820, card: 1180, nowWidth: 840, sideWidth: 688, columnsGap: 96, nowHeight: 290, lobbyFace: 56, faceOverlap: 14, memberFace: 64,
    queueStill: {width: 64, height: 36}, queueRow: 80, memberRow: 88, field: 72, formNarrow: 760, formWide: 1240}},
  live: {programmePanel: {tabletMin: 700, tablet: 400, landscape: 376, tv: 640}, recordedGrid: {wideMin: 700, phone: 2, tablet: 3, tv: 4}},
  /** TV (tv.html 5 `.sfield`, `.kb`, `.voice`): the keyboard 32 under the field; the voice hint 52 under the keyboard, its mic
   * a 56 circle with a 28 glyph. */
  search: {tvKeyboardGap: 32, tvVoice: {gap: 52, mic: 56, glyph: 28}, keyboardWidth: 500, topResultArt: 480, tvResultsGap: 80, tvFocusRoom: 52, onNowCardWidth: 244, resultRowArt: {poster: {width: 46, height: 69}, wide: {width: 100, height: 56}, square: {width: 56, height: 56}}},
  /** The Live TV guide grid: minutes to points (phone-guide g1, tablet-play 6, desktop-live live-guide, final3-tv-10), the
   * channel column, a row, a channel's mark, the time column of a list of airings, the ruler, the gap between cells. */
  guide: {
    perMinute: {...forms(3, 4, 4, 8), web: 8}, channel: {...forms(56, 176, 176, 300), web: 220}, row: {...forms(72, 72, 72, 100), web: 76},
    mark: forms(36, 40, 40, 56), timeColumn: forms(76, 76, 76, 120), ruler: 36, gap: 4, radius: 8, nowPill: 120,
  },
  /** The picture beside a row's words: a recording's 16:9 (a phone's row has none, phone-app 12) and a download's poster (tablet 11b, collections-34). */
  rowArt: {recording: forms(0, 132, 160, 220), download: forms(44, 48, 48, 72)},
  /** A quick tile's height (its square cover the same) and width (Recently played: phone-app 15a 58 x 190, final3-desktop-12 76 x 354,
   * final3-tv-11 112 x 420). A grid of them takes as many columns, two to four, as tiles of about that width fit, `gap` apart
   * (desktop-listen's quick grid: 12; TV keeps the 16 it had until a TV frame is measured). */
  quickTile: {height: forms(58, 76, 76, 112), width: forms(190, 350, 350, 420), gap: forms(12, 12, 12, 16)},
  /** Rule 9: the in-section state row's tile, and the error tile's tint of the record colour. */
  stateRow: {tile: forms(30, 30, 30, 40), iconShare: .6, errorTint: .16},
  /** Rule 12: the no-artwork placeholder's icon is a third of the box's short side. */
  placeholder: {iconShare: 1 / 3, lineAlpha: .08},
} as const;
export type FrameSpec = typeof frame;
