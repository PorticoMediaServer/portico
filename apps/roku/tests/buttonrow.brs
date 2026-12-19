' ButtonRow focus lifecycle & hidden-state guard tests (BUG-064).

sub main()
    m._passed = 0
    m._failed = 0

    focusState = {focused: false}
    children = []
    m.top = {
        _state: focusState,
        _children: children,
        visible: true,
        active: false,
        buttons: [],
        flexible: "",
        pressed: "",
        focusedIndex: 0,
        passRight: false,
        observeField: sub(f as string, cb as string) : end sub,
        hasFocus: function() as boolean : return m._state.focused : end function,
        setFocus: sub(v as boolean) : m._state.focused = v : end sub,
        getChildCount: function() as integer : return m._children.count() : end function,
        removeChildrenIndex: sub(c as integer, idx as integer) : m._children.clear() : end sub,
        createChild: function(kind as string) as object
            b = {
                switchedOn: false, menu: false, progress: -1, detail: "", danger: false,
                icon: "", text: "", minWidth: 0, buttonWidth: 160, translation: [0, 0], on: false
            }
            m._children.push(b)
            return b
        end function
    }

    init()
    m.top.buttons = [{id: "skip", text: "Skip intro", icon: ""}]
    onButtons()

    ' 1. Activating a visible ButtonRow takes focus and lights up its focused button
    m.top.active = true
    onActive()
    check("visible ButtonRow takes focus and paints button focused when active=true", focusState.focused = true and children[0].on = true)

    ' 2. Deactivating ButtonRow (e.g. PlayerScreen.raise() waking HUD) releases focus and turns off its focus ring
    m.top.active = false
    onActive()
    check("deactivating ButtonRow releases focus and paints button unfocused", focusState.focused = false and children[0].on = false)

    ' 3. Hiding a focused ButtonRow (onVisible) releases focus and turns off its focus ring
    m.top.active = true
    onActive()
    check("re-activating visible ButtonRow focuses button again", focusState.focused = true and children[0].on = true)
    m.top.visible = false
    onVisible()
    check("hiding a focused ButtonRow releases focus and paints button unfocused", focusState.focused = false and children[0].on = false)

    ' 4. Setting active=true on a hidden ButtonRow never takes focus or lights up its button
    m.top.active = true
    onActive()
    check("activating a hidden ButtonRow does not take focus or paint focused", focusState.focused = false and children[0].on = false)

    ' 5. Hidden ButtonRow never swallows OK/Right/Left keys
    m.top.pressed = ""
    check("hidden ButtonRow does not consume OK key", onKeyEvent("OK", true) = false and m.top.pressed = "")
    check("hidden ButtonRow does not consume Right key", onKeyEvent("right", true) = false)

    ' 6. Visible focused ButtonRow emits pressed on OK
    m.top.visible = true
    m.top.active = true
    onActive()
    check("visible ButtonRow emits pressed on OK", onKeyEvent("OK", true) = true and m.top.pressed = "skip")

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
