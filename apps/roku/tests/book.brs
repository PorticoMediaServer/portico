' BookScreen's own code (components/screens/BookScreen.brs) with stand-ins: an author with many books
' reads only the books near the screen, and coming back reads again only the one whose place moved.

sub main()
    m.failed = 0
    m.passed = 0
    m.sent = []
    m.nodes = {}
    m.top = {
        item: {id: "au1", kind: "author", title: "An Author", libraryId: "lib"}, art: "", active: true, covered: false, nodes: m.nodes,
        isInFocusChain: function() as boolean : return true : end function,
        observeField: sub(f as string, cb as string) : end sub,
        findNode: function(id as string) as object
            if m.nodes["n_" + id] = invalid then m.nodes["n_" + id] = mkNode(id)
            return m.nodes["n_" + id]
        end function
    }
    init()
    onItem()
    onBooks(ev(shelf(80, 0)))
    first = readsOf()
    check("the page opens reading only the books near the first", first > 0 and first <= 14)
    m.focus = 1
    m.row = 40
    paintRows()
    check("and others as they come near", readsOf() > first and readsOf() <= first + 26)
    total = readsOf()
    paintRows()
    check("each once", readsOf() = total)

    for each req in m.sent
        if req.callback = "onBookRead" then onBookRead(ev({ok: true, data: book(req.ctx.index, 0)}, req.ctx))
    end for
    check("a book's own read names its reader on its row", m.list[40].sub = "Read by Someone")

    ' back from playing book 41: only its place moved
    m.sent = []
    m.top.covered = true
    onActive()
    onBooks(ev(shelf(80, 41)))
    asked = []
    for each req in m.sent
        if req.callback = "onBookRead" then asked.push(req.ctx.index)
    end for
    check("coming back reads again only the book that was played", asked.count() = 1 and asked[0] = 41 and m.top.covered = false)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function readsOf() as integer
    count = 0
    for each req in m.sent
        if req.callback = "onBookRead" then count = count + 1
    end for
    return count
end function

function book(at as integer, positionMs as integer) as object
    return {id: "b" + at.toStr(), kind: "audiobook", title: "Book " + at.toStr(), durationMs: 3600000, images: {}, state: {positionMs: positionMs, watched: false}, credits: [{role: "narrator", name: "Someone"}]}
end function

' `count` books, the one at `going` under way.
function shelf(count as integer, going as integer) as object
    items = []
    for i = 0 to count - 1
        at = 0
        if going > 0 and i = going then at = 60000
        items.push(book(i, at))
    end for
    return {ok: true, data: {items: items}}
end function

function mkNode(id as string) as object
    return {
        id: id, visible: true, active: false, on: false, text: "", uri: "", color: "", translation: [0, 0], width: 0, height: 0, children: [],
        observeField: sub(f as string, cb as string) : end sub,
        isInFocusChain: function() as boolean : return false : end function,
        setFocus: function(on as boolean) as boolean : return true : end function,
        boundingRect: function() as object : return {width: 100, height: 40} : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        removeChild: sub(node as object) : end sub,
        removeChildrenIndex: sub(count as integer, at as integer) : m.children = [] : end sub,
        createChild: function(kind as string) as object
            node = mkNode(kind)
            m.children.push(node)
            return node
        end function
    }
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    return ""
end function

function ambientUrl(path as dynamic) as string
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
