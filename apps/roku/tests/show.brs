' ShowScreen 1-RTT ?include=seasons,episodes adoption & older-server fallback tests.

sub main()
    m.failed = 0
    m.passed = 0

    ' 1. 1-RTT hydration: show + seasons + active season episodes in ONE request
    setupShow("show-1")
    onItem()
    check("onItem sends single 1-RTT ?include=seasons,episodes request", m.apiCalls.count() = 1 and m.apiCalls[0] = "/v1/items/show-1?include=seasons,episodes")

    ev = mockEvent({
        ok: true,
        data: {
            id: "show-1",
            kind: "show",
            title: "Severance",
            images: {logo: "/v1/images/logo1", backdrop: "/v1/images/bd1"},
            imageMeta: {logo: {width: 800, height: 200}},
            state: {inList: true, watched: false},
            counts: {children: 2, leaves: 10, unwatchedLeaves: 6},
            nextEpisode: {id: "ep-201", kind: "episode", parentId: "s2", parentIndex: 2, index: 1, title: "Hello Ms. Cobel", state: {watched: false}},
            seasons: [
                {id: "s1", kind: "season", index: 1, title: "Season 1", counts: {leaves: 5, unwatchedLeaves: 0}},
                {id: "s2", kind: "season", index: 2, title: "Season 2", counts: {leaves: 5, unwatchedLeaves: 5}}
            ],
            episodes: {
                items: [
                    {id: "ep-201", kind: "episode", parentId: "s2", parentIndex: 2, index: 1, title: "Hello Ms. Cobel", images: {still: "/v1/images/st1"}, state: {watched: false}},
                    {id: "ep-202", kind: "episode", parentId: "s2", parentIndex: 2, index: 2, title: "Goodbye Mrs. Selvig", images: {still: "/v1/images/st2"}, state: {watched: false}}
                ],
                total: 5
            }
        }
    }, {id: "show-1", mode: "initial"})
    onDetail(ev)
    check("1-RTT reply hydrates seasons and active episodes with zero follow-up requests", m.apiCalls.count() = 1 and m.list.count() = 2 and m.shown = "s2" and m.loaded["s2"].count() = 2 and m.seasons.index = 1)
    check("1-RTT reply threads imageMeta.logo into hero model", m.hero.model.logoMeta <> invalid and m.hero.model.logoMeta.width = 800 and m.hero.model.logoMeta.height = 200)

    ' 2. Older-server fallback when seasons/episodes are omitted
    setupShow("show-old")
    onItem()
    oldEv = mockEvent({
        ok: true,
        data: {
            id: "show-old",
            kind: "show",
            title: "Legacy Show",
            images: {},
            state: {inList: false, watched: false},
            counts: {children: 1, leaves: 4, unwatchedLeaves: 4}
        }
    }, {id: "show-old", mode: "initial"})
    onDetail(oldEv)
    check("older server without embedded seasons falls back cleanly to /v1/items?parent=", m.apiCalls.count() = 2 and m.apiCalls[1] = "/v1/items?parent=show-old&limit=100")

    ' 3. Date-based episode (e.g. Morning Tide) does not duplicate its date in describe()
    setupShow("show-daily")
    m.list = [{id: "s2026", kind: "season", index: 2026, title: "Season 2026", counts: {leaves: 1, unwatchedLeaves: 0}}]
    m.seasons.index = 0
    m.shown = "s2026"
    m.inRow = true
    m.loaded["s2026"] = [{
        id: "ep-mt", kind: "episode", title: "Morning Tide 2026-11-12 04.00",
        dateBased: true, releaseDate: "2026-11-12", parentIndex: 2026, index: 316,
        durationMs: 60000, state: {watched: true}
    }]
    describe()
    check("dateBased episode in ShowScreen.describe shows short date once without duplicating full date", m.bandCode.text = "Nov 12, 2026" and m.bandFacts.text = "1 min")

    ' 4. A show that could not be read says so, with Try again; once its episodes are there they stay
    setupShow("show-1")
    onItem()
    onDetail(mockEvent({ok: false, status: 503, error: {code: "busy", message: "The server is busy."}}, {id: "show-1", mode: "initial"}))
    check("a failed read shows the page's own state with Try again", m.state.visible = true and m.hero.visible = false and m.state.buttons[0].id = "retry" and m.state.body <> "")
    check("without taking focus from the rail", m.state.active = false)
    m.apiCalls = []
    onRetry()
    check("Try again brings the page back and reads the show again", m.state.visible = false and m.hero.visible = true and m.apiCalls.count() = 1 and m.apiCalls[0] = "/v1/items/show-1?include=seasons,episodes")
    m.started = true
    onEpisodes(mockEvent({ok: false, status: 503, error: {code: "busy", message: "The server is busy."}}, {id: "s1", items: []}))
    check("a season that fails later leaves the page as it is", m.state.visible = false and m.hero.visible = true)

    ' 5. A heading of two lines runs down from its line, away from the captions above it
    setupShow("show-long")
    m.list = [{id: "s1", kind: "season", index: 1, title: "Season 1", counts: {leaves: 1, unwatchedLeaves: 1}}]
    m.shown = "s1"
    m.loaded["s1"] = [{id: "e1", kind: "episode", title: "Short", parentIndex: 1, index: 1, durationMs: 60000, state: {watched: false}}]
    m.band = {x: 600, headY: 604, metaY: 662, textY: 708, resumeY: 848, lineHeight: 44, width: 640}
    m.bandHead.translation = [600, 604]
    m.bandHead.tall = 44
    m.bandHead.boundingRect = function() as object : return {width: 600, height: m.tall} : end function
    describe()
    check("one line leaves the band where it is", m.bandCode.translation[1] = 662 and m.bandText.translation[1] = 708)
    m.bandHead.tall = 88
    describe()
    check("two lines keep the heading's top and move what is under it down a line", m.bandHead.translation[1] = 604 and m.bandCode.translation[1] = 706 and m.bandFacts.translation[1] = 706 and m.bandText.translation[1] = 752 and m.bandResume.translation[1] = 892)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function pageHasFocus() as boolean
    return m.top.isInFocusChain()
