' ListScreen's own code (components/screens/ListScreen.brs) with stand-ins: a long list is read a page
' at a time, its count is the server's, and a change the server refuses is said and read again.

sub main()
    m.failed = 0
    m.passed = 0

    ' a list of 450 titles: the first page, the server's count, then more as focus comes near the end
    openList(450)
    check("the page opens on the first 200 titles with the server's count", m.items.count() = 200 and m.strong.text = "450 items" and m.nearRows.count() <= 25)
    check("how long it runs is left out until every title is here", instr(1, m.facts.text, "min") = 0 and instr(1, m.facts.text, " h") = 0)
    m.sent = []
    m.focus = 100
    pressKey("down")
    check("in the middle nothing more is asked for", m.sent.count() = 0)
    m.focus = 185
    pressKey("down")
    pressKey("down")
    check("near the end the next page is asked for, once", m.sent.count() = 1 and instr(1, m.sent[0].path, "cursor=c200") > 0)
    onMoreItems(ev(pageOf(200, 200, 450), m.sent[0].ctx))
    check("and joins the rows", m.items.count() = 400 and m.items[399].entryId = "e399" and m.focus = 187)
    stale = {seq: m.seq - 1}
    onMoreItems(ev(pageOf(400, 50, 450), stale))
    check("an answer to an earlier reading is dropped", m.items.count() = 400)

    ' * on a row names the list
    m.top.menu = invalid
    rowMenu(5)
    check("a row's menu opens under the list's name", m.top.menu <> invalid and m.top.menu.eyebrow = "Road trip" and m.top.menu.title = "Title 5")

    ' the list was changed somewhere else: it is said, and the list and titles are read again
    m.top.menuChosen = "row:down"
    m.sent = []
    onMenuChosen()
    check("a move names the revision it was made against", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].ifMatch = "7")
    m.focus = 5
    m.sent = []
    onChanged(ev({ok: false, status: 412, error: {code: "changed", message: "Precondition failed."}}, {at: 6, reopen: true}))
    check("a refused change says so", m.undo.show = true and instr(1, m.undo.text, "changed somewhere else") > 0 and m.undo.action = "")
    check("and reads the list and its titles again", m.sent.count() = 2 and m.sent[0].path = "/v1/lists/l1" and instr(1, m.sent[1].path, "/v1/items?list=l1") = 1)
    onList(ev({ok: true, data: {id: "l1", name: "Road trip", role: "owner", revision: "9"}}, m.sent[0].ctx))
    ' someone put a title in front: the same title keeps focus
    again = pageOf(0, 200, 451)
    again.data.items.unshift({id: "new", entryId: "enew", kind: "movie", title: "New"})
    onItems(ev(again, m.sent[1].ctx))
    second = m.sent[m.sent.count() - 1]
    check("down as far as the page already had them", instr(1, second.path, "cursor=") > 0 and m.asking = true)
    onItems(ev(pageOf(200, 200, 451), second.ctx))
    check("with focus on the same title and the new revision held", m.focus = 6 and m.items[6].entryId = "e5" and m.list.revision = "9" and m.asking = false)

    ' other refusals carry the server's own words
    onChanged(ev({ok: false, status: 503, error: {code: "busy", message: "The server is busy."}}, {at: 6, reopen: false}))
    check("any other refusal is said in the server's words", m.undo.text = "The server is busy.")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub openList(total as integer)
    m.sent = []
    m.nodes = {}
    m.nearRows = invalid
    m.global = {hasField: function(f as string) as boolean : return false : end function}
    m.top = {
        item: {id: "l1", title: "Road trip", eyebrow: "Playlist", listKind: "playlist"}, menu: invalid, menuChosen: "", open: invalid, active: true, nodes: m.nodes,
        isInFocusChain: function() as boolean : return true : end function,
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: function(on as boolean) as boolean : return true : end function,
        findNode: function(id as string) as object
            if m.nodes["n_" + id] = invalid then m.nodes["n_" + id] = mkNode(id)
            return m.nodes["n_" + id]
        end function
    }
    init()
    onItem()
    onList(ev({ok: true, data: {id: "l1", name: "Road trip", role: "owner", revision: "7"}}, {again: false}))
    onItems(ev(pageOf(0, 200, total), m.sent[1].ctx))
end sub

function pageOf(from as integer, count as integer, total as integer) as object
    items = []
    for i = from to from + count - 1
        items.push({id: "t" + i.toStr(), entryId: "e" + i.toStr(), kind: "movie", title: "Title " + i.toStr(), durationMs: 5400000})
    end for
    data = {items: items, total: total}
    if from + count < total then data.nextCursor = "c" + (from + count).toStr()
    return {ok: true, status: 200, data: data}
end function

function mkNode(id as string) as object
    return {
        id: id, visible: true, active: false, show: false, action: "", seconds: 0, text: "", color: "", translation: [0, 0], width: 0, height: 0, children: [],
        observeField: sub(f as string, cb as string) : end sub,
        isInFocusChain: function() as boolean : return false : end function,
        setFocus: function(on as boolean) as boolean : return true : end function,
        boundingRect: function() as object : return {width: 100, height: 40} : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        removeChild: sub(node as object) : end sub,
        createChild: function(kind as string) as object
            node = mkNode(kind)
            m.children.push(node)
            return node
        end function
    }
end function

sub readPins()
end sub

function isPinned() as boolean
    return false
end function

sub togglePin()
end sub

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
