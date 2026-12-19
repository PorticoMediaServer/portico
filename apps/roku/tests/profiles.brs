' BUG-074(b): Wrong profile PIN displays a persistent error message below the PIN boxes until
' the viewer starts entering a new PIN (tested across ProfilesScreen + PinPad).

sub main()
    m.passed = 0
    m.failed = 0

    ' 1. ProfilesScreen: wrong PIN sets m.pad.wrong = true AND shows clear danger error text in m.pinNote
    m.global = {origin: "http://home.example"}
    m.nodes = {}
    m.top = {
        serverName: "Home",
        profiles: [{id: "p_owner", name: "Owner", color: "blue", pinRequired: true}],
        last: "",
        remember: true,
        active: false,
        chosen: invalid,
        ready: false,
        nodes: m.nodes,
        findNode: function(id as string) as object
            k = "n_" + id
            if m.nodes[k] = invalid then m.nodes[k] = mkNode(id)
            return m.nodes[k]
        end function,
        observeField: sub(f as string, cb as string) : end sub,
        isInFocusChain: function() as boolean : return true : end function
    }
    init()
    showPin(true)
    check("entering PIN stage clears any prior pinNote", m.pinNote.text = "" and m.stage = "pin")

    m.busy = true
    onSelected(ev({ok: false, status: 403, error: {code: "profile_pin_invalid", message: "Wrong PIN"}}))
    check("wrong PIN marks pad wrong and shows user-facing error text below PIN boxes", m.pad.wrong = true and m.pinNote.text = "That PIN isn't right. Try again." and m.pinNote.color = colours().danger)

    ' Typing a new digit fires onPinTyping and clears the error message
    onPinTyping()
    check("starting to enter a new PIN clears the wrong-PIN error text", m.pinNote.text = "")

    ' Other server errors (e.g. lockout) still surface the server's message
    m.busy = true
    onSelected(ev({ok: false, status: 429, error: {code: "too_many_attempts", message: "Too many attempts. Wait a minute."}}))
    check("non-invalid-PIN error still surfaces server message", m.pinNote.text = "Too many attempts. Wait a minute.")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function mkNode(id as string) as object
    return {
        id: id, visible: true, text: "", width: 0, height: 0, color: "", blendColor: "",
        translation: [0, 0], scale: [1, 1], scaleRotateCenter: [0, 0], uri: "",
        digits: 4, extra: "", wrong: false, active: false, passLeft: false, boxesAt: [0, 0],
        buttons: [], hints: [], link: "", address: "", font: invalid, lineSpacing: 0,
        children: [],
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: sub(v as boolean) : end sub,
        createChild: function(k as string) as object
            c = mkNode(k)
            m.children.push(c)
            return c
        end function,
        removeChildrenIndex: sub(count as integer, start as integer) : m.children = [] : end sub,
        boundingRect: function() as object : return {width: 120, height: 32} : end function
    }
end function

function ev(data as object) as object
    return {data: data, getData: function() as object : return m.data : end function}
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic) as object
    return {}
end function

function addressShown(origin as string) as string
    return origin
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub
