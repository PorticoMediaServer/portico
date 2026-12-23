' The rule for focus when a page's data arrives (components/kit/PageFocus.brs), as RecordingsScreen
' keeps it, and the window of rows a long list is drawn through (components/kit/RowWindow.brs).

sub main()
    m.failed = 0
    m.passed = 0

    ' a hidden button lets go of focus and the page around it takes it, in that order
    m.steps = []
    m.top = panel(false, true)
    handFocusBack({steps: m.steps, setFocus: sub(on as boolean) : m.steps.push("button " + on.toStr()) : end sub})
    check("a hidden state gives focus to its page, once its button has let go", m.steps.join(", ") = "button false, page true")
    m.steps.clear()
    m.top = panel(false, false)
    handFocusBack({steps: m.steps, setFocus: sub(on as boolean) : m.steps.push("button " + on.toStr()) : end sub})
    m.top = panel(true, true)
    handFocusBack({steps: m.steps, setFocus: sub(on as boolean) : m.steps.push("button " + on.toStr()) : end sub})
    check("one that had no focus, or is showing, moves nothing", m.steps.count() = 0)

    ' an answer that arrives while a sheet or the rail has the keys leaves them there
    m.top = panel(true, false)
    m.page = {visible: false, active: false}
    m.list = {getChildCount: function() as integer : return 0 : end function, removeChildrenIndex: sub(count as integer, at as integer) : end sub}
    m.rows = []
    m.failedWith = {ok: false, status: 503, error: {code: "busy", message: "Busy."}}
    failed()
    check("a failed read shows its state without taking the keys", m.page.visible = true and m.page.active = false)
    m.top = panel(true, true)
    failed()
    check("on a page that has focus the state's button takes it", m.page.active = true)

    ' of a thousand rows only those near focus are nodes, and they are used again as focus moves
    m.made = 0
    m.filled = []
    holder = {removed: 0, removeChild: sub(node as object) : m.removed = m.removed + 1 : end sub}
    showRowsNear(holder, 0, 1000)
    check("a long list opens with a screen's worth of rows", m.made = 13 and m.nearRows.count() = 13 and rowNode(12) <> invalid and rowNode(13) = invalid)
    for at = 1 to 400
        showRowsNear(holder, at, 1000)
    end for
    check("moving down it makes no more than the window holds", m.made = 25 and m.nearRows.count() = 25 and rowNode(388).at = 388 and rowNode(412).at = 412 and rowNode(387) = invalid)
    m.filled = []
    showRowsNear(holder, 401, 1000)
    check("one step fills one row", m.filled.count() = 1 and m.filled[0] = 413)
    showRowsNear(holder, 999, 1000)
    check("the end of the list is the end of the rows", rowNode(999).at = 999 and rowNode(1000) = invalid and m.made = 25)
    clearRows(holder)
    check("clearing lets every row go", m.nearRows.count() = 0 and m.spareRows.count() = 0 and holder.removed = 25)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function panel(showing as boolean, focused as boolean) as object
    return {
        visible: showing, focused: focused, steps: m.steps,
        isInFocusChain: function() as boolean : return m.focused : end function,
        getParent: function() as object : return {steps: m.steps, setFocus: sub(on as boolean) : m.steps.push("page " + on.toStr()) : end sub} : end function
    }
end function

function newRow(holder as object) as object
    m.made = m.made + 1
    return {at: -1, visible: false}
end function

sub fillRow(node as object, at as integer)
    node.at = at
    m.filled.push(at)
end sub

function ev(data as dynamic, ctx = invalid as dynamic) as object
    return {
        data: data, node: {ctx: ctx},
        getData: function() as dynamic : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function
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
