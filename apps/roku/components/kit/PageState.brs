' Every part sits at a fixed place in the frame, so a longer sentence never moves the buttons.
sub init()
    c = colours()
    f = frames()
    x = f.gutter
    y = f.state.y
    disc = m.top.findNode("disc")
    disc.blendColor = c.raised
    disc.translation = [x, y]
    icon = m.top.findNode("icon")
    icon.blendColor = c.warning
    icon.translation = [x + 28, y + 28]
    discSpinner = m.top.findNode("discSpinner")
    discSpinner.blendColor = c.accent
    discSpinner.translation = [x + 24, y + 24]
    title = m.top.findNode("title")
    setType(title, "display", c.text)
    title.translation = [x - 4, y + 110]
    body = m.top.findNode("body")
    setType(body, "lede", c.textSecondary)
    body.width = f.state.width
    body.translation = [x, y + 268]
    m.top.findNode("row").translation = [x, f.state.buttonsY]
    footnote = m.top.findNode("footnote")
    setType(footnote, "body", c.textTertiary)
    footnote.width = f.state.width
    footnote.translation = [x, f.state.buttonsY + 110]
    m.top.findNode("statusLine").translation = [x, f.state.statusY]
    m.top.findNode("spinner").blendColor = c.accent
    setType(m.top.findNode("status"), "metaStrong", c.text)
    setType(m.top.findNode("statusMore"), "meta", c.textSecondary)
    m.top.observeField("visible", "onShown")
end sub

sub onShown()
    handFocusBack(m.top.findNode("row"))
end sub

sub onStatus()
    line = m.top.findNode("statusLine")
    line.visible = (m.top.status <> "")
    if line.visible then m.top.findNode("turn").control = "start" else m.top.findNode("turn").control = "stop"
    status = m.top.findNode("status")
    status.text = m.top.status
    status.translation = [50, 0]
    status.height = 32
    status.vertAlign = "center"
    more = m.top.findNode("statusMore")
    more.text = m.top.statusMore
    more.height = 32
    more.vertAlign = "center"
    more.translation = [50 + status.boundingRect().width + 48, 0]
end sub

sub onChange()
    m.top.findNode("title").text = m.top.title
    m.top.findNode("body").text = m.top.body
    m.top.findNode("footnote").text = m.top.footnote
    icon = m.top.findNode("icon")
    discSpinner = m.top.findNode("discSpinner")
    discTurn = m.top.findNode("discTurn")
    isSpin = (m.top.icon = "spinner")
    icon.visible = (m.top.icon <> "" and not isSpin)
    discSpinner.visible = isSpin
    m.top.findNode("disc").visible = (m.top.icon <> "")
    if isSpin
        discTurn.control = "start"
    else
        discTurn.control = "stop"
        if m.top.icon <> "" then icon.uri = "pkg:/images/i-" + m.top.icon + "-32.png"
    end if
    fitTitle()
end sub

' Bottom-aligned on its line when `small` is true, so a second line goes up clear of the icon;
' on a default state, a title that would truncate at 96 px steps down and wraps cleanly onto two
' lines (or 64 px if very long) so no heading ever ends in an ellipsis.
sub onSmall()
    fitTitle()
end sub

sub fitTitle()
    c = colours()
    f = frames()
    x = f.gutter
    y = f.state.y
    maxW = 1500
    title = m.top.findNode("title")
    body = m.top.findNode("body")
    if m.top.small
        title.wrap = false
        title.width = 0
        title.height = 0
        setType(title, "authTitle", c.text)
        w72 = title.boundingRect().width
        if w72 > maxW * 1.85
            setType(title, "pageTitle", c.text)
            title.lineSpacing = -14
        else
            title.lineSpacing = -20     ' Roku's own gap between 72 px lines is loose
        end if
        title.width = maxW
        title.wrap = true
        title.maxLines = 2
        title.height = 240
        title.vertAlign = "bottom"
        title.translation = [x - 4, y + 290 - 240]
        body.translation = [x, y + 300]
        return
    end if
    title.wrap = false
    title.width = 0
    title.height = 0
    title.vertAlign = "top"
    title.lineSpacing = 0
    setType(title, "display", c.text)
    if title.boundingRect().width <= maxW
        title.width = maxW
        title.maxLines = 1
        title.translation = [x - 4, y + 110]
        body.translation = [x, y + 268]
        return
    end if
    setType(title, "authTitle", c.text)
    w72 = title.boundingRect().width
    if w72 > maxW * 1.85
        setType(title, "pageTitle", c.text)
        title.lineSpacing = -14
    else
        title.lineSpacing = -18
    end if
    title.width = maxW
    title.wrap = true
    title.maxLines = 2
    title.translation = [x - 4, y + 110]
    bodyY = y + 268
    afterTitle = y + 110 + title.boundingRect().height + 24
    if afterTitle > bodyY then bodyY = afterTitle
    body.translation = [x, bodyY]
end sub
