' HomeScreen hardening tests:
' - P0 #5d: Back returns to top row / first card first, then bubbles false at origin so MainScene can ask Exit
' - P1 #2: Customize Home hidden & unfocusable on Library Discover (m.top.library <> "")
' - P1 #6e: makeNear() recycles off-screen shelves beyond [i - 2, i + 2] and remembers focusedIndex

sub main()
    m.failed = 0
    m.passed = 0

    ' Build 8 mock rows (each with 6 items so jumpTo=4 is within bounds)
    m.rows = []
    for idx = 0 to 7
        items = []
        for j = 0 to 5
            items.push({id: "it_" + idx.toStr() + "_" + j.toStr(), kind: "movie", title: "Movie", images: {}})
        end for
        m.rows.push({row: {id: "row_" + idx.toStr(), title: "Row " + idx.toStr(), shape: "poster", items: items}, shelf: invalid, y: idx * 432, asked: false})
    end for
    m.memory = {}
    m.details = {}
    m.rest = {control: ""}
    m.focus = 0
    m.onCustomize = false
    m.page = {
        children: [], translation: [0, 0], nextId: 0,
        createChild: function(kind as string) as object
            m.nextId = m.nextId + 1
            s = {
                _id: m.nextId,
                translation: [0, 0], shape: "", heading: "", subheading: "", cards: invalid, focusedIndex: 3, active: false, jumpTo: 0,
                observeField: sub(f as string, cb as string) : end sub,
                unobserveField: sub(f as string) : end sub
            }
            m.children.push(s)
            return s
        end function,
        removeChild: sub(node as object)
            for k = 0 to m.children.count() - 1
                if m.children[k]._id = node._id
                    m.children.delete(k)
                    exit for
                end if
            end for
        end sub
    }
    m.customizeLine = {translation: [0, 0], visible: false}
    m.slide = {state: "stopped", control: "stop"}
    m.slideTo = {keyValue: []}
    m.rowsY = 520
    m.loadingDelay = {control: ""}
    m.top = {
        library: "lib_movies", ready: false, art: "",
        loadingRow: {visible: false},
        findNode: function(id as string) as object : return m.loadingRow : end function,
        isInFocusChain: function() as boolean : return true : end function
    }
    m.hero = {item: invalid, folded: false}
    m.global = {origin: "http://home.example", looks: {reduceMotion: true}, homeDirty: 0}
    m.dirtySeen = 0
    m.loaded = true
    m.notice = {visible: false, active: false}
    m.apiCalls = []

    ' P1 #2: Customize Home hidden on Library Discover
    place()
    check("Customize Home is hidden on Library Discover", m.customizeLine.visible = false)
    m.focus = 7
    pressKey("down")
    check("Down from last row on Library Discover never enters Customize Home", m.onCustomize = false)

    ' On main Home (library = ""), Customize Home is shown
    m.top.library = ""
    place()
    check("Customize Home is shown on main Home", m.customizeLine.visible = true)

    ' P1 #6e: makeNear() creates [i-2..i+2] and recycles off-screen shelves while remembering focusedIndex
    m.focus = 0
    makeNear(0)
    check("at row 0, shelves 0..2 are live and 3..7 are not created", liveShelves() = "0,1,2")
    m.rows[0].shelf.focusedIndex = 4
    m.focus = 5
    makeNear(5)
    check("at row 5, shelves 3..7 are live and shelves 0..2 were recycled", liveShelves() = "3,4,5,6,7")
    check("recycled shelf 0 remembered its focusedIndex in m.memory", m.memory["row_0"] = 4)
    m.focus = 0
    makeNear(0)
    check("returning to row 0 recreates shelf 0 and restores jumpTo=4", m.rows[0].shelf <> invalid and m.rows[0].shelf.jumpTo = 4)

    ' P0 #5d: Back returns to row 0 / card 0 first, then bubbles false at origin
    m.focus = 2
    m.rows[0].shelf.focusedIndex = 2
    check("Back from row 2 jumps to row 0 / card 0 and handles key", pressKey("back") = true and m.focus = 0 and m.rows[0].shelf.jumpTo = 0)
    m.rows[0].shelf.focusedIndex = 0
    check("Back at row 0 / card 0 bubbles false to MainScene for Exit confirmation", pressKey("back") = false)

    ' P3a: appendCards batches ContentNodes into one appendChildren / insertChildren call
    batchTarget = {
        children: [], appendBatchCalls: 0, insertBatchCalls: 0,
        getChildCount: function() as integer : return m.children.count() : end function,
        appendChildren: sub(nodes as object)
            m.appendBatchCalls = m.appendBatchCalls + 1
            for each n in nodes
                m.children.push(n)
            end for
        end sub,
        insertChildren: sub(nodes as object, at as integer)
            m.insertBatchCalls = m.insertBatchCalls + 1
            for each n in nodes
                m.children.push(n)
            end for
        end sub
    }
    sampleItems = [{id: "a", kind: "movie", title: "A", images: {}}, {id: "b", kind: "movie", title: "B", images: {}}, {id: "c", kind: "movie", title: "C", images: {}}]
    appendCards(batchTarget, "poster", sampleItems, false)
    check("appendCards attaches 3 items in a single appendChildren batch call", batchTarget.appendBatchCalls = 1 and batchTarget.children.count() = 3)
    appendCards(batchTarget, "poster", sampleItems, true)
    check("appendCards with beforeLast uses a single insertChildren batch call", batchTarget.insertBatchCalls = 1 and batchTarget.children.count() = 6)

    ' PR B: Back from Detail without playback or mutation skips redundant full-Home refresh(); dirty bump triggers refresh()
    m.top.active = true
    m.top.covered = true
    m.covered = true
    m.dirtySeen = 0
    m.global.homeDirty = 0
    m.apiCalls = []
    onActive()
    check("Back to Home without mutations skips redundant full-Home refresh", m.apiCalls.count() = 0 and m.covered = false and m.top.covered = false)

    m.top.covered = true
    m.covered = true
    m.global.homeDirty = 1
    onActive()
    check("Back to Home after playback/mutation triggers refresh()", m.apiCalls.count() = 1 and m.apiCalls[0] = "/v1/home")

    ' Moving Down while a refresh() GET is in flight keeps focus on the moved-to row when onHome lands
    m.tries = 0
    m.retry = {control: "stop"}
    m.customize = {active: false}
    m.focus = 0
    makeNear(0)
    m.apiCalls = []
    refresh()
    check("refresh() queues a GET for /v1/home while focus starts on row 0", m.apiCalls.count() = 1 and m.focus = 0)
    pressKey("down")
    pressKey("down")
    check("pressing Down twice during in-flight refresh moves focus to row 2", m.focus = 2 and m.rows[2].row.id = "row_2")
    m.rows[2].shelf.focusedIndex = 2
    freshRows = []
    for idx = 0 to 4
        freshItems = []
        for j = 0 to 5
            freshItems.push({id: "it_" + idx.toStr() + "_" + j.toStr(), kind: "movie", title: "Movie", images: {}})
        end for
        freshRows.push({id: "row_" + idx.toStr(), title: "Row " + idx.toStr(), shape: "poster", items: freshItems})
    end for
    onHome({
        getData: function() as object : return {ok: true, status: 200, data: {rows: m._rows}} : end function,
        getRoSGNode: function() as object : return {ctx: {path: "/v1/home", dirtyAt: 1}} : end function,
        _rows: freshRows
    })
    check("refresh response keeps focus on row 2 and its card instead of snapping back to row 0", m.focus = 2 and m.rows[2].row.id = "row_2" and m.rows[2].shelf <> invalid and m.rows[2].shelf.jumpTo = 2)

    ' Option A hero parity: Continue Watching episode puts S1 E2 in meta (no eyebrow) and strips show's "1 season" pill
    epItem = {
        id: "ep_2", kind: "episode", title: "I Become Supreme Lord of the Bathroom",
        rootId: "show_pj", rootTitle: "Percy Jackson and the Olympians",
        parentIndex: 1, index: 2, durationMs: 2400000, state: {positionMs: 600000}, images: {}
    }
    showFull = {
        id: "show_pj", kind: "show", title: "Percy Jackson and the Olympians",
        year: 2023, contentRating: "TV-PG", counts: {children: 1},
        tags: [{kind: "genre", name: "Action"}, {kind: "genre", name: "Adventure"}],
        summary: "Twelve-year-old demigod Percy Jackson begins a quest across America.",
        images: {logo: "/v1/images/pj-logo", backdrop: "/v1/images/pj-bg"},
        imageMeta: {logo: {width: 600, height: 150}}
    }
    m.rows[0].row = {id: "continue", title: "Continue Watching", shape: "landscape", items: [epItem]}
    m.rows[0].shelf.focusedIndex = 0
    m.focus = 0
    m.onCustomize = false
    m.details["show_pj"] = showFull
    m.hero = {item: invalid, folded: false, okText: "", model: invalid, cleanup: false}
    describe()
    check("Continue Watching episode has empty eyebrow and S1 E2 in model.episode", m.hero.model.eyebrow = "" and m.hero.model.episode = "S1 E2" and m.hero.model.title = "Percy Jackson and the Olympians")
    check("Continue Watching episode keeps show contentRating and never copies 1 season pill", m.hero.model.tag = "TV-PG" and m.hero.model.year = "2023" and m.hero.model.facts = "Action, Adventure" and m.hero.model.logo = "/v1/images/pj-logo")
    showNoRating = {id: "show_pj", kind: "show", title: "Percy Jackson and the Olympians", year: 2023, counts: {children: 1}, images: {}}
    m.details["show_pj"] = showNoRating
    describe()
    check("Continue Watching episode without contentRating leaves tag empty (never 1 season)", m.hero.model.tag = "")

    ' P3a: onCleanup stops all timers/animations, calls stopHold(), recycles all shelves, clears details & hero
    m.retry = {control: "start"}
    m.rest.control = "start"
    m.loadingDelay.control = "start"
    m.slide.control = "start"
    m.holdStopped = false
    m.details = {m1: {id: "m1"}, m2: {id: "m2"}}
    m.hero = {item: invalid, folded: false, cleanup: false}
    onCleanup()
    check("HomeScreen onCleanup stops timers/slide/hold, recycles shelves, clears details, cleans hero", m.rest.control = "stop" and m.loadingDelay.control = "stop" and m.retry.control = "stop" and m.slide.control = "stop" and m.holdStopped = true and m.rows.count() = 0 and m.page.children.count() = 0 and m.details.count() = 0 and m.hero.cleanup = true)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function liveShelves() as string
    out = []
    for i = 0 to m.rows.count() - 1
        if m.rows[i].shelf <> invalid then out.push(i.toStr())
    end for
    return out.join(",")
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic) as object
    if m.apiCalls <> invalid then m.apiCalls.push(path)
    return {}
end function

sub holdKey(key as string, on as boolean)
end sub

sub stopHold()
    m.holdStopped = true
end sub

function cardMenu(item as object, extras as object, skip as object) as object
    return {}
end function

function cardMenuChosen(which as string) as boolean
    return false
end function

function storeRead(k as string) as string
    return ""
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    if path = invalid then return ""
    return path
end function