end function

sub setupShow(showId as string)
    m.apiCalls = []
    m.global = {origin: "http://home.example"}
    m.list = []
    m.loaded = {}
    m.kept = {}
    m.details = {}
    m.shown = ""
    m.started = false
    m.follow = false
    m.followTo = invalid
    m.stop = -1
    m.inRow = true
    m.top = {
        item: {id: showId, kind: "show", title: "Loading", images: {}},
        art: "",
        isInFocusChain: function() as boolean : return false : end function,
        lower: {visible: true, translation: [0, 0]},
        findNode: function(id as string) as object : return m.lower : end function
    }
    m.inflight = {}
    m.state = {visible: false, active: false, icon: "", title: "", body: "", buttons: []}
    m.hero = {model: invalid, buttons: invalid, visible: true}
    m.sections = {item: invalid}
    m.seasons = {seasons: [], index: 0}
    m.episodes = {cards: invalid, focusedIndex: 0, jumpTo: 0}
    m.band = {x: 0, headY: 0, metaY: 0, textY: 0, resumeY: 0, lineHeight: 30, width: 600}
    m.bandHead = {text: "", translation: [0, 0], boundingRect: function() as object : return {width: 100, height: 30} : end function}
    m.bandCode = {text: "", translation: [0, 0], boundingRect: function() as object : return {width: 60, height: 24} : end function}
    m.bandFacts = {text: "", translation: [0, 0]}
    m.bandText = {text: "", translation: [0, 0]}
    m.bandResume = {visible: false, translation: [0, 0]}
    m.bandRest = {control: "stop"}
    m.bandHint = {hints: []}
    m.credits = {
        getChildCount: function() as integer : return 0 : end function,
        removeChildrenIndex: sub(c as integer, i as integer) : end sub
    }
end sub

function mockEvent(result as object, ctx as object) as object
    return {
        _result: result,
        _node: {ctx: ctx},
        getData: function() as object : return m._result : end function,
        getRoSGNode: function() as object : return m._node : end function
    }
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic) as object
    m.apiCalls.push(path)
    return {}
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    if path = invalid then return ""
    return path
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub
