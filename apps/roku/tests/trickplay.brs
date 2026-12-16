' Pure BrightScript unit tests for source/Trickplay.brs (Roku cert 4.7):
' capability gating, ScrubPreviews validation, boundary frame clamping,
' sprite-sheet clipping/translation math, texture load capping, and horizontal safe clamping.

sub main()
    m._passed = 0
    m._failed = 0

    ' --- 1. Server capability detection (GET /v1/system) ---
    check("serverOffersScrubPreviews rejects invalid", not serverOffersScrubPreviews(invalid))
    check("serverOffersScrubPreviews rejects missing capabilities", not serverOffersScrubPreviews({}))
    check("serverOffersScrubPreviews rejects non-array capabilities", not serverOffersScrubPreviews({capabilities: "scrub-previews"}))
    check("serverOffersScrubPreviews false when capability absent", not serverOffersScrubPreviews({capabilities: ["queue-transitions", "live-tv"]}))
    check("serverOffersScrubPreviews true when capability advertised", serverOffersScrubPreviews({capabilities: ["queue-transitions", "scrub-previews"]}))

    ' --- 2. Endpoint path builder ---
    check("scrubPreviewsPath encodes item and version", scrubPreviewsPath("itm_1", "med_1") = "/v1/items/itm_1/scrub-previews?version=med_1")
    check("scrubPreviewsPath URI-encodes special chars", scrubPreviewsPath("it/1", "v 1&x") = "/v1/items/it%2F1/scrub-previews?version=v%201%26x")
    check("scrubPreviewsPath rejects empty itemId or versionId", scrubPreviewsPath("", "med_1") = "" and scrubPreviewsPath("itm_1", "") = "")

    ' --- 3. Parsing valid ScrubPreviews (matching packages/client-core/test/trickplay.test.ts) ---
    tp = parseScrubPreviews(validAnswer({}), "item", "med_1")
    check("valid 10x10 150-frame answer parses cleanly (rows defaults to columns)", tp <> invalid and tp.columns = 10 and tp.rows = 10 and tp.sheetCount = 2 and tp.frameCount = 150 and tp.sheetWidth = 3200 and tp.sheetHeight = 1800)
    check("canonical sheet URLs preserved in order", tp <> invalid and tp.sheets.count() = 2 and tp.sheets[0] = sheetPath(0) and tp.sheets[1] = sheetPath(1))

    ' Explicit non-square rows (5x4 = 20 frames/sheet, 25 frames => 2 sheets)
    rectRaw = validAnswer({columns: 5, rows: 4, frameCount: 25, intervalMs: 5000, durationMs: 125000})
    rectTp = parseScrubPreviews(rectRaw, "item", "med_1")
    check("explicit rows=4 with columns=5 parses with 2 sheets", rectTp <> invalid and rectTp.columns = 5 and rectTp.rows = 4 and rectTp.sheetCount = 2 and rectTp.sheetWidth = 1600 and rectTp.sheetHeight = 720)

    ' Reordered query params (?sheet=0&version=med_1) are accepted and canonicalized
    swapped = validAnswer({sheets: ["/v1/items/item/scrub-previews?sheet=0&version=med_1", "/v1/items/item/scrub-previews?sheet=1&version=med_1"]})
    swappedTp = parseScrubPreviews(swapped, "item", "med_1")
    check("swapped version/sheet query params parse and canonicalize", swappedTp <> invalid and swappedTp.sheets[0] = sheetPath(0) and swappedTp.sheets[1] = sheetPath(1))

    ' --- 4. Unavailable and malformed answers return invalid ---
    check("available=false returns invalid cleanly", parseScrubPreviews({version: "med_1", available: false}, "item", "med_1") = invalid)
    check("invalid/non-object raw returns invalid", parseScrubPreviews(invalid, "item", "med_1") = invalid and parseScrubPreviews("nope", "item", "med_1") = invalid)

    badCases = [
        {name: "wrong version", raw: validAnswer({version: "med_2"})},
        {name: "non-boolean available", raw: validAnswer({available: "true"})},
        {name: "zero columns", raw: validAnswer({columns: 0})},
        {name: "fractional columns", raw: validAnswer({columns: 2.5})},
        {name: "columns > 64", raw: validAnswer({columns: 65})},
        {name: "zero rows", raw: validAnswer({rows: 0})},
        {name: "zero frameWidth", raw: validAnswer({frameWidth: 0})},
        {name: "frameWidth > 4096", raw: validAnswer({frameWidth: 4097})},
        {name: "zero frameHeight", raw: validAnswer({frameHeight: 0})},
        {name: "zero frameCount", raw: validAnswer({frameCount: 0})},
        {name: "zero intervalMs", raw: validAnswer({intervalMs: 0})},
        {name: "negative durationMs", raw: validAnswer({durationMs: -1})},
        {name: "too few sheets", raw: validAnswer({sheets: [sheetPath(0)]})},
        {name: "too many sheets", raw: validAnswer({sheets: [sheetPath(0), sheetPath(1), sheetPath(2)]})},
        {name: "other item path", raw: validAnswer({sheets: [sheetPath(0), "/v1/items/other/scrub-previews?version=med_1&sheet=1"]})},
        {name: "other version in sheet", raw: validAnswer({sheets: [sheetPath(0), "/v1/items/item/scrub-previews?version=med_2&sheet=1"]})},
        {name: "duplicate sheet 0", raw: validAnswer({sheets: [sheetPath(0), sheetPath(0)]})},
        {name: "swapped sheet indices", raw: validAnswer({sheets: [sheetPath(1), sheetPath(0)]})},
        {name: "absolute external URL", raw: validAnswer({sheets: [sheetPath(0), "https://elsewhere.test" + sheetPath(1)]})},
        {name: "extra query param", raw: validAnswer({sheets: [sheetPath(0), sheetPath(1) + "&extra=1"]})},
        {name: "fragment in sheet URL", raw: validAnswer({sheets: [sheetPath(0), sheetPath(1) + "#frag"]})},
        {name: "control char in sheet URL", raw: validAnswer({sheets: [sheetPath(0), sheetPath(1) + chr(10)]})}
    ]
    for each bc in badCases
        check("rejects invalid ScrubPreviews: " + bc.name, parseScrubPreviews(bc.raw, "item", "med_1") = invalid)
    end for

    ' --- 5. Boundary frame index clamping & sprite-sheet math ---
    fNeg = trickplayFrameAtMs(tp, cdbl(-5000))
    check("negative position clamps to frame 0", fNeg <> invalid and fNeg.index = 0 and fNeg.sheetIndex = 0 and fNeg.col = 0 and fNeg.row = 0 and fNeg.offsetX = 0 and fNeg.offsetY = 0)

    f0 = trickplayFrameAtMs(tp, cdbl(0))
    check("position 0 resolves frame 0 at origin", f0 <> invalid and f0.index = 0 and f0.sheetIndex = 0 and f0.col = 0 and f0.row = 0 and f0.offsetX = 0 and f0.offsetY = 0 and f0.sheetUrl = sheetPath(0))

    fBefore1 = trickplayFrameAtMs(tp, cdbl(9999))
    check("9999ms stays on frame 0", fBefore1 <> invalid and fBefore1.index = 0)

    f1 = trickplayFrameAtMs(tp, cdbl(10000))
    check("10000ms steps to frame 1 (col 1, row 0)", f1 <> invalid and f1.index = 1 and f1.sheetIndex = 0 and f1.col = 1 and f1.row = 0 and f1.offsetX = -320 and f1.offsetY = 0)

    fMid = trickplayFrameAtMs(tp, cdbl(475000))
    check("mid-sheet 475s resolves frame 47 (sheet 0, col 7, row 4)", fMid <> invalid and fMid.index = 47 and fMid.sheetIndex = 0 and fMid.col = 7 and fMid.row = 4 and fMid.offsetX = -2240 and fMid.offsetY = -720)

    fLastSheet0 = trickplayFrameAtMs(tp, cdbl(999999))
    check("999.999s resolves last cell of sheet 0 (frame 99, col 9, row 9)", fLastSheet0 <> invalid and fLastSheet0.index = 99 and fLastSheet0.sheetIndex = 0 and fLastSheet0.col = 9 and fLastSheet0.row = 9 and fLastSheet0.offsetX = -2880 and fLastSheet0.offsetY = -1620 and fLastSheet0.sheetUrl = sheetPath(0))

    fRoll = trickplayFrameAtMs(tp, cdbl(1000000))
    check("1000s rolls over cleanly to sheet 1 frame 100 (col 0, row 0)", fRoll <> invalid and fRoll.index = 100 and fRoll.sheetIndex = 1 and fRoll.col = 0 and fRoll.row = 0 and fRoll.offsetX = 0 and fRoll.offsetY = 0 and fRoll.sheetUrl = sheetPath(1))

    ' Parity with packages/client-core/test/trickplay.test.ts: 1234s => frame 123, sheet 1, col 3, row 2
    fParity = trickplayFrameAtMs(tp, cdbl(1234000))
    check("1234s matches client-core (index 123, sheet 1, col 3, row 2, offset -960/-360)", fParity <> invalid and fParity.index = 123 and fParity.sheetIndex = 1 and fParity.col = 3 and fParity.row = 2 and fParity.offsetX = -960 and fParity.offsetY = -360 and fParity.tileWidth = 320 and fParity.tileHeight = 180 and fParity.sheetUrl = sheetPath(1))

    fEnd = trickplayFrameAtMs(tp, cdbl(1500000))
    check("exact durationMs clamps to last frame 149 (sheet 1, col 9, row 4)", fEnd <> invalid and fEnd.index = 149 and fEnd.sheetIndex = 1 and fEnd.col = 9 and fEnd.row = 4 and fEnd.offsetX = -2880 and fEnd.offsetY = -720)

    fPast = trickplayFrameAtMs(tp, cdbl(1900000))
    check("past end-of-video clamps to last frame 149", fPast <> invalid and fPast.index = 149 and fPast.sheetIndex = 1 and fPast.col = 9 and fPast.row = 4)

    ' Scaled display viewport math (e.g. 240x135)
    fScaled = trickplayFrameAtMs(tp, cdbl(1234000), 240, 135)
    check("scaled displayW/H computes exact scaled offsets and sheet size", fScaled <> invalid and fScaled.tileWidth = 240 and fScaled.tileHeight = 135 and fScaled.offsetX = -720 and fScaled.offsetY = -270 and fScaled.sheetWidth = 2400 and fScaled.sheetHeight = 1350)

    ' Non-square 5x4 grid rollover at index 20 (100s)
    fRectRoll = trickplayFrameAtMs(rectTp, cdbl(100000))
    check("5x4 grid rolls over to sheet 1 at frame 20 (100s)", fRectRoll <> invalid and fRectRoll.index = 20 and fRectRoll.sheetIndex = 1 and fRectRoll.col = 0 and fRectRoll.row = 0)
    fRectLast = trickplayFrameAtMs(rectTp, cdbl(124999))
    check("5x4 grid last frame 24 sits at sheet 1 col 4 row 0", fRectLast <> invalid and fRectLast.index = 24 and fRectLast.sheetIndex = 1 and fRectLast.col = 4 and fRectLast.row = 0)

    ' Long-form 4-hour VOD (14,400,000 ms) Double precision test
    longSheets = []
    for s = 0 to 14
        longSheets.push(sheetPath(s))
    end for
    longTp = parseScrubPreviews(validAnswer({durationMs: 14400000, intervalMs: 10000, frameCount: 1440, sheets: longSheets}), "item", "med_1")
    fLong = trickplayFrameAtMs(longTp, cdbl(14355000))
    check("4-hour VOD maintains exact precision at 3h59m15s (index 1435, sheet 14, col 5, row 3)", fLong <> invalid and fLong.index = 1435 and fLong.sheetIndex = 14 and fLong.col = 5 and fLong.row = 3)

    ' --- 6. Display sizing & GPU texture load-size capping ---
    d169 = trickplayDisplaySize(320, 180, 320, 180)
    check("16:9 320x180 fits 1:1 in 320x180", d169.width = 320 and d169.height = 180)
    d43 = trickplayDisplaySize(320, 240, 320, 180)
    check("4:3 320x240 fits height-limited to 240x180 without stretch", d43.width = 240 and d43.height = 180)
    dScope = trickplayDisplaySize(320, 134, 320, 180)
    check("2.39:1 320x134 fits width-limited to 320x134", dScope.width = 320 and dScope.height = 134)

    capLarge = trickplaySheetLoadSize(3200, 1800, 2048)
    check("3200x1800 sheet load size caps proportionally to 2048x1152", capLarge.width = 2048 and capLarge.height = 1152)
    capSmall = trickplaySheetLoadSize(1600, 900, 2048)
    check("1600x900 sheet load size stays unscaled at 1600x900", capSmall.width = 1600 and capSmall.height = 900)

    ' --- 7. Safe horizontal margin clamping on 1080p (left=96, right=1824, cardW=332) ---
    check("thumb at left margin clamps card left edge to 96", trickplayClampX(96.0, 332.0, 96.0, 1824.0) = 96.0)
    check("thumb past left margin clamps card left edge to 96", trickplayClampX(0.0, 332.0, 96.0, 1824.0) = 96.0)
    check("thumb near left edge clamps until half-card clears 96", trickplayClampX(200.0, 332.0, 96.0, 1824.0) = 96.0)
    check("thumb at screen centre (960) centres card at 794", trickplayClampX(960.0, 332.0, 96.0, 1824.0) = 794.0)
    check("thumb near right edge clamps right edge to 1824 (left=1492)", trickplayClampX(1750.0, 332.0, 96.0, 1824.0) = 1492.0)
    check("thumb at right margin (1824) clamps left edge to 1492", trickplayClampX(1824.0, 332.0, 96.0, 1824.0) = 1492.0)
    check("thumb past right margin clamps left edge to 1492", trickplayClampX(1920.0, 332.0, 96.0, 1824.0) = 1492.0)
    check("narrow span centres card cleanly", trickplayClampX(100.0, 400.0, 100.0, 300.0) = 0.0)

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

function sheetPath(n as integer) as string
    return "/v1/items/item/scrub-previews?version=med_1&sheet=" + n.toStr()
end function

function validAnswer(overrides as object) as object
    a = {
        version: "med_1",
        available: true,
        durationMs: 1500000,
        intervalMs: 10000,
        frameWidth: 320,
        frameHeight: 180,
        columns: 10,
        frameCount: 150,
        sheets: [sheetPath(0), sheetPath(1)]
    }
    for each k in overrides
        a[k] = overrides[k]
    end for
    return a
end function

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub
