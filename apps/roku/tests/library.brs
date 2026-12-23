' LibraryScreen's own code (components/screens/LibraryScreen.brs) with stand-ins:
' - Opens directly on Discover when /landing returns rows, passing pre-fetched landing data to HomeScreen
'   without a wasted /items grid fetch
' - Falls back to the library's first browse view when /landing has no rows
' - Preserves Idempotency-Key across Save view retries and rotates it when the view or name changes

sub main()
    m.failed = 0
    m.passed = 0

    ' 1. Library with landing rows opens directly on Discover and does not fire an initial /items request
    fresh()
    m.top.library = {id: "lib1", name: "Movies"}
    onLibrary()
    check("onLibrary fetches detail and landing in parallel", m.sent.count() = 2 and m.sent[0].path = "/v1/libraries/lib1" and m.sent[1].path = "/v1/libraries/lib1/landing")
    answerDetail(m.sent[0], {ok: true, status: 200, data: {views: [{kind: "movies"}], sorts: [{id: "title", order: "asc"}], filters: []}})
    check("waits for landing before drawing or loading grid", m.sent.count() = 2 and m.home = invalid)
    landing = {rows: [{id: "r1", title: "Recently Added", items: [{id: "m1", kind: "movie", title: "Dune"}]}]}
    answerLanding(m.sent[1], {ok: true, status: 200, data: landing})
    check("defaults to Discover tab at index 0", onDiscover() and m.view = 0 and m.detail.views[0].kind = "discover")
    check("creates HomeScreen with pre-fetched landing payload", m.home <> invalid and m.home.library = "lib1" and m.home.landing <> invalid and m.home.landing.rows.count() = 1)
    check("fires zero wasted /items grid fetches when opening on Discover", countPaths("/items") = 0)
    check("toolbar and grid stay hidden while on Discover", m.tools.visible = false and m.grid.visible = false and m.discover.visible = true)

    ' 2. Library without landing rows opens on its first browse view and loads /items
    fresh()
    m.top.library = {id: "lib2", name: "Shorts"}
    onLibrary()
    answerDetail(m.sent[0], {ok: true, status: 200, data: {views: [{kind: "movies"}], sorts: [{id: "title", order: "asc"}], filters: []}})
    answerLanding(m.sent[1], {ok: true, status: 200, data: {rows: []}})
    check("falls back to non-Discover view when landing is empty", not onDiscover() and m.detail.views[0].kind = "movies")
    check("loads browse items once (page + total)", countPaths("&limit=60") = 1 and countPaths("/items") = 2)

    ' 3. Save view reuses the exact Idempotency-Key on retry and clears it on success
    m.dialog = {text: "My Shorts", buttonSelected: 0, close: false}
    onViewNamed()
    firstSave = m.sent[m.sent.count() - 1]
    check("Save view posts to /v1/lists with an Idempotency-Key", firstSave.method = "POST" and firstSave.path = "/v1/lists" and firstSave.key <> "")
    onViewSaved({data: {ok: false, status: 500}, ctx: firstSave.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
    check("failed Save view keeps key for retry", m.saveFailed = true and m.saveViewKey = firstSave.key)
    m.dialog = {text: "My Shorts", buttonSelected: 0, close: false}
    onViewNamed()
    retrySave = m.sent[m.sent.count() - 1]
    check("retrying Save view sends the same Idempotency-Key", retrySave.key = firstSave.key)
    onViewSaved({data: {ok: true, status: 200}, ctx: retrySave.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
    check("successful Save view clears key and marks view saved", m.saveFailed = false and m.saveViewKey = invalid and m.savedAs <> "")

    ' 4. List mode ("See all" from Home/Search) with m.top.library = invalid never crashes on drawTools or askEmpty
    fresh()
    m.top.item = {kind: "list", title: "Recently Added", path: "/v1/home/rows/recent?", view: ""}
    onItem()
    check("list mode with invalid library does not add Save view", m.toolSpecs.count() = 0)
    check("list mode loads its list path cleanly", countPaths("/v1/home/rows/recent") >= 1)
    askEmpty()
    check("askEmpty is a no-op without a library", countPaths("library=") = 0)

    ' 5. Toolbar places Save view after quick filters without overlap and slides focused button into view
    fresh()
    m.top.library = {id: "lib3", name: "Films"}
    m.detail = {views: [{kind: "movie"}], sorts: [{id: "title", order: "asc"}], filters: []}
    m.sort = {id: "title", order: "asc"}
    m.leading = 3
    m.toolSpecs = [
        {id: "sort", text: "Title A–Z"}, {id: "filters", text: "Filters"}, {id: "jump", text: "Jump to"},
        {id: "watched", text: "Unplayed"}, {id: "inProgress", text: "In progress"}, {id: "favorite", text: "Favorites"}, {id: "inList", text: "My List"}
    ]
    ' Make buttons wide enough (240px each) to exceed rightEdge - gutter (1720px)
    m.tools.btnWidth = 240
    drawTools()
    saveBtn = m.toolNodes[m.toolNodes.count() - 1]
    prevBtn = m.toolNodes[m.toolNodes.count() - 2]
    check("Save view never overlaps the preceding quick filter button", saveBtn.translation[0] >= prevBtn.translation[0] + prevBtn.buttonWidth)
    m.region = "tools"
    m.tool = m.toolNodes.count() - 1
    paint()
    rightEdgePos = m.tools.translation[0] + saveBtn.translation[0] + saveBtn.buttonWidth
    check("slideTools keeps focused Save view inside rightEdge", rightEdgePos <= frames().rightEdge)
    m.tools.btnWidth = invalid

    ' 6. A jump far down reads the titles at the target, not all the way there; the places between are
    ' stood in for, and * or OK on one of those does nothing
    fresh()
    m.top.library = {id: "lib4", name: "Films"}
    onLibrary()
    answerDetail(m.sent[0], {ok: true, status: 200, data: {views: [{kind: "movies"}], sorts: [{id: "title", order: "asc"}], filters: []}})
    answerLanding(m.sent[1], {ok: true, status: 200, data: {rows: []}})
    m.grid.numColumns = 7
    for each req in m.sent
        if req.callback = "onPage" and req.ctx.first = true then onPage({data: pageOf(0, 60, 5000), ctx: req.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
    end for
    check("the library opens on its first titles", m.items.count() = 60 and m.region = "grid")
    m.sent = []
    jumpTo(3000)
    check("a jump asks once, from two rows above the target", m.sent.count() = 1 and instr(1, m.sent[0].path, "&at=2982") > 0)
    jump = m.sent[0]
    m.sent = []
    onPage({data: pageOf(2982, 60, 5000), ctx: jump.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
    check("it lands on the target with every title in its own place", m.grid.jumpToItem = 3000 and m.items.count() = 3042 and m.items[3000].id = "t3000" and m.items[1500] = invalid and m.grid.content.getChildCount() = 3042)
    check("the screen it lands on needs nothing more", m.sent.count() = 0)
    m.grid.itemFocused = 1500
    m.top.menu = invalid
    m.top.open = invalid
    handled = onKeyEvent("options", true)
    onCardSelected({getData: function() as integer : return 1500 : end function})
    check("* and OK on a title not read yet do nothing", handled = true and m.top.menu = invalid and m.top.open = invalid)
    m.sent = []
    onCardFocused({getData: function() as integer : return 1500 : end function})
    fill = m.sent[0]
    check("coming near titles that were passed over reads them", fill.callback = "onPlacesRead" and instr(1, fill.path, "&at=" + fill.ctx.at.toStr()) > 0)
    ' the rows on the screen lie across two pages: the second is asked for once the first is in
    for i = 0 to 1
        places = m.sent[i]
        onPlacesRead({data: pageOf(places.ctx.at, 60, 5000), ctx: places.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
    end for
    check("only what the screen shows is read", m.sent.count() = 2)
    onKeyEvent("options", true)
    check("and they take their own places", m.items[1500].id = "t1500" and m.items.count() = 3042 and m.top.menu <> invalid)

    ' 7. An answer while the rail or a sheet has the keys leaves them there
    fresh()
    m.top.isInFocusChain = function() as boolean : return false : end function
    m.top.library = {id: "lib5", name: "Films"}
    onLibrary()
    answerDetail(m.sent[0], {ok: true, status: 200, data: {views: [{kind: "movies"}], sorts: [{id: "title", order: "asc"}], filters: []}})
    answerLanding(m.sent[1], {ok: true, status: 200, data: {rows: []}})
    m.grid.numColumns = 7
    m.grid.took = false
    for each req in m.sent
        if req.callback = "onPage" and req.ctx.first = true then onPage({data: pageOf(0, 60, 60), ctx: req.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
    end for
    check("titles arriving take no focus from the rail", m.items.count() = 60 and m.grid.took = false)
    m.top.active = true
    onActive()
    check("and the grid has it when the page is come back to", m.grid.took = true)

    ' 8. * while the grid is still sliding waits for the title it stops on, the one OK would open
    m.top.menu = invalid
    m.region = "grid"
    m.grid.itemFocused = 1
    m.grid.currFocusRow = 0.0
    m.grid.currFocusColumn = 1.7
    m.grid.isInFocusChain = function() as boolean : return true : end function
    check("* on the way is kept, and opens nothing yet", onKeyEvent("options", true) and m.top.menu = invalid)
    m.grid.itemFocused = 3
    m.grid.currFocusColumn = 3.0
    onCardFocused({getData: function() as integer : return 3 : end function})
    check("and opens the title the grid stops on", m.top.menu <> invalid and m.top.menu.id = m.items[3].id)
    m.top.menu = invalid
    m.grid.currFocusColumn = 3.4
    onKeyEvent("options", true)
    onKeyEvent("up", true)
    m.grid.currFocusColumn = 4.0
    onCardFocused({getData: function() as integer : return 4 : end function})
    check("another key puts the waiting menu away", m.top.menu = invalid)

    ' 9. One kind of a search: the first page holds every kind's group, and the page is the kind's own
    fresh()
    m.grid.numColumns = 7
    m.top.item = {kind: "list", title: "Shows", path: "/v1/search?q=sea&kind=show", view: "show"}
    onItem()
    for each req in m.sent
        if req.callback = "onPage"
            onPage({data: {ok: true, status: 200, data: {groups: [{kind: "movie", total: 4, items: invalid}, {kind: "show", total: 2, items: [{id: "s1", kind: "show", title: "Sea"}, {id: "s2", kind: "show", title: "Seas"}]}, {kind: "episode", total: 9, items: invalid}]}}, ctx: req.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function})
        end if
    end for
    check("a search chip opens on its own kind's results", m.items.count() = 2 and m.items[0].id = "s1" and m.top.findNode("count").text = "2")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function pageOf(from as integer, count as integer, total as integer) as object
    items = []
    for i = from to from + count - 1
        items.push({id: "t" + i.toStr(), kind: "movie", title: "Title " + i.toStr()})
    end for
    return {ok: true, status: 200, data: {items: items, total: total, nextCursor: "c" + (from + count).toStr()}}
end function

function withoutReading(items as dynamic) as object
    return items
end function

function gridCard(item as object) as object
    return {id: item.id, title: item.title, art: "", sub: ""}
end function

function whyFailed(result as object) as string
    return ""
end function

sub fresh()
    m.sent = []
    m.list = invalid
    m.nodes = {}
    m.uuidN = 0
    m.mockButtonWidth = invalid
    m.global = {hasField: function(k as string) as boolean : return false : end function}
    m.top = {
        library: invalid,
        view: invalid,
        item: invalid,
        art: "",
        open: invalid,
        menu: invalid,
        choice: "",
        nodes: m.nodes,
        isInFocusChain: function() as boolean : return true : end function,
        observeField: function(f as string, cb as string) as boolean : return true : end function,
        setFocus: function(on as boolean) as boolean : return true : end function,
        findNode: function(id as string) as object
            k = "n_" + id
            if m.nodes[k] = invalid then m.nodes[k] = mkNode(id)
            return m.nodes[k]
        end function
    }
    init()
    m.tools.createChild = function(kind as string) as object
        child = mkNode(kind)
        if m.btnWidth <> invalid then child.buttonWidth = m.btnWidth
        m.children.push(child)
        return child
    end function
end sub

function mkNode(id as string) as object
    return {
        id: id, text: "", color: "", visible: true, translation: [0, 0], width: 0, height: 0,
        itemSpacing: [0, 0], clippingRect: [0, 0, 0, 0], itemFocused: 0, children: [],
        buttonWidth: 120, switchedOn: false, icon: "", detail: "", active: false,
        library: "", landing: invalid,
        observeField: function(f as string, cb as string) as boolean : return true : end function,
        setFocus: function(on as boolean) as boolean
            m.took = on
            return true
        end function,
        boundingRect: function() as object : return {width: 140, height: 40} : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        removeChildrenIndex: function(count as integer, at as integer) as boolean : m.children = [] : return true : end function,
        removeChild: function(c as object) as boolean : m.children = [] : return true : end function,
        createChild: function(kind as string) as object
            child = mkNode(kind)
            if m.btnWidth <> invalid then child.buttonWidth = m.btnWidth
            m.children.push(child)
            return child
        end function
    }
end function

sub answerDetail(req as object, result as object)
    ev = {data: result, ctx: req.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function}
    onDetail(ev)
end sub

sub answerLanding(req as object, result as object)
    ev = {data: result, ctx: req.ctx, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m : end function}
    onLanding(ev)
end sub

function countPaths(needle as string) as integer
    n = 0
    for each r in m.sent
        if instr(1, r.path, needle) > 0 then n = n + 1
    end for
    return n
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

' --- stand-ins ---

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string, token = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, key: key})
    return {}
end function

function colours() as object
    return {text: "0xFFFFFFFF", textSecondary: "0xCCCCCCFF", textTertiary: "0x999999FF", accent: "0x0088FFFF", line: "0x333333FF", focus: "0xFFFFFFFF"}
end function

function frames() as object
    return {
        gutter: 120, rightEdge: 1840,
        browse: {titleY: 70},
        grid: {toolsY: 140, chipsY: 210, countY: 250, cardsY: 300},
        state: {width: 720}
    }
end function

function metrics() as object
    return {cardPad: 12, cardGap: 24}
end function

sub setType(node as object, role as string, colour as string)
end sub

function filterSpecs(filters as dynamic) as object
    return []
end function

function quickFilters(filters as dynamic) as object
    return []
end function

function isCover(kind as string) as boolean
    return false
end function

function cardSize(shape as string) as object
    return {w: 220, h: 330, caption: 60}
end function

function shelfMetrics(shape as string) as object
    return {card: [220, 390]}
end function

function filterParams(chosen as object, specs as object) as string
    return ""
end function

function viewName(kind as string) as string
    if kind = "discover" then return "Discover"
    return "Movies"
end function

function sortName(id as string) as string
    return id
end function

function queryJoin(parts as object) as string
    return parts.join("&")
end function

function cardModel(item as object, shape as string, libraryName = "" as string) as object
    return {id: item.id, title: item.title}
end function

function imageUrl(path as string, w as integer, h as integer) as string
    return path
end function

function pick(images as dynamic, keys as object) as string
    return ""
end function

function countText(n as integer, one as string, many as string) as string
    return n.toStr() + " " + many
end function

function kindCount(n as integer, kind as string) as string
    return n.toStr()
end function

function savedViewName(lib as string, parts as object, sort as string) as string
    return lib
end function

function savedViewWords(q as string) as string
    return ""
end function

function cardMenu(item as object, a as object, b as object) as object
    return {id: item.id}
end function

function isPinned() as boolean
    return false
end function

sub togglePin()
end sub

function pageError(result as object) as object
    return {title: "Error", body: ""}
end function

function copyNames(items as object, names as object) as object
    out = []
    for each item in items
        out.push("")
    end for
    return out
end function
