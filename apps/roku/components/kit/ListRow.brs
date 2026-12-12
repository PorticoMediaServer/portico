sub init()
    c = colours()
    setType(m.top.findNode("label"), "listLabel", c.text)
    setType(m.top.findNode("help"), "help", c.textTertiary)
    setType(m.top.findNode("scope"), "help", c.textSecondary)
    setType(m.top.findNode("value"), "listLabel", c.textSecondary)
    ' Roku's own spacing between wrapped lines is loose; these roles have no line height of their own
    m.top.findNode("label").lineSpacing = 0
    m.top.findNode("help").lineSpacing = 3
    m.top.findNode("tile").blendColor = c.raisedBright
    m.top.findNode("line").color = c.separator
    m.top.findNode("plate").blendColor = c.raisedBright
    m.top.findNode("chevron").blendColor = c.textTertiary
    setType(m.top.findNode("initial"), "faceLetter", c.white)
    m.top.findNode("track").color = c.track
    m.top.findNode("bar").color = c.accent
end sub

' Words on the left, the control on the right; the row grows to fit its words, never cuts a line in half.
sub layout()
    c = colours()
    model = m.top.model
    w = m.top.rowWidth
    textX = 24
    tile = m.top.findNode("tile")
    icon = m.top.findNode("icon")
    tile.visible = (model.icon <> "")
    icon.visible = tile.visible
    if tile.visible
        icon.uri = "pkg:/images/i-" + model.icon + "-28.png"
        icon.blendColor = c.textSecondary
        textX = 88
    end if
    face = m.top.findNode("face")
    initial = m.top.findNode("initial")
    face.visible = (model.initial <> invalid and model.initial <> "")
    initial.visible = face.visible
    if face.visible
        face.blendColor = model.face
        initial.text = model.initial
        textX = 24 + 64 + 20
    end if
    art = m.top.findNode("art")
    art.visible = (model.art <> invalid and model.art <> "")
    if art.visible
        if art.uri <> model.art then art.uri = model.art
        textX = 24 + 156 + 24
    else if art.uri <> ""
        art.uri = ""
    end if
    ' the right side first: the words take what is left
    right = w - 24
    chevron = m.top.findNode("chevron")
    switch = m.top.findNode("switch")
    value = m.top.findNode("value")
    control = model.control
    chevron.visible = (control = "choice" or control = "expand" or control = "collapse" or control = "open")
    switch.visible = (control = "switch")
    if control = "choice" then chevron.uri = "pkg:/images/i-chevronUpDown-24.png"
    if control = "expand" then chevron.uri = "pkg:/images/i-chevronDown-24.png"
    if control = "collapse" then chevron.uri = "pkg:/images/i-chevronUp-24.png"
    if control = "open" then chevron.uri = "pkg:/images/i-forward-24.png"      ' "open": a page or a step of its own
    if switch.visible then switch.uri = "pkg:/images/switch-" + onOff(model.switchOn) + ".png"
    valueRight = right
    if chevron.visible then valueRight = right - 24 - 12
    value.text = model.value
    value.color = c.textSecondary
    if model.tone = "good" then value.color = c.healthy
    if model.tone = "wait" then value.color = c.warning
    value.width = 0
    valueWidth = value.boundingRect().width
    if valueWidth > 440 then valueWidth = 440
    value.width = valueWidth
    textRight = valueRight - valueWidth - 32
    if switch.visible then textRight = right - 64 - 32
    label = m.top.findNode("label")
    help = m.top.findNode("help")
    scope = m.top.findNode("scope")
    label.width = textRight - textX
    help.width = label.width
    scope.width = label.width
    label.text = model.label
    if isTrue(model.danger) then label.color = c.danger else label.color = c.text
    help.text = model.help
    scope.text = model.scope
    words = label.boundingRect().height
    if help.text <> "" then words = words + 3 + help.boundingRect().height
    if scope.text <> "" then words = words + 3 + scope.boundingRect().height
    h = words + 36
    if h < frames().settings.row then h = frames().settings.row
    if face.visible and h < 64 + 24 then h = 64 + 24
    if art.visible and h < 88 + 24 then h = 88 + 24
    y = (h - words) / 2
    label.translation = [textX, y]
    y = y + label.boundingRect().height + 3
    help.translation = [textX, y]
    if help.text <> "" then y = y + help.boundingRect().height + 3
    scope.translation = [textX, y]
    tile.translation = [24, (h - 44) / 2]
    icon.translation = [32, (h - 28) / 2]
    face.translation = [22, (h - 64) / 2]
    initial.translation = [22, (h - 64) / 2]
    art.translation = [24, (h - 88) / 2]
    value.translation = [valueRight - valueWidth, 0]
    value.height = h
    value.vertAlign = "center"
    chevron.translation = [right - 24, (h - 24) / 2]
    switch.translation = [right - 64, (h - 36) / 2]
    ' a progress line over the value's start, the value a little under the middle to make room
    track = m.top.findNode("track")
    bar = m.top.findNode("bar")
    progress = -1
    if model.progress <> invalid then progress = model.progress
    track.visible = (progress >= 0)
    bar.visible = track.visible
    if track.visible
        track.width = 280
        track.translation = [valueRight - valueWidth, h / 2 - 22]
        bar.width = 280 * progress
        bar.translation = track.translation
        value.translation = [valueRight - valueWidth, 12]
    end if
    line = m.top.findNode("line")
    line.translation = [textX, 0]
    line.width = w - 24 - textX
    m.top.rowHeight = h
    paint()
end sub

' Whether a flag in a row's model is on. Most rows leave their flags out, and a Roku stops the app on
' an IF over a missing value, so a flag is read only when it is true or false.
function isTrue(value as dynamic) as boolean
    if type(value) = "Boolean" or type(value) = "roBoolean" then return value
    return false
end function

function onOff(on as boolean) as string
    if on then return "on"
    return "off"
end function

' The row in focus: the bright plate, the pale ring with its glow, and a little larger (rule 11).
sub paint()
    w = m.top.rowWidth
    h = m.top.rowHeight
    on = m.top.on
    plate = m.top.findNode("plate")
    plate.width = w
    plate.height = h
    plate.visible = on
    ring = m.top.findNode("ring")
    out = metrics().focusSpread + 6
    ring.translation = [-out, -out]
    ring.width = w + out * 2
    ring.height = h + out * 2
    ring.visible = on
    m.top.findNode("line").visible = (m.top.separator and not on)
    m.top.scaleRotateCenter = [w / 2, h / 2]
    if on then m.top.scale = [1.02, 1.02] else m.top.scale = [1, 1]
end sub
