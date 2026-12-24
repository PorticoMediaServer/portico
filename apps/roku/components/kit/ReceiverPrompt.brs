sub init()
    c = colours()
    f = frames().receiverPrompt
    m.panel = m.top.findNode("panel")
    m.panel.blendColor = c.overlay
    m.panel.width = f.width
    m.title = m.top.findNode("title")
    m.body = m.top.findNode("body")
    m.title.width = f.width - f.pad * 2
    m.body.width = f.width - f.pad * 2
    setType(m.title, "heading", c.text)
    setType(m.body, "body", c.textSecondary)
    m.buttons = m.top.findNode("buttons")
    m.buttons.observeField("pressed", "onPressed")
    m.top.observeField("visible", "onVisible")
    m.requestId = ""
end sub

sub onVisible()
    if not m.top.visible and m.buttons <> invalid then m.buttons.active = false
end sub

sub onRequest()
    req = m.top.request
    if req = invalid or type(req) <> "roAssociativeArray" or receiverText(req.id) = ""
        m.requestId = ""
        if m.buttons <> invalid then m.buttons.active = false
        m.top.visible = false
        return
    end if
    m.requestId = req.id
    copy = receiverPromptCopy(req)
    f = frames().receiverPrompt
    m.title.text = copy.title
    m.body.text = copy.body
    titleH = m.title.boundingRect().height
    bodyH = m.body.boundingRect().height
    h = f.pad + titleH + 10 + bodyH + 28 + 72 + f.pad
    x = f.right - f.width
    y = f.bottom - h
    m.panel.translation = [x, y]
    m.panel.height = h
    m.title.translation = [x + f.pad, y + f.pad]
    m.body.translation = [x + f.pad, y + f.pad + titleH + 10]
    m.buttons.buttons = []
    m.buttons.buttons = [
        {id: "allow", text: "Allow", icon: ""},
        {id: "always", text: "Always allow", icon: ""},
        {id: "decline", text: "Decline", icon: ""}
    ]
    m.buttons.translation = [x + f.pad, y + h - f.pad - 72]
    m.top.visible = true
    m.buttons.active = true
end sub

sub onPressed()
    reqId = m.requestId
    decision = m.buttons.pressed
    m.requestId = ""
    m.buttons.active = false
    m.top.visible = false
    if reqId <> "" then m.top.chosen = {requestId: reqId, decision: decision}
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not m.top.visible then return false
    if press and key = "back"
        reqId = m.requestId
        m.requestId = ""
        m.buttons.active = false
        m.top.visible = false
        if reqId <> "" then m.top.chosen = {requestId: reqId, decision: "decline"}
    end if
    return true
end function
