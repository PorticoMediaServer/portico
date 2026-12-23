' Trickplay scrub previews (Roku Channel Store Certification Requirement 4.7):
' pure BrightScript parsing, validation, frame lookup, and layout math matching
' packages/client-core/src/trickplay.ts and GET /v1/items/{id}/scrub-previews.
'
' The server owns the grid geometry and sheet URLs; this module rejects inconsistent
' or cross-item/cross-version answers and never invents sheet addresses of its own.

' Whether the server advertises scrub previews (`scrub-previews` in GET /v1/system capabilities).
function serverOffersScrubPreviews(system as dynamic) as boolean
    if type(system) <> "roAssociativeArray" then return false
    caps = system.capabilities
    if type(caps) <> "roArray" then return false
    for each cap in caps
        if trickplayIsString(cap) and cap = "scrub-previews" then return true
    end for
    return false
end function

' The scrub-previews descriptor path for one item and media version.
function scrubPreviewsPath(itemId as string, versionId as string) as string
    if not trickplayValidText(itemId, 512) or not trickplayValidText(versionId, 512) then return ""
    return "/v1/items/" + itemId.encodeUriComponent() + "/scrub-previews?version=" + versionId.encodeUriComponent()
end function

' Parses and validates GET /v1/items/{id}/scrub-previews?version=<versionId>.
' Returns invalid when unavailable (`available: false`) or malformed so the player keeps its plain scrubber.
function parseScrubPreviews(raw as dynamic, itemId as string, versionId as string) as dynamic
    if type(raw) <> "roAssociativeArray" then return invalid
    if not trickplayValidText(itemId, 512) or not trickplayValidText(versionId, 512) then return invalid
    if not trickplayIsString(raw.version) or raw.version <> versionId then return invalid
    if not trickplayIsBool(raw.available) then return invalid
    if raw.available <> true then return invalid

    rowsVal = raw.rows
    if rowsVal = invalid then rowsVal = raw.columns
    if not trickplayValidCount(raw.frameWidth, 4096) then return invalid
    if not trickplayValidCount(raw.frameHeight, 4096) then return invalid
    if not trickplayValidCount(raw.columns, 64) then return invalid
    if not trickplayValidCount(rowsVal, 64) then return invalid
    if not trickplayValidCount(raw.frameCount, 65536) then return invalid
    if not trickplayValidPositive(raw.intervalMs) then return invalid
    if not trickplayValidPositive(raw.durationMs) then return invalid
    if type(raw.sheets) <> "roArray" then return invalid

    frameW = int(raw.frameWidth)
    frameH = int(raw.frameHeight)
    columns = int(raw.columns)
    rows = int(rowsVal)
    frameCount = int(raw.frameCount)
    perSheet = columns * rows
    sheetCount = int((frameCount + perSheet - 1) / perSheet)
    if raw.sheets.count() <> sheetCount then return invalid

    base = "/v1/items/" + itemId.encodeUriComponent() + "/scrub-previews?"
    sheets = []
    for i = 0 to sheetCount - 1
        canonical = trickplayValidateSheetUrl(raw.sheets[i], base, versionId, i)
        if canonical = "" then return invalid
        sheets.push(canonical)
    end for

    return {
        version: versionId,
        itemId: itemId,
        frameWidth: frameW,
        frameHeight: frameH,
        columns: columns,
        rows: rows,
        sheetWidth: columns * frameW,
        sheetHeight: rows * frameH,
        intervalMs: cdbl(raw.intervalMs),
        durationMs: cdbl(raw.durationMs),
        frameCount: frameCount,
        sheetCount: sheetCount,
        sheets: sheets
    }
end function

' Fits one source frame inside maxW x maxH while preserving its aspect ratio.
function trickplayDisplaySize(frameW as integer, frameH as integer, maxW = 320 as integer, maxH = 180 as integer) as object
    if frameW <= 0 or frameH <= 0 or maxW <= 0 or maxH <= 0 then return {width: maxW, height: maxH}
    scaleW = maxW / (frameW * 1.0)
    scaleH = maxH / (frameH * 1.0)
    scale = scaleW
    if scaleH < scale then scale = scaleH
    w = int(frameW * scale + 0.5)
    h = int(frameH * scale + 0.5)
    if w < 1 then w = 1
    if h < 1 then h = 1
    return {width: w, height: h}
end function

' Caps sprite-sheet decode dimensions to <= maxDim (default 1920 px, what Roku keeps in memory without a warning) preserving aspect ratio,
' keeping GPU texture memory safe on low-end Roku sticks.
function trickplaySheetLoadSize(sheetW as integer, sheetH as integer, maxDim = 1920 as integer) as object
    if sheetW <= 0 or sheetH <= 0 then return {width: 1, height: 1}
    w = sheetW
    h = sheetH
    if maxDim > 0 and (w > maxDim or h > maxDim)
        scaleW = maxDim / (w * 1.0)
        scaleH = maxDim / (h * 1.0)
        scale = scaleW
        if scaleH < scale then scale = scaleH
        w = int(w * scale + 0.5)
        h = int(h * scale + 0.5)
        if w < 1 then w = 1
        if h < 1 then h = 1
    end if
    return {width: w, height: h}
end function

' Resolves the preview tile and sprite-sheet translation for a scrub position in milliseconds.
' Clamps positionMs cleanly to [0, durationMs] and frame index to [0, frameCount - 1].
' When displayW and displayH are positive, offsetX/offsetY/tileWidth/tileHeight/sheetWidth/sheetHeight
' are scaled for the clipped display viewport; otherwise native frameWidth x frameHeight is used.
function trickplayFrameAtMs(tp as dynamic, positionMs as double, displayW = 0 as integer, displayH = 0 as integer) as dynamic
    if type(tp) <> "roAssociativeArray" then return invalid
    if tp.frameCount = invalid or tp.frameCount <= 0 then return invalid
    if tp.columns = invalid or tp.columns <= 0 or tp.rows = invalid or tp.rows <= 0 then return invalid
    if tp.intervalMs = invalid or tp.intervalMs <= 0 or tp.durationMs = invalid or tp.durationMs <= 0 then return invalid
    if type(tp.sheets) <> "roArray" or tp.sheets.count() = 0 then return invalid
    if positionMs <> positionMs then return invalid

    ms = positionMs
    if ms < 0 then ms = cdbl(0)
    if ms > tp.durationMs then ms = tp.durationMs

    ratio = ms / tp.intervalMs
    if ratio < 0
        index = 0
    else if ratio >= cdbl(tp.frameCount - 1)
        index = tp.frameCount - 1
    else
        index = int(ratio)
    end if

    perSheet = tp.columns * tp.rows
    sheetIndex = int(index / perSheet)
    if sheetIndex < 0 or sheetIndex >= tp.sheets.count() then return invalid
    within = index mod perSheet
    col = within mod tp.columns
    row = int(within / tp.columns)

    tileW = tp.frameWidth
    tileH = tp.frameHeight
    if displayW > 0 and displayH > 0
        tileW = displayW
        tileH = displayH
    end if

    return {
        index: index,
        sheetIndex: sheetIndex,
        sheetUrl: tp.sheets[sheetIndex],
        col: col,
        row: row,
        offsetX: -col * tileW,
        offsetY: -row * tileH,
        tileWidth: tileW,
        tileHeight: tileH,
        sheetWidth: tp.columns * tileW,
        sheetHeight: tp.rows * tileH
    }
end function

' Computes the horizontal left-edge X for a preview card centred over anchorX,
' clamped inside [minX, maxX] so it never clips off the safe margins of 1080p.
function trickplayClampX(anchorX as float, cardWidth as float, minX as float, maxX as float) as float
    if cardWidth <= 0 then return minX
    span = maxX - minX
    if span <= cardWidth then return minX + (span - cardWidth) / 2.0
    leftX = anchorX - cardWidth / 2.0
    if leftX < minX then leftX = minX
    if leftX + cardWidth > maxX then leftX = maxX - cardWidth
    return leftX
end function

' --- internal validation helpers ------------------------------------------------------------

function trickplayIsString(x as dynamic) as boolean
    if x = invalid then return false
    return getInterface(x, "ifString") <> invalid
end function

function trickplayIsBool(x as dynamic) as boolean
    if x = invalid then return false
    t = lcase(type(x))
    return t = "boolean" or t = "roboolean"
end function

function trickplayIsNumber(x as dynamic) as boolean
    if x = invalid then return false
    t = lcase(type(x))
    return t = "integer" or t = "roint" or t = "longinteger" or t = "rolonginteger" or t = "float" or t = "rofloat" or t = "double" or t = "rodouble"
end function

function trickplayValidText(x as dynamic, maxLen as integer) as boolean
    if not trickplayIsString(x) then return false
    n = len(x)
    if n < 1 or n > maxLen then return false
    for i = 1 to n
        code = asc(mid(x, i, 1))
        if code < 32 or code = 127 then return false
    end for
    return true
end function

function trickplayValidCount(x as dynamic, maxVal as integer) as boolean
    if not trickplayIsNumber(x) then return false
    d = cdbl(x)
    if d <> d then return false
    return d >= cdbl(1) and d <= cdbl(maxVal) and cdbl(int(d)) = d
end function

function trickplayValidPositive(x as dynamic) as boolean
    if not trickplayIsNumber(x) then return false
    d = cdbl(x)
    if d <> d then return false
    maxMs = cdbl(1000000000) * cdbl(1000000)
    return d > cdbl(0) and d < maxMs
end function

function trickplayDecodeQueryValue(raw as string) as string
    return raw.replace("+", "%20").decodeUriComponent()
end function

function trickplayValidateSheetUrl(url as dynamic, base as string, versionId as string, expectedSheet as integer) as string
    if not trickplayValidText(url, 1024) then return ""
    if left(url, len(base)) <> base then return ""
    query = mid(url, len(base) + 1)
    if query = "" or instr(1, query, "#") > 0 then return ""
    pairs = query.split("&")
    if pairs.count() <> 2 then return ""
    hasVersion = false
    hasSheet = false
    gotVersion = ""
    gotSheet = ""
    for each pair in pairs
        eq = instr(1, pair, "=")
        if eq <= 1 then return ""
        k = trickplayDecodeQueryValue(left(pair, eq - 1))
        v = trickplayDecodeQueryValue(mid(pair, eq + 1))
        if k = "version"
            if hasVersion then return ""
            hasVersion = true
            gotVersion = v
        else if k = "sheet"
            if hasSheet then return ""
            hasSheet = true
            gotSheet = v
        else
            return ""
        end if
    end for
    if not hasVersion or not hasSheet then return ""
    if gotVersion <> versionId or gotSheet <> expectedSheet.toStr() then return ""
    return base + "version=" + versionId.encodeUriComponent() + "&sheet=" + expectedSheet.toStr()
end function
