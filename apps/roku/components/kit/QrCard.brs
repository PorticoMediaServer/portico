sub init()
    c = colours()
    m.top.findNode("fill").blendColor = c.handoffCard
    m.top.findNode("edge").blendColor = c.handoffEdge
    setType(m.top.findNode("address"), "ledeStrong", c.textSecondary)
    setType(m.top.findNode("code"), "code", c.text)
    setType(m.top.findNode("note"), "caption", c.textTertiary)
    spinner = m.top.findNode("spinner")
    if c.accentStrong <> invalid then spinner.blendColor = c.accentStrong else spinner.blendColor = c.accent
    setType(m.top.findNode("loadingTitle"), "ledeStrong", c.text)
    setType(m.top.findNode("loadingNote"), "caption", c.textTertiary)
    setType(m.top.findNode("errorHeading"), "ledeStrong", c.text)
    setType(m.top.findNode("errorDetail"), "body", c.textSecondary)
end sub

sub onCleanup()
    spin = m.top.findNode("spin")
    if spin <> invalid then spin.control = "stop"
end sub

' With a code the card fills its 656 px box; without one (or while loading / unavailable) it is 96
' shorter, centred in the same box, so it sits where the code page's card does.
sub onChange()
    qr = m.top.findNode("qr")
    address = m.top.findNode("address")
    code = m.top.findNode("code")
    note = m.top.findNode("note")
    loadingGroup = m.top.findNode("loadingGroup")
    errorGroup = m.top.findNode("errorGroup")
    spin = m.top.findNode("spin")

    qr.text = m.top.link
    address.text = m.top.address
    code.text = m.top.code
    note.text = m.top.note

    hasCode = (m.top.code <> "")
    hasQr = (m.top.link <> "" or hasCode)
    showError = (not hasQr and m.top.errorTitle <> "")
    showLoading = (not hasQr and not showError and m.top.loading = true)

    down = 48
    height = 560
    if hasCode then down = 0
    if hasCode then height = 656
    for each id in ["fill", "edge"]
        part = m.top.findNode(id)
        part.translation = [0, down]
        part.height = height
    end for

    showReady = (not showError and not showLoading)
    qr.visible = showReady
    address.visible = showReady
    code.visible = showReady
    note.visible = showReady
    loadingGroup.visible = showLoading
    errorGroup.visible = showError

    if showError
        spin.control = "stop"
        m.top.findNode("errorHeading").text = m.top.errorTitle
        m.top.findNode("errorDetail").text = m.top.errorBody
    else if showLoading
        status = m.top.status
        if status = "" then status = "Preparing your code…"
        m.top.findNode("loadingTitle").text = status
        m.top.findNode("loadingNote").text = m.top.note
        spin.control = "start"
    else
        spin.control = "stop"
        qr.translation = [210, 52 + down]
        address.translation = [0, 388 + down]
        code.translation = [0, 421]
        if hasCode then note.translation = [90, 550] else note.translation = [90, 444 + down]
    end if
end sub
