sub init()
    m.nodes = []
    m.off = []           ' which buttons cannot be used now: dimmed, and focus passes them by
    m.focused = 0
    m.places = {}        ' where each button stood the last time the row was drawn
    m.top.observeField("focusedChild", "paint")
    m.top.observeField("visible", "onVisible")
end sub

sub onButtons()
    ' the button in focus keeps it when the row is redrawn (a label that flips must not move focus)
    kept = ""
    if m.ids <> invalid and m.focused < m.ids.count() then kept = m.ids[m.focused]
    m.ids = []
    for each spec in m.top.buttons
        m.ids.push(spec.id)
    end for
    for i = 0 to m.ids.count() - 1
        if m.ids[i] = kept then m.focused = i
    end for
    m.top.removeChildrenIndex(m.top.getChildCount(), 0)
    m.nodes = []
    m.off = []
    for each spec in m.top.buttons
        b = m.top.createChild("Button")
        m.off.push(spec.disabled = true)
        if spec.disabled = true then b.opacity = 0.4
        b.switchedOn = (spec.switchedOn = true)
        b.menu = (spec.menu = true)
        if spec.progress <> invalid then b.progress = spec.progress
        if spec.detail <> invalid then b.detail = spec.detail
        b.danger = (spec.danger = true)
        if spec.switchedOn = true then b.switchedOn = true     ' the chip standing for what shows now (Search's All)
        b.icon = spec.icon
        b.text = spec.text
        m.nodes.push(b)
    end for
    widenFlexible()
    x = 0
    places = {}
    for i = 0 to m.nodes.count() - 1
        m.nodes[i].translation = [x, 0]
        places[m.ids[i]] = x
        x = x + m.nodes[i].buttonWidth + 18
    end for
    m.places = places
    if m.focused >= m.nodes.count() then m.focused = 0
    if m.nodes.count() > 0 and m.off[m.focused]
        ' focus moves off a button that cannot be used, and back once it can while the row is at rest
        m.movedOff = m.ids[m.focused]
        at = nextUsable(1)
        if at < 0 then at = nextUsable(-1)
        if at >= 0 then m.focused = at
    else if m.movedOff <> invalid and not m.top.hasFocus()
        for i = 0 to m.ids.count() - 1
            if m.ids[i] = m.movedOff and not m.off[i]
                m.focused = i
                m.movedOff = invalid
            end if
        end for
    end if
    paint()
end sub

' Rule 12: the flexible button takes up what a neighbour left, so the first button after it that
' was drawn before lands where it stood. A flexible button too wide for that keeps its own width
' (the row then grows: a title read again after playing, never a change made from the row).
sub widenFlexible()
    flex = -1
    for i = 0 to m.ids.count() - 1
        if m.ids[i] = m.top.flexible then flex = i
    end for
    if flex < 0 then return
    x = 0
    for i = 0 to flex - 1
        x = x + m.nodes[i].buttonWidth + 18
    end for
    between = 0
    for i = flex + 1 to m.ids.count() - 1
        if m.places[m.ids[i]] <> invalid
            width = m.places[m.ids[i]] - x - between - 18
            if width > m.nodes[flex].buttonWidth then m.nodes[flex].minWidth = width
            return
        end if
        between = between + m.nodes[i].buttonWidth + 18
    end for
end sub

sub onActive()
    if m.top.active and m.top.visible
        m.top.setFocus(true)
    else if not m.top.active and m.top.hasFocus()
        m.top.setFocus(false)
    end if
    paint()
end sub

sub onVisible()
    if not m.top.visible and m.top.hasFocus() then m.top.setFocus(false)
    paint()
end sub

sub paint()
    has = m.top.hasFocus() and m.top.visible
    m.top.focusedIndex = m.focused
    for i = 0 to m.nodes.count() - 1
        m.nodes[i].on = (has and i = m.focused)
    end for
end sub

' The nearest usable button from the one in focus, to the right (1) or the left (-1); -1 for none.
function nextUsable(stepBy as integer) as integer
    i = m.focused + stepBy
    while i >= 0 and i < m.nodes.count()
        if not m.off[i] then return i
        i = i + stepBy
    end while
    return -1
end function

function onKeyEvent(key as string, press as boolean) as boolean
    if not press or not m.top.visible then return false
    m.movedOff = invalid
    if key = "right"
        at = nextUsable(1)
        if at < 0 and m.top.passRight then return false
        if at >= 0 then m.focused = at
        paint()
        return true   ' the end of the row: nothing moves
    else if key = "left"
        at = nextUsable(-1)
        if at < 0 then return false   ' the page's left edge
        m.focused = at
        paint()
        return true
    else if key = "OK"
        if m.nodes.count() > 0 and not m.off[m.focused] then m.top.pressed = m.top.buttons[m.focused].id
        return true
    end if
    return false
end function
