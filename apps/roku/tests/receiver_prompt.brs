' Unit tests for ReceiverPrompt (components/kit/ReceiverPrompt.brs):
'   - Play and control prompt wording
'   - Allow, Always allow, Decline button choices
'   - Back key dismisses as Decline and holds focus while open

sub main()
    m._passed = 0
    m._failed = 0
    m.nodes = {}
    m.top = {
        visible: false, request: invalid, chosen: invalid,
        nodes: m.nodes,
        findNode: function(id as string) as object
            k = "n_" + id
            if m.nodes[k] = invalid then m.nodes[k] = mkNode(id)
            return m.nodes[k]
        end function,
        observeField: sub(f as string, cb as string) : end sub
    }
    init()

    ' 1. Opening a play request renders title, 3 buttons (Allow / Always allow / Decline), and focuses buttons
    m.top.request = {id: "rcq_1", kind: "play", from: {deviceName: "Living Room iPad"}}
    onRequest()
    check("play prompt becomes visible with device title and 3 buttons", m.top.visible = true and m.title.text = "Allow Living Room iPad to play on this TV?" and m.buttons.buttons.count() = 3 and m.buttons.buttons[0].id = "allow" and m.buttons.buttons[1].id = "always" and m.buttons.buttons[2].id = "decline" and m.buttons.active = true)

    ' 2. Choosing Always allow hides prompt and emits decision=always
    m.buttons.pressed = "always"
    onPressed()
    check("pressing Always allow emits {requestId, decision: always} and hides prompt", m.top.visible = false and m.buttons.active = false and m.top.chosen <> invalid and m.top.chosen.requestId = "rcq_1" and m.top.chosen.decision = "always")

    ' 3. Control request wording and Back key declining
    m.top.chosen = invalid
    m.top.request = {id: "rcq_2", kind: "control", from: {deviceName: "Pixel"}}
    onRequest()
    check("control prompt displays control wording", m.top.visible = true and m.title.text = "Allow Pixel to control this TV?")
    handled = onKeyEvent("back", true)
    check("Back key dismisses prompt as decline", handled = true and m.top.visible = false and m.top.chosen <> invalid and m.top.chosen.requestId = "rcq_2" and m.top.chosen.decision = "decline")

    ' 4. Empty request dismisses open prompt without emitting chosen
    m.top.chosen = invalid
    m.top.request = {id: "rcq_3", kind: "play", from: {deviceName: "Laptop"}}
    onRequest()
    m.top.request = {}
    onRequest()
    check("clearing request dismisses prompt silently", m.top.visible = false and m.buttons.active = false and m.top.chosen = invalid)

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

function mkNode(id as string) as object
    return {
        id: id, visible: false, text: "", width: 0, height: 0, color: "", blendColor: "",
        translation: [0, 0], uri: "", font: invalid, buttons: [], active: false, pressed: "",
        observeField: sub(f as string, cb as string) : end sub,
        boundingRect: function() as object : return {width: 400, height: 40} : end function
    }
end function

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub
