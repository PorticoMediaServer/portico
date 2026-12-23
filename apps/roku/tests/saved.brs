' SavedScreen's own code (components/screens/SavedScreen.brs) with stand-ins: Back always has somewhere
' to go, coming back lands on the same title, and an answer takes focus only on a page that has it.

sub main()
    m.failed = 0
    m.passed = 0

    ' Back on a first tab with no titles to go to the top of
    fresh()
    check("Back while the first tab is still on its way goes Home", backToTop() = true and m.top.goHome = true)
    fresh()
    answerAll({ok: false, status: 503, error: {code: "busy", message: "Busy."}})
    check("a tab that failed says so", m.gridState.visible = true and m.gridState.action = "Try again")
    sent = m.sent.count()
    check("Back there goes Home rather than reading it again", backToTop() = true and m.top.goHome = true and m.sent.count() = sent)
    fresh()
    answerAll(titles([]))
    check("Back on an empty first tab goes Home", m.page.visible = true and backToTop() = true and m.top.goHome = true)
    fresh()
    m.filter = "watched"
    m.sent = []
    load()
    answerAll(titles([]))
    m.sent = []
    backToTop()
    check("Back where a filter leaves nothing switches the filter off first", m.top.goHome = false and m.filter = "" and m.sent.count() = 2 and instr(1, m.sent[0].path, "watched=") = 0)
    answerAll(titles([]))
    backToTop()
    check("and then goes Home", m.top.goHome = true)

    ' Back from titles: to the top, then Home
    fresh()
    answerAll(titles(["a", "b", "c"]))
    m.sources[0].grid.itemFocused = 2
    backToTop()
    check("Back from further down goes to the top", m.top.goHome = false)
    answerAll(titles(["a", "b", "c"]))
    backToTop()
    check("Back from the first title goes Home", m.top.goHome = true)

    ' Back from History's rows, which are not a grid
    fresh()
    m.tab = m.TABS.count() - 1
    load()
    answerAll(plays(["a", "b", "c"]))
    check("History shows its rows", m.shown = true and m.sources[0].grid = invalid and m.rows.count() > 0)
    m.region = "content"
    backToTop()
    check("Back from a History row goes to the first tab, not Home", m.tab = 0 and m.top.goHome = false)

    ' An answer while the rail or a sheet has the keys
    fresh()
    m.top.focused = false
    m.focusTaken = 0
    answerAll(titles(["a", "b"]))
    check("titles arriving take no focus from the rail or a sheet", m.focusTaken = 0 and m.shown = true and m.region = "content")
    m.top.focused = true
    m.top.active = true
    m.top.covered = false
    onActive()
    check("the page takes it when it is come back to", m.focusTaken = 1)

    ' Back from a title opened here: the tab is read again and focus is on the same title
    fresh()
    m.top.active = true
    answerAll(titles(["a", "b", "c", "d"]))
    m.sources[0].grid.itemFocused = 2
    m.top.covered = true
    m.sent = []
    onActive()
    check("coming back reads the tab again, once", m.sent.count() = 2 and m.top.covered = false)
    answerAll(titles(["new", "a", "b", "c", "d"]))
    check("and lands on the same title though its place moved", m.sources[0].grid.jumpToItem = 3)
    m.sources[0].grid.itemFocused = 3
    m.top.covered = true
    onActive()
    answerAll(titles(["new", "a", "b", "d"]))
    check("or on the one that took its place when it has gone", m.sources[0].grid.jumpToItem = 3)
    m.sent = []
    m.top.covered = false
    onActive()
    check("coming back from a menu reads nothing", m.sent.count() = 0)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub fresh()
    m.sent = []
    m.focusTaken = 0
    m.global = {libraryNames: {}}
    m.nodes = {}
    m.nearRows = invalid
    m.top = {
        goHome: false, open: invalid, menu: invalid, active: false, covered: false, focused: true, nodes: m.nodes, owner: m,
        isInFocusChain: function() as boolean : return m.focused : end function,
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: sub(on as boolean) : end sub,
        findNode: function(id as string) as object
            if m.nodes["n_" + id] = invalid then m.nodes["n_" + id] = mkNode(id, m.owner)
            return m.nodes["n_" + id]
        end function
    }
    init()
end sub

' Every read sent so far and not yet answered gets `result`; the second shape of a tab is empty.
sub answerAll(result as object)
    asked = m.sent
    m.sent = []
    for each req in asked
        if req.callback = "onPage"
            if req.ctx.at = 0 or not result.ok then onPage(ev(result, req.ctx)) else onPage(ev(titles([]), req.ctx))
        end if
    end for
end sub

function titles(ids as object) as object
    items = []
    for each id in ids
        items.push({id: id, kind: "movie", title: id})
    end for
    return {ok: true, status: 200, data: {items: items, total: items.count()}}
end function

function plays(ids as object) as object
    items = []
    for each id in ids
        items.push({id: "p" + id, playedAt: "2026-01-02T03:04:05Z", item: {id: id, kind: "movie", title: id}})
    end for
    return {ok: true, status: 200, data: {items: items, total: items.count()}}
end function

function mkNode(id as string, owner as object) as object
    return {
        id: id, owner: owner, visible: true, active: false, text: "", color: "", translation: [0, 0], width: 0, height: 0, children: [],
        itemFocused: 0, jumpToItem: -1, itemSize: [200, 300], itemSpacing: [0, 0], content: invalid, buttonWidth: 100, rowHeight: 60, on: false,
        observeField: sub(f as string, cb as string) : end sub,
        unobserveField: sub(f as string) : end sub,
        setFocus: function(on as boolean) as boolean
            if m.id = "MarkupGrid" and on then m.owner.focusTaken = m.owner.focusTaken + 1
            return true
        end function,
        boundingRect: function() as object : return {width: 100, height: 40} : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        removeChild: sub(node as object) : end sub,
        removeChildrenIndex: sub(count as integer, at as integer) : m.children = [] : end sub,
        createChild: function(kind as string) as object
            node = mkNode(kind, m.owner)
            m.children.push(node)
            return node
        end function
    }
end function

function cardMenu(item as object, a as object, b as object) as object
    return {}
end function

function cardMenuChosen(which as string) as boolean
    return false
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    return ""
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, key: key, ifMatch: ifMatch})
    return {}
end function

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
