' MiniGuide focus, dismissal, and hidden-state key-interception regression tests (BUG-033).

sub main()
    m._passed = 0
    m._failed = 0

    m._focused = false
    m._chosenCount = 0
    m._dismissCount = 0

    rowsNode = {
        children: [],
        getChildCount: function() as integer : return m.children.count() : end function,
        removeChildrenIndex: sub(c as integer, idx as integer)
            m.children = []
        end sub,
        createChild: function(kind as string) as object
            node = {
                kind: kind, uri: "", blendColor: "", translation: [0, 0], width: 0, height: 0,
                size: 0, channel: invalid, text: "", horizAlign: "", color: "", font: invalid, lineSpacing: 0,
                boundingRect: function() as object : return {width: 180, height: 28} : end function
            }
            m.children.push(node)
            return node
        end function
    }
    ringNode = {translation: [0, 0], width: 0, height: 0}
    panelNode = {blendColor: "", translation: [0, 0], width: 0, height: 0}
    labelStub = {translation: [0, 0], width: 0, color: "", font: invalid, lineSpacing: 0}

    m.top = {
        _self: m,
        visible: false,
        active: false,
        current: "",
        chosen: "",
        dismissed: false,
        lineup: [
            {channel: {id: "ch101", name: "Channel 101", number: "101"}, programmes: []},
            {channel: {id: "ch102", name: "Channel 102", number: "102"}, programmes: []},
            {channel: {id: "ch201", name: "Channel 201", number: "201"}, programmes: []},
            {channel: {id: "ch301", name: "Channel 301", number: "301"}, programmes: []}
        ],
        rowsNode: rowsNode, ringNode: ringNode, panelNode: panelNode, labelStub: labelStub,
        findNode: function(id as string) as object
            if id = "rows" then return m.rowsNode
            if id = "ring" then return m.ringNode
            if id = "panel" then return m.panelNode
            return m.labelStub
        end function,
        hasFocus: function() as boolean : return m._self._focused : end function,
        isInFocusChain: function() as boolean : return m._self._focused : end function,
        setFocus: sub(v as boolean)
            m._self._focused = v
        end sub
    }

    init()

    ' 1. Opening MiniGuide on ch102 focuses index 1 and acquires focus
    m.top.current = "ch102"
    onOpen()
    m.top.visible = true
    m.top.active = true
    onActive()
    check("open MiniGuide focuses current channel and acquires focus", m.focus = 1 and m._focused = true)

    ' 2. Down + OK selects ch201, hides/deactivates MiniGuide, and releases focus
    check("Down moves focus to ch201", onKeyEvent("down", true) = true and m.focus = 2)
    check("OK selects ch201 and clears visible/active/focus", onKeyEvent("OK", true) = true and m.top.chosen = "ch201" and m.top.visible = false and m.top.active = false)
    onActive()
    check("onActive(false) releases focus from MiniGuide", m._focused = false)

    ' 3. Once hidden, Back / Down / OK must NOT be intercepted or emit chosen/dismissed
    m.top.chosen = ""
    m.top.dismissed = false
    prevFocus = m.focus
    check("hidden MiniGuide ignores Back (returns false, no dismissed)", onKeyEvent("back", true) = false and m.top.dismissed = false)
    check("hidden MiniGuide ignores Down (returns false, focus unchanged)", onKeyEvent("down", true) = false and m.focus = prevFocus)
    check("hidden MiniGuide ignores OK (returns false, no chosen)", onKeyEvent("OK", true) = false and m.top.chosen = "")

    ' 4. Re-open on ch201 and dismiss via Back
    m.top.current = "ch201"
    onOpen()
    m.top.visible = true
    m.top.active = true
    onActive()
    check("re-opened MiniGuide focuses ch201", m.focus = 2 and m._focused = true)
    check("Back dismisses MiniGuide and clears visible/active", onKeyEvent("back", true) = true and m.top.dismissed = true and m.top.visible = false and m.top.active = false)
    onActive()
    m.top.dismissed = false
    check("second Back after dismiss is not intercepted by hidden MiniGuide", onKeyEvent("back", true) = false and m.top.dismissed = false and m._focused = false)

    ' 5. Selecting "Open the full guide" emits chosen="guide" and clears visible/active
    m.top.current = "ch301"
    onOpen()
    m.top.visible = true
    m.top.active = true
    onActive()
    onKeyEvent("down", true)
    check("Down from last channel reaches Open the full guide row", m.focus = 4)
    check("OK on Open the full guide emits guide and closes MiniGuide", onKeyEvent("OK", true) = true and m.top.chosen = "guide" and m.top.visible = false and m.top.active = false)

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub
