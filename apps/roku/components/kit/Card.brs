sub init()
    m.frame = m.top.findNode("frame")
    m.ownRing = m.top.findNode("ownRing")
    m.box = m.top.findNode("box")
    m.over = m.top.findNode("over")
    m.clip = m.top.findNode("clip")
    m.plate = m.top.findNode("plate")
    m.art = m.top.findNode("art")
    m.shade = m.top.findNode("shade")
    m.title = m.top.findNode("title")
    m.sub = m.top.findNode("sub")
    ' Lazily instantiated subtrees: created only when an item's kind/data actually requires them.
    m.tiles = invalid
    m.person = invalid
    m.faceDisc = invalid
    m.faceInitials = invalid
    m.faceClip = invalid
    m.facePhoto = invalid
    m.faceName = invalid
    m.facePart = invalid
    m.made = invalid
    m.madeGlyph = invalid
    m.madeRule = invalid
    m.madeTitle = invalid
    m.track = invalid
    m.bar = invalid
    m.corner = invalid
    m.cornerPlate = invalid
    m.tick = invalid
    m.tickPlate = invalid
    m.badgePlate = invalid
    m.badge = invalid

    c = colours()
    k = metrics()
    m.focusScale = k.focusScale
    m.focusSpread = k.focusSpread
    m.plate.blendColor = c.raised
    ' Scoped so recycled or removed cards never leak observers on m.global.
    if m.global <> invalid then m.global.observeFieldScoped("pageShownAgain", "onShownAgain")
    setType(m.title, "wideTitle", c.text)
    setType(m.sub, "cardSubtitle", c.textSecondary)
    m.w = 0
    m.h = 0
    m.fullH = 0
    m.padX = -1
    m.padY = -1
    m.shiftY = 0
    m.redraw = 0
    m.lastMaskUri = ""
    m.lastMaskW = -1
    m.lastMaskH = -1
    m.lastRingUri = "pkg:/images/focus-14.9.png"
    m.lastScale = -1.0
end sub

' Lazily constructs the 4-tile collection mosaic subtree inside m.clip (below m.shade).
sub ensureTiles()
    if m.tiles <> invalid then return
    tiles = createObject("roSGNode", "Group")
    tiles.id = "tiles"
    tiles.visible = false
    for i = 0 to 3
        tile = tiles.createChild("Poster")
        tile.loadWidth = 100
        tile.loadHeight = 100
        tile.loadDisplayMode = "scaleToZoom"
    end for
    m.clip.insertChild(tiles, 1)
    m.tiles = tiles
end sub

' Lazily constructs the circular person portrait subtree.
sub ensurePerson()
    if m.person <> invalid then return
    c = colours()
    person = m.frame.createChild("Group")
    person.id = "person"
    person.visible = false
    person.translation = [0, 16]

    faceDisc = person.createChild("Poster")
    faceDisc.id = "faceDisc"
    faceDisc.uri = "pkg:/images/disc.png"
    faceDisc.width = 150
    faceDisc.height = 150
    faceDisc.blendColor = c.raisedBright

    faceInitials = person.createChild("Label")
    faceInitials.id = "faceInitials"
    faceInitials.width = 150
    faceInitials.height = 150
    faceInitials.horizAlign = "center"
    faceInitials.vertAlign = "center"
    setType(faceInitials, "personInitials", c.textSecondary)

    faceClip = person.createChild("MaskGroup")
    faceClip.id = "faceClip"
    faceClip.maskUri = "pkg:/images/disc.png"
    faceClip.maskSize = [150, 150]

    facePhoto = faceClip.createChild("Poster")
    facePhoto.id = "facePhoto"
    facePhoto.width = 150
    facePhoto.height = 150
    facePhoto.loadWidth = 150
    facePhoto.loadHeight = 150
    facePhoto.loadDisplayMode = "scaleToZoom"

    faceName = person.createChild("Label")
    faceName.id = "faceName"
    faceName.horizAlign = "center"
    setType(faceName, "cardTitle", c.text)

    facePart = person.createChild("Label")
    facePart.id = "facePart"
    facePart.horizAlign = "center"
    setType(facePart, "cardSubtitle", c.textTertiary)

    m.person = person
    m.faceDisc = faceDisc
    m.faceInitials = faceInitials
    m.faceClip = faceClip
    m.facePhoto = facePhoto
    m.faceName = faceName
    m.facePart = facePart
end sub

' Lazily constructs the generated cover subtree for titles without artwork.
sub ensureMade()
    if m.made <> invalid then return
    c = colours()
    made = createObject("roSGNode", "Group")
    made.id = "made"
    made.visible = false

    madeGlyph = made.createChild("Label")
    madeGlyph.id = "madeGlyph"
    madeGlyph.horizAlign = "right"
    madeGlyph.opacity = 0.085
    setType(madeGlyph, "lockup", c.text)

    madeRule = made.createChild("Rectangle")
    madeRule.id = "madeRule"
    madeRule.height = 3
    madeRule.color = c.coverRule

    madeTitle = made.createChild("Label")
    madeTitle.id = "madeTitle"
    madeTitle.wrap = true
    madeTitle.maxLines = 5
    madeTitle.ellipsizeOnBoundary = true
    setType(madeTitle, "coverTitle", c.text)

    m.over.insertChild(made, 0)
    m.made = made
    m.madeGlyph = madeGlyph
    m.madeRule = madeRule
    m.madeTitle = madeTitle
end sub

sub layoutMade()
    if m.made = invalid or m.w <= 0 then return
    m.madeRule.width = m.w * 0.09
    m.madeRule.translation = [m.w * 0.10, m.w * 0.12]
    m.madeTitle.width = m.w * 0.80
    m.madeTitle.translation = [m.w * 0.10, m.w * 0.12 + m.w * 0.077]
    m.madeGlyph.width = m.w
    m.madeGlyph.translation = [0, m.h - 128]
end sub

sub ensureProgress()
    if m.track <> invalid then return
    c = colours()
    m.track = m.over.createChild("Rectangle")
    m.track.id = "track"
    m.track.height = 6
    m.track.visible = false
    m.track.color = c.trackOnArt
    m.bar = m.over.createChild("Rectangle")
    m.bar.id = "bar"
    m.bar.height = 6
    m.bar.visible = false
    m.bar.color = c.accent
end sub

sub ensureCorner()
    if m.corner <> invalid then return
    c = colours()
    m.cornerPlate = m.over.createChild("Poster")
    m.cornerPlate.id = "cornerPlate"
    m.cornerPlate.uri = "pkg:/images/round-6.9.png"
    m.cornerPlate.height = 36
    m.cornerPlate.visible = false
    m.cornerPlate.blendColor = c.onArt
    m.corner = m.over.createChild("Label")
    m.corner.id = "corner"
    m.corner.height = 36
    m.corner.vertAlign = "center"
    m.corner.visible = false
    setType(m.corner, "tag", c.text)
end sub

sub ensureTick()
    if m.tick <> invalid then return
    c = colours()
    m.tickPlate = m.over.createChild("Poster")
    m.tickPlate.id = "tickPlate"
    m.tickPlate.uri = "pkg:/images/disc.png"
    m.tickPlate.width = 40
    m.tickPlate.height = 40
    m.tickPlate.translation = [14, 14]
    m.tickPlate.visible = false
    m.tickPlate.blendColor = c.onArt
    m.tick = m.over.createChild("Poster")
    m.tick.id = "tick"
    m.tick.uri = "pkg:/images/i-check-28.png"
    m.tick.width = 24
    m.tick.height = 24
    m.tick.translation = [22, 22]
    m.tick.visible = false
end sub

sub ensureBadge()
    if m.badge <> invalid then return
    c = colours()
    m.badgePlate = m.over.createChild("Poster")
    m.badgePlate.id = "badgePlate"
    m.badgePlate.uri = "pkg:/images/round-6.9.png"
    m.badgePlate.visible = false
    m.badgePlate.blendColor = c.accent
    m.badge = m.over.createChild("Label")
    m.badge.id = "badge"
    m.badge.visible = false
    setType(m.badge, "badge", c.actionInk)
end sub

sub clearTileUris()
    if m.tiles = invalid then return
    for i = 0 to 3
        tile = m.tiles.getChild(i)
        if tile <> invalid and tile.uri <> "" then tile.uri = ""
    end for
end sub

sub syncClipMask(w as float, h as float)
    if w <= 0 or h <= 0 then return
    if w <> m.lastMaskW or h <> m.lastMaskH
        m.lastMaskW = w
        m.lastMaskH = h
        m.clip.translation = [0, 0]
        m.clip.maskSize = [w, h]
    end if
end sub

sub layoutArtNodes(aside as boolean, overlay as boolean)
    w = m.w
    h = m.h
    if w <= 0 or h <= 0 then return
    if aside
        ' a cover on a wide card: whole, at the right, with the title and progress beside it on the plate
        m.art.width = h - 24
        m.art.height = h - 24
        m.art.translation = [w - h + 12, 12]
    else
        m.art.width = w
        m.art.height = h
        m.art.translation = [0, 0]
    end if
    if m.tiles <> invalid and m.tiles.visible
        halfW = w / 2
        halfH = h / 2
        for i = 0 to 3
            tile = m.tiles.getChild(i)
            if tile <> invalid
                tile.width = halfW
                tile.height = halfH
                tile.translation = [(i mod 2) * halfW, int(i / 2) * halfH]
            end if
        end for
    end if
    m.shade.visible = (overlay and not aside)
    if m.shade.visible
        m.shade.width = w
        m.shade.height = h * 0.62
        m.shade.translation = [0, h - h * 0.62]
    end if
end sub

function cardPadX(item as dynamic) as integer
    if item <> invalid and item.padX <> invalid then return item.padX
    return 0
end function

function cardPadY(item as dynamic) as integer
    if item <> invalid and item.padY <> invalid then return item.padY
    return metrics().cardPad
end function

sub onLayout()
    if applyBox() then onContent()
end sub

function applyBox() as boolean
    item = m.top.itemContent
    padX = cardPadX(item)
    padY = cardPadY(item)
    w = m.top.width - padX * 2
    h = m.top.height - padY * 2
    if w <= 0 or h <= 0 then return false
    if w = m.w and h = m.fullH and padX = m.padX and padY = m.padY then return false
    m.padX = padX
    m.padY = padY
    m.frame.translation = [padX, padY]
    m.w = w
    m.h = h
    m.fullH = h
    m.lastScale = -1.0
    m.box.scaleRotateCenter = [w / 2, h / 2]
    m.over.scaleRotateCenter = [w / 2, h / 2]
    m.plate.width = w
    m.plate.height = h
    layoutMade()
    maskUri = "pkg:/images/mask-" + int(w).toStr() + "x" + int(h).toStr() + ".png"
    if maskUri <> m.lastMaskUri
        m.lastMaskUri = maskUri
        m.clip.maskUri = maskUri
    end if
    syncClipMask(w, h)
    m.art.width = w
    m.art.height = h
    m.art.loadWidth = int(w)
    m.art.loadHeight = int(h)
    layoutArtNodes(false, false)
    grow(1)
    m.title.width = w - 40
    m.title.translation = [20, h - 96]
    m.sub.width = w - 40
    m.sub.translation = [20, h - 60]
    if m.track <> invalid
        m.track.width = w - 40
        m.track.translation = [20, h - 24]
        m.bar.translation = [20, h - 24]
    end if
    return true
end function

sub onContent()
    item = m.top.itemContent
    applyBox()
    if item = invalid or m.w = 0
        if m.art.uri <> "" then m.art.uri = ""
        if m.facePhoto <> invalid and m.facePhoto.uri <> "" then m.facePhoto.uri = ""
        clearTileUris()
        return
    end if
    m.lastScale = -1.0
    isPerson = (item.kind = "person")
    if isPerson then ensurePerson()
    if m.person <> invalid then m.person.visible = isPerson
    m.ownRing.visible = not isPerson
    m.box.visible = not isPerson
    m.clip.visible = not isPerson
    m.over.visible = not isPerson
    if isPerson
        if m.art.uri <> "" then m.art.uri = ""
        if m.tiles <> invalid then m.tiles.visible = false
        clearTileUris()
        x = (m.w - 150) / 2
        m.faceDisc.translation = [x, 0]
        m.faceInitials.translation = [x, 0]
        m.faceClip.translation = [x, 0]
        wantFace = ""
        if item.art <> invalid then wantFace = item.art
        if m.facePhoto.uri <> wantFace then m.facePhoto.uri = wantFace
        m.faceInitials.text = item.badge
        m.faceName.width = m.w + 20
        m.faceName.translation = [-10, 162]
        m.faceName.text = item.title
        m.facePart.width = m.w + 20
        m.facePart.text = item.sub
        ' a name is a card title: one line, ending in an ellipsis, so the part always sits under it
        m.facePart.translation = [-10, 194]
        onFocus()
        return
    end if
    if m.facePhoto <> invalid and m.facePhoto.uri <> "" then m.facePhoto.uri = ""
    c = colours()
    if item.skeleton = true
        if m.art.uri <> "" then m.art.uri = ""
        if m.tiles <> invalid then m.tiles.visible = false
        clearTileUris()
        m.clip.visible = false
        m.over.visible = false
        m.h = m.fullH
        if item.artHeight <> invalid and item.artHeight > 0 then m.h = item.artHeight
        m.box.translation = [0, 0]
        m.plate.height = m.h
        m.plate.blendColor = c.raisedHigh
        m.plate.visible = true
        return
    end if
    m.plate.blendColor = c.raised
    ' A cover is shown whole, in its own shape; other art fills the card.
    ' An episode card: the picture is 16:9 at the top and the words go under it.
    under = (item.under = true)
    if under then m.h = m.w * 9 / 16 else m.h = m.fullH
    if under and item.artHeight <> invalid and item.artHeight > 0 then m.h = item.artHeight
    ' An audiobook or album with no cover gets a square generated one, as its real covers are square.
    m.shiftY = 0
    if item.art = "" and not item.overlay and not under and m.fullH > m.w and (item.kind = "audiobook" or item.kind = "album" or item.kind = "track")
        m.h = m.w
        m.shiftY = (m.fullH - m.w) / 2
    end if
    m.box.scaleRotateCenter = [m.w / 2, m.h / 2]
    m.over.scaleRotateCenter = [m.w / 2, m.h / 2]
    m.box.translation = [0, m.shiftY]
    m.over.translation = [0, m.shiftY]
    m.art.height = m.h
    m.art.loadWidth = int(m.w)
    m.art.loadHeight = int(m.h)
    m.plate.height = m.h
    maskUri = "pkg:/images/mask-" + int(m.w).toStr() + "x" + int(m.h).toStr() + ".png"
    if maskUri <> m.lastMaskUri
        m.lastMaskUri = maskUri
        m.clip.maskUri = maskUri
    end if
    syncClipMask(m.w, m.h)
    overlay = (item.overlay = true)
    ' Square cards fill the square cleanly (true 1:1 covers stay uncropped, and fallback posters avoid black pillars).
    wholeFit = (item.whole = true and (overlay or m.w <> m.h))
    aside = (overlay and item.whole = true and item.art <> "")
    ' four posters, when the content carries them, cover the one picture (skip decoding hidden m.art)
    mosaic = (item.tiles <> invalid and item.tiles.count() = 4)
    if mosaic then ensureTiles()
    if m.tiles <> invalid then m.tiles.visible = mosaic
    layoutArtNodes(aside, overlay)
    if mosaic
        if m.art.uri <> "" then m.art.uri = ""
        tileW = int(m.w / 2)
        tileH = int(m.h / 2)
        for i = 0 to 3
            tile = m.tiles.getChild(i)
            tile.loadWidth = tileW
            tile.loadHeight = tileH
            if tile.uri <> item.tiles[i] then tile.uri = item.tiles[i]
        end for
    else
        clearTileUris()
        if item.art = ""
            ' no picture: the generated cover, with the title on it unless the card already words it
            m.art.loadDisplayMode = "noScale"
            wantArt = "pkg:/images/cover-" + coverTint(item.title).toStr() + ".jpg"
            if m.art.uri <> wantArt then m.art.uri = wantArt
            if not overlay and (not under or item.oneLine = true)
                ensureMade()
                layoutMade()
                fitMadeTitle(item.title)
                m.madeGlyph.text = ucase(left(item.title, 1))
            end if
        else
            if wholeFit then m.art.loadDisplayMode = "scaleToFit" else m.art.loadDisplayMode = "scaleToZoom"
            if m.art.uri <> item.art then m.art.uri = item.art
        end if
    end if
    showMade = (not mosaic and item.art = "" and not overlay and (not under or item.oneLine = true))
    if m.made <> invalid then m.made.visible = showMade
    m.plate.visible = (mosaic or (item.art <> "" and (overlay or not wholeFit)))
    m.title.visible = overlay
    m.sub.visible = overlay
    hasBar = (overlay or under) and item.progress >= 0
    if hasBar then ensureProgress()
    if m.track <> invalid
        m.track.visible = hasBar
        m.bar.visible = hasBar
    end if
    wordsWidth = m.w - 40
    if overlay
        m.title.text = item.title
        m.sub.text = item.sub
        m.title.width = m.w - 40
        m.title.wrap = false
        if item.whole and item.art <> ""
            ' beside a cover the words have less room: the title takes a second line before it is cut
            wordsWidth = m.w - m.h - 30
            m.title.width = wordsWidth
            m.title.wrap = true
            m.title.maxLines = 2
        end if
        m.title.translation = [20, m.h - 96]
        if item.whole and item.art <> "" and len(item.title) * 14 > wordsWidth then m.title.translation = [20, m.h - 128]
        m.sub.translation = [20, m.h - 60]
        setType(m.title, "wideTitle", c.text)
    else if under
        m.title.visible = true
        m.sub.visible = true
        m.title.text = item.title
        m.sub.text = item.sub
        m.title.width = m.w
        if item.oneLine = true
            ' a poster in a grid or row: its title and year one line each, the title ending in an ellipsis
            m.title.wrap = false
            setType(m.title, "cardTitle", c.text)
            setType(m.sub, "cardSubtitle", c.textTertiary)
            m.title.translation = [0, m.h + 24]
            m.sub.translation = [0, m.h + 56]
        else
            m.title.wrap = true
            m.title.maxLines = 2
            setType(m.title, "episodeTitle", c.text)
            setType(m.sub, "cardSubtitle", c.textSecondary)
            m.title.translation = [0, m.h + 26]
            ' the episode's number sits under the title however many lines it takes, with the same gap
            m.sub.translation = [0, m.h + 26 + m.title.boundingRect().height + 4]
        end if
    end if
    if hasBar and m.track <> invalid
        if under
            m.track.translation = [12, m.h - 14]
            m.bar.translation = [12, m.h - 14]
            m.track.width = m.w - 24
            m.bar.width = (m.w - 24) * item.progress
        else
            m.track.translation = [20, m.h - 24]
            m.bar.translation = [20, m.h - 24]
            m.track.width = wordsWidth
            m.bar.width = wordsWidth * item.progress
        end if
    end if
    hasCorner = (item.corner <> invalid and item.corner <> "")
    if hasCorner then ensureCorner()
    if m.corner <> invalid
        m.corner.visible = hasCorner
        m.cornerPlate.visible = hasCorner
        if hasCorner
            m.corner.text = item.corner
            cw = m.corner.boundingRect().width + 24
            m.cornerPlate.width = cw
            m.cornerPlate.translation = [m.w - cw - 14, 14]
            m.corner.translation = [m.w - cw - 2, 14]
        end if
    end if
    showTick = (item.played = true and item.badge = "")
    if showTick then ensureTick()
    if m.tick <> invalid
        m.tick.visible = showTick
        m.tickPlate.visible = showTick
    end if
    hasBadge = (item.badge <> invalid and item.badge <> "")
    if hasBadge then ensureBadge()
    if m.badge <> invalid
        m.badge.visible = hasBadge
        m.badgePlate.visible = hasBadge
        if hasBadge
            m.badge.text = item.badge
            bw = m.badge.boundingRect().width + 22
            m.badgePlate.width = bw
            m.badgePlate.height = 34
            m.badgePlate.translation = [12, 12]
            m.badge.translation = [23, 17]
        end if
    end if
    ' a card handed new content keeps whatever focus look it last had; draw the one it has now
    onFocus()
end sub

sub onFocus()
    p = m.top.focusPercent
    if not (m.top.rowListHasFocus or m.top.gridHasFocus) then p = 0
    zoom = focusZoom()
    grow(1 + (zoom - 1) * p)
    ring = m.ownRing
    inGrid = (m.top.gridHasFocus and p > 0)
    ring.visible = inGrid
    if not inGrid then return
    item = m.top.itemContent
    if item <> invalid and item.kind = "person" and m.person <> invalid
        ' a round ring round the face (an artist in a music grid), which sits centred at the card's top
        across = 150 * m.focusScale * 296 / 216
        if m.lastRingUri <> "pkg:/images/focus-disc.png"
            m.lastRingUri = "pkg:/images/focus-disc.png"
            ring.uri = m.lastRingUri
        end if
        ring.opacity = p
        ring.width = across
        ring.height = across
        ring.translation = [(m.w - across) / 2, m.person.translation[1] + 75 - across / 2]
        return
    end if
    if m.lastRingUri <> "pkg:/images/focus-14.9.png"
        m.lastRingUri = "pkg:/images/focus-14.9.png"
        ring.uri = m.lastRingUri
    end if
    out = m.focusSpread + 6
    w = m.w * zoom
    h = m.h * zoom
    ring.opacity = p
    ring.translation = [(m.w - w) / 2 - out, (m.h - h) / 2 - out]
    ring.width = w + out * 2
    ring.height = h + out * 2
end sub

' Roku MaskGroup ignores parent scale, so box and over scale while clip grows by maskSize.
sub grow(s as float)
    if m.w = 0 then return
    if s = m.lastScale then return
    m.lastScale = s
    if m.redraw = invalid then m.redraw = 0
    item = m.top.itemContent
    aside = (item <> invalid and item.overlay = true and item.whole = true and item.art <> "")
    m.box.scale = [s, s]
    m.over.scale = [s, s]
    w = m.w * s
    h = m.h * s
    if item <> invalid and item.under = true
        ' words under a picture stay their size and place; only the picture grows, and its inset progress line with it
        m.over.scale = [1, 1]
        if m.track <> invalid and m.track.visible
            inset = 12 * s
            barW = w - inset * 2
            m.track.translation = [(m.w - w) / 2 + inset, (m.h + h) / 2 - 14 * s]
            m.track.width = barW
            m.bar.translation = m.track.translation
            if item.progress >= 0 then m.bar.width = barW * item.progress
        end if
    end if
    shiftY = 0
    if m.shiftY <> invalid then shiftY = m.shiftY
    m.clip.translation = [(m.w - w) / 2, (m.h - h) / 2 + shiftY]
    m.clip.maskSize = [w, h + m.redraw]
    m.lastMaskW = w
    m.lastMaskH = h
    m.art.width = w
    m.art.height = h
    m.art.translation = [0, 0]
    if m.tiles <> invalid and m.tiles.visible
        for i = 0 to 3
            tile = m.tiles.getChild(i)
            if tile <> invalid
                tile.width = w / 2
                tile.height = h / 2
                tile.translation = [(i mod 2) * w / 2, int(i / 2) * h / 2]
            end if
        end for
    end if
    if aside
        ' a cover on a wide card: whole, at the right, with the title and progress beside it on the plate
        m.art.width = h - 24 * s
        m.art.height = h - 24 * s
        m.art.translation = [w - h + 12 * s, 12 * s]
    end if
    m.shade.visible = (item <> invalid and item.overlay = true and not aside)
    if m.shade.visible
        m.shade.width = w
        m.shade.height = h * 0.62
        m.shade.translation = [0, h - h * 0.62]
    end if
end sub

' Steps a generated cover's title down using a non-layout character-width heuristic instead of
' synchronous per-word boundingRect() queries on the Render Thread.
sub fitMadeTitle(text as string)
    c = colours()
    maxW = m.w * 0.80
    longest = 0
    for each word in text.split(" ")
        if len(word) > longest then longest = len(word)
    end for
    roles = ["coverTitle", "cardTitle", "badge"]
    for i = 0 to roles.count() - 1
        setType(m.madeTitle, roles[i], c.text)
        sz = 26
        if m.madeTitle.font <> invalid and m.madeTitle.font.size <> invalid then sz = m.madeTitle.font.size
        if i = roles.count() - 1 or maxW <= 0 or int(longest * sz * 0.62) <= maxW
            exit for
        end if
    end for
    m.madeTitle.text = text
    m.madeTitle.width = maxW
    m.madeTitle.wrap = true
    m.madeTitle.maxLines = 5
end sub

' Scoped Back-navigation mask refresh: only nudge visible masked cards in the active focused list/grid
' instead of mutating masks across every mounted card simultaneously.
sub onShownAgain()
    item = m.top.itemContent
    if m.w = 0 or m.h = 0 or item = invalid or item.skeleton = true or item.kind = "person" then return
    if not m.clip.visible then return
    if not (m.top.rowListHasFocus or m.top.gridHasFocus or m.top.itemHasFocus or m.top.focusPercent > 0) then return
    if m.redraw = 0.01 then m.redraw = 0 else m.redraw = 0.01
    w = m.w
    h = m.h
    if m.lastMaskW <> invalid and m.lastMaskW > 0 then w = m.lastMaskW
    if m.lastMaskH <> invalid and m.lastMaskH > 0 then h = m.lastMaskH
    m.clip.maskSize = [w, h + m.redraw]
end sub
