# Foliate paginator

Official source: https://github.com/johnfactotum/foliate-js/blob/78914aef4466eb960965702401634c2cb348e9b1/paginator.js

Upstream commit: `78914aef4466eb960965702401634c2cb348e9b1`.
Original SHA-256: `51cec81572d5d182e231fe68ce9c3b5489a0976b36172060516336ba893565ea`.
MIT licence retained in `LICENSE`; compatible with Portico's GPLv3.

This is the pinned engine's paginator, with lifecycle and compatibility fixes
for Portico's abortable mounted surface. It has no stock reader chrome. The EPUB parser and
CFI implementation still come from the exact pinned `foliate-js` dependency.

Changes from upstream:

- Disconnect both resize observers on close; upstream unobserves the wrong
  paginator element and assumes a first view already exists.
- Cancel a pending iframe load and detach its listener on close.
- Fence late resource, font and animation-frame continuations after disposal.
- Remove the book transform and media-query listeners on every close, including
  close before the first section resolves. Destruction is idempotent.
- Replace one CSS-prefix lookbehind expression and `findLastIndex` with
  equivalent local helpers so the paginator parses and navigates on iOS15.1.
  These changes do not establish whole-engine or native-host acceptance.
- Apply the trusted app document's style nonce, before connection, to the
  paginator shadow layout and its two renderer-owned section style elements.
  Publication styles and their sanitization/CSP are unchanged; publication
  markup is never consulted for a nonce.

- Opt the Portico adapter into canonical320ms page transforms, physical settle-spring touch release and system/app160ms reduced fading; cancel original motion on view/layout/session retirement. Suppress spatial dragging under reduced policy, fade out an already held drag before withdrawing it, and bind each commanded turn to its original caller signal. Original canceled frame/load callbacks cannot adopt a later turn. Legacy non-opted-in paginator input remains unchanged.
- Take the release speed of a touch drag over its last 100 ms, not its last two points, so a finger or a resampled touch stepping back as it lifts cannot turn the page the other way.

- Say on every relocation whether it shows the end of the last linear section.
  Upstream reports only a fraction, which never reaches 1 on a last screen.

- Treat text that only touches a page's edge as out of view. Pages may have no
  gap between them, and upstream then takes the last line of the page before as
  the place being read, so a resize or a saved place returned a page early.
- Do not count a sub-pixel overflow of the last page's text as another page.
  Upstream then ended the chapter on an empty one.
- Leave every ended turn or drag on a whole page of text, including one that was
  refused, withdrawn, or met a section that would not load. A turn commanded
  during a drag lets go of the drag first.
- Tell the renderer's own scrolling from the reader's by the offset it left,
  not by a one-shot flag that a skipped scroll event could leave set.
- In scrolling mode, open the neighbouring section when a touch or wheel
  movement begins at a section's end (or start) and pulls on past it. Upstream
  stops there. The momentum of that movement does not scroll the new section.

The shared installed dependency and immutable dependency seed are unchanged.
