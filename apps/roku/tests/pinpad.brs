' BUG-074(b): PinPad emits typing=true only when the viewer enters a new digit (never during onWrong/onClear).

sub main()
    m.passed = 0
    m.failed = 0
    m.nodes = {}
    m.top = {
        digits: 4, extra: "Forgot PIN?", passLeft: false, active: true,
        entered: "", typing: false, extraPressed: false, wrong: false, boxesAt: [-850, 462],
        nodes: m.nodes,
        findNode: function(id as string) as object
            k = "n_" + id
            if m.nodes[k] = invalid then m.nodes[k] = mkNode(id)
            return m.nodes[k]
        end function,
        observeField: sub(f as string, cb as string) : end sub,
        hasFocus: function() as boolean : return true : end function,
        setFocus: sub(v as boolean) : end sub
    }
    init()

    ' Wrong PIN flashes red and clears after 400ms without firing typing
    m.top.wrong = true
    m.top.typing = false
    onWrong()
    check("onWrong sets m.bad=true, starts clear timer, and does not emit typing", m.bad = true and m.clear.control = "start" and m.top.typing = false)
    onClear()
    check("onClear resets m.bad and value without emitting typing", m.bad = false and m.value = "" and m.top.typing = false)

    ' Entering the first digit of a new PIN emits typing=true
    onKeyEvent("OK", true)
    check("pressing OK on digit 1 appends digit and emits typing=true", m.value = "1" and m.top.typing = true)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function mkNode(id as string) as object
    return {
        id: id, visible: true, color: "", blendColor: "", width: 0, height: 0,
        translation: [0, 0], uri: "", text: "", glyph: "", role: "", glass: false,
        on: false, control: "stop", children: [],
        observeField: sub(f as string, cb as string) : end sub,
        createChild: function(k as string) as object
            c = mkNode(k)
            m.children.push(c)
            return c
        end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        removeChildrenIndex: sub(count as integer, start as integer) : m.children = [] : end sub
    }
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub
