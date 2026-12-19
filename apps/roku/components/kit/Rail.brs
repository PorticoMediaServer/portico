' Left Rail (UX-4): one unified single-scroll list.
' Order: Search -> Home -> Saved, then [Libraries + Live TV] as peer libraries, then Settings -> Profile.
sub init()
    c = colours()
    m.dim = m.top.findNode("dim")
    m.dim.color = c.ink
    m.panel = m.top.findNode("panel")
    m.panel.color = c.railPanel
    m.mark = m.top.findNode("mark")
    m.wordmark = m.top.findNode("wordmark")
    m.plate = m.top.findNode("plate")
    m.plate.blendColor = c.raisedHigh
    m.ring = m.top.findNode("ring")
    m.window = m.top.findNode("window")
    m.list = m.top.findNode("list")
    m.fadeBottom = m.top.findNode("fadeBottom")
    m.fadeBottom.blendColor = c.railPanel      ' it lies on the open rail's panel, the only place it shows
    m.moreAbove = m.top.findNode("moreAbove")
    m.moreBelow = m.top.findNode("moreBelow")
    setType(m.moreAbove, "micro", c.textTertiary)
    setType(m.moreBelow, "micro", c.textTertiary)
    m.panelSlide = m.top.findNode("panelSlide")
    m.panelSlideTo = m.top.findNode("panelSlideTo")
    m.dimFadeTo = m.top.findNode("dimFadeTo")
    m.rows = []       ' every focus stop in order: Search, Home, Saved, libraries, Live TV, Settings, Profile
    m.dividers = []   ' subtle horizontal rules separating top, libraries, and bottom sections
    m.listTop = 148
    m.viewportH = 888 ' 148..1036 leaves safe margin at top and bottom
    m.totalH = 0
    m.lift = 0
    m.scrollY = 0
    m.focus = 0
    m.open = false
    m.profileRow = invalid
    m.profileUnder = invalid
    m.top.observeField("visible", "onVisible")
    onEntries()
end sub

sub onVisible()
    if m.top.visible = false and m.open = true then close()
end sub

function makeRow(parent as object, y as integer, entry as object) as object
    row = parent.createChild("Group")
    row.translation = [0, y]
    bar = row.createChild("Rectangle")
    bar.width = 3
    bar.height = 28
    bar.translation = [56, 22]
    bar.color = colours().accent
    face = invalid
    initial = invalid
    fallback = invalid
    if entry.icon = "profile"
        face = row.createChild("Poster")
        face.uri = "pkg:/images/round-20.9.png"
        face.width = 40
        face.height = 40
        face.translation = [84, 16]
        initial = row.createChild("Label")
        initial.width = 40
        initial.height = 40
        initial.translation = [84, 16]
        initial.horizAlign = "center"
        initial.vertAlign = "center"
        setType(initial, "tag", colours().text)
        fallback = row.createChild("Poster")
        fallback.uri = "pkg:/images/i-profile-28.png"
        fallback.width = 28
        fallback.height = 28
        fallback.translation = [90, 22]
        fallback.visible = false
    else
        icon = row.createChild("Poster")
        icon.uri = "pkg:/images/i-" + entry.icon + "-32.png"
        icon.width = 32
        icon.height = 32
        icon.translation = [88, 20]
    end if
    label = row.createChild("Label")
    label.translation = [141, 0]
    label.height = 72
    label.width = 250
    label.vertAlign = "center"
    label.text = entry.label
    setType(label, "nav")
    return {id: entry.id, node: row, bar: bar, icon: row.getChild(1), face: face, initial: initial, fallback: fallback, label: label, y: y, h: 72}
end function

' Canonical UX-4 grouping: Search -> Home -> Saved at top, [Libraries + Live TV] as peers in the middle.
function orderRailEntries(entries as dynamic) as object
    if entries = invalid then entries = []
    byTop = {}
    libraries = []
    liveEntry = invalid
    for each entry in entries
        if entry.id = "search" or entry.id = "home" or entry.id = "saved"
            byTop[entry.id] = entry
        else if entry.id = "live"
            liveEntry = entry
        else if entry.id <> "settings" and entry.id <> "profile"
            libraries.push(entry)
        end if
    end for
    tops = []
    for each id in ["search", "home", "saved"]
        if byTop[id] <> invalid then tops.push(byTop[id])
    end for
    middle = []
    middle.append(libraries)
    if liveEntry <> invalid then middle.push(liveEntry)
    return {tops: tops, middle: middle}
end function

sub addDivider(y as integer)
    line = m.list.createChild("Rectangle")
    line.color = colours().separator
    line.height = 1
    line.width = 32
    line.translation = [88, y]
    m.dividers.push(line)
end sub

sub onEntries()
    focusedId = ""
    if m.open and m.focus >= 0 and m.focus < m.rows.count() then focusedId = m.rows[m.focus].id
    m.list.removeChildrenIndex(m.list.getChildCount(), 0)
    m.rows = []
    m.dividers = []
    groups = orderRailEntries(m.top.entries)
    y = 0
    for each entry in groups.tops
        m.rows.push(makeRow(m.list, y, entry))
        y = y + 72
    end for
    if groups.middle.count() > 0
        if y > 0
            addDivider(y + 8)
            y = y + 17
        end if
        for each entry in groups.middle
            m.rows.push(makeRow(m.list, y, entry))
            y = y + 72
        end for
    end if
    if y > 0
        addDivider(y + 8)
        y = y + 17
    end if
    m.rows.push(makeRow(m.list, y, {id: "settings", icon: "settings", label: "Settings"}))
    y = y + 72
    profileRow = makeRow(m.list, y, {id: "profile", icon: "profile", label: ""})
    profileRow.label.height = 46
    profileRow.label.translation = [141, 4]
    under = profileRow.node.createChild("Label")
    under.text = "Profile and server"
    under.translation = [141, 44]
    setType(under, "micro", colours().textTertiary)
    m.profileRow = profileRow
    m.profileUnder = under
    m.rows.push(profileRow)
    y = y + 72
    m.totalH = y
    m.window.translation = [0, m.listTop]
    onProfile()
    if m.open and focusedId <> ""
        for i = 0 to m.rows.count() - 1
            if m.rows[i].id = focusedId then m.focus = i
        end for
        if m.focus >= m.rows.count() then m.focus = m.rows.count() - 1
        paint()
    else
        onCurrent()
    end if
end sub

sub onProfile()
    if m.profileRow = invalid then return
    row = m.profileRow
    name = ""
    if m.top.profileName <> invalid then name = m.top.profileName.trim()
    hasName = (name <> "")
    if hasName then row.label.text = name else row.label.text = "Profile"
    if row.face <> invalid
        row.face.visible = hasName
        if hasName and m.top.profileColour <> "" then row.face.blendColor = m.top.profileColour
    end if
    if row.initial <> invalid
        row.initial.visible = hasName
        if hasName then row.initial.text = ucase(left(name, 1)) else row.initial.text = ""
    end if
    if row.fallback <> invalid then row.fallback.visible = not hasName
end sub

sub onCurrent()
    for i = 0 to m.rows.count() - 1
        if m.rows[i].id = m.top.current then m.focus = i
    end for
    if m.focus >= m.rows.count() then m.focus = m.rows.count() - 1
    if m.focus < 0 then m.focus = 0
    paint()
end sub

sub onActive()
    if not m.top.active then return
    wasOpen = m.open
    m.open = true
    onCurrent()
    if m.top.enterOn <> ""
        for i = 0 to m.rows.count() - 1
            if m.rows[i].id = m.top.enterOn then m.focus = i
        end for
        m.top.enterOn = ""
    end if
    m.top.setFocus(true)
    if not wasOpen then animateOpen()
    paint()
end sub

sub animateOpen()
    if m.panelSlide = invalid then return
    m.panelSlide.control = "stop"
    reduceMotion = (m.global <> invalid and m.global.looks <> invalid and m.global.looks.reduceMotion = true)
    if reduceMotion
        m.panel.translation = [0, 0]
        m.dim.opacity = 0.5
        return
    end if
    m.panelSlideTo.keyValue = [[-290, 0], [0, 0]]
    m.dimFadeTo.keyValue = [0.0, 0.5]
    m.panelSlide.control = "start"
end sub

sub close()
    if m.panelSlide <> invalid then m.panelSlide.control = "stop"
    m.open = false
    m.scrollY = 0
    onCurrent()
end sub

sub paint()
    c = colours()
    if m.top.isOpen <> m.open then m.top.isOpen = m.open
    m.dim.visible = m.open
    m.panel.visible = m.open
    m.wordmark.visible = m.open
    m.mark.visible = not m.open
    if m.rows.count() = 0
        m.plate.visible = false
        m.ring.visible = false
        m.moreAbove.visible = false
        m.moreBelow.visible = false
        m.fadeBottom.visible = false
        return
    end if
    if m.focus < 0 then m.focus = 0
    if m.focus >= m.rows.count() then m.focus = m.rows.count() - 1

    ' Unified single-scroll viewport math: keep the focused row (or current row when closed) visible.
    activeIdx = m.focus
    if not m.open
        m.scrollY = 0
        for i = 0 to m.rows.count() - 1
            if m.rows[i].id = m.top.current then activeIdx = i
        end for
    end if
    overflow = (m.totalH > m.viewportH)
    if not overflow
        m.scrollY = 0
        m.lift = 0
        visibleH = m.viewportH
        aboveCount = 0
        belowCount = 0
    else
        ' Reserve room for top/bottom overflow cues and peek when open so nothing leaves the safe zone.
        cue = 0
        if m.open then cue = 28
        reserveBottom = cue
        if m.open then reserveBottom = cue + 36
        visibleH = m.viewportH - cue - reserveBottom
        row = m.rows[activeIdx]
        if row.y < m.scrollY then m.scrollY = row.y
        if row.y + row.h > m.scrollY + visibleH then m.scrollY = row.y + row.h - visibleH
        maxScroll = m.totalH - visibleH
        if maxScroll < 0 then maxScroll = 0
        if m.scrollY > maxScroll then m.scrollY = maxScroll
        if m.scrollY < 0 then m.scrollY = 0
        aboveCount = 0
        belowCount = 0
        for each r in m.rows
            if r.y + r.h <= m.scrollY then aboveCount = aboveCount + 1
            if r.y >= m.scrollY + visibleH then belowCount = belowCount + 1
        end for
        m.lift = 0
        if m.open and aboveCount > 0 then m.lift = cue
    end if

    peek = 0
    if m.open and belowCount > 0 then peek = 36
    m.list.translation = [0, m.lift - m.scrollY]
    m.window.clippingRect = [0, m.lift, 440, visibleH + peek]
    m.fadeBottom.visible = (peek > 0)
    m.fadeBottom.translation = [0, m.listTop + m.lift + visibleH]
    m.moreAbove.visible = (m.open and aboveCount > 0)
    m.moreAbove.text = aboveCount.toStr() + " more above"
    m.moreAbove.translation = [141, m.listTop]
    m.moreBelow.visible = (m.open and belowCount > 0)
    m.moreBelow.text = belowCount.toStr() + " more below"
    m.moreBelow.translation = [141, m.listTop + m.lift + visibleH + peek]

    for each line in m.dividers
        if m.open then line.width = 280 else line.width = 32
    end for
    for i = 0 to m.rows.count() - 1
        row = m.rows[i]
        isCurrent = (row.id = m.top.current)
        hasFocus = (m.open and i = m.focus)
        row.bar.visible = isCurrent and not hasFocus
        row.label.visible = m.open
        if row.id = "profile" and m.profileUnder <> invalid then m.profileUnder.visible = m.open
        tint = c.textTertiary
        if isCurrent or hasFocus then tint = c.text
        row.label.color = tint
        if row.id <> "profile"
            row.icon.blendColor = tint
        else if row.fallback <> invalid
            row.fallback.blendColor = tint
        end if
    end for
    m.plate.visible = m.open
    m.ring.visible = m.open
    if m.open
        y = m.listTop + m.lift + m.rows[m.focus].y - m.scrollY
        m.plate.translation = [60, y]
        m.ring.translation = [24, y - 36]
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not m.open then return false
    holdKey(key, press and (key = "up" or key = "down"))
    if not press then return true
    pressKey(key)
    return true   ' the rail holds focus until it is left
end function

function pressKey(key as string) as boolean
    if key = "up" and m.focus > 0
        m.focus = m.focus - 1
        paint()
    else if key = "down" and m.focus < m.rows.count() - 1
        m.focus = m.focus + 1
        paint()
    else if key = "OK"
        id = m.rows[m.focus].id
        close()
        m.top.chosen = id
    else if key = "right" or key = "back"
        close()
        m.top.left = true
    else
        return false
    end if
    return true
end function
