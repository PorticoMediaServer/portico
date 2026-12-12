' Track N3 ServerScreen lazy tab fetching, brief in-memory caching, explicit refresh, and teardown cleanup.
' Runs components/screens/ServerScreen.brs + source/Server.brs + source/ServerPages.brs with stand-in nodes.

sub main()
    m.failed = 0
    m.passed = 0

    ' 1. Owner opening ServerScreen fetches ONLY the active tab (general: 2 GETs, NOT 24!)
    fresh("owner")
    onRole()
    check("owner open fetches only active tab (general: 2 GETs)", m.sent.count() = 2 and m.sent[0].path = "/v1/admin/settings/general" and m.sent[1].path = "/v1/admin/updates")

    ' Complete general tab responses
    answer(m.sent[0], {ok: true, status: 200, data: {values: {name: "My Server", updateCheck: "automatic", heavyWork: {hours: "any"}, backgroundSpeed: "normal"}}})
    answer(m.sent[1], {ok: true, status: 200, data: {version: "1.0.0"}})
    check("general tab data cached with timestamps and inFlight cleared", m.data.general <> invalid and m.data.updates <> invalid and m.inFlight.count() = 0)

    ' 2. Moving down to dashboard lazy-loads ONLY sessions + dashboard (2 GETs)
    m.sent = []
    pressKey("down")
    check("selecting dashboard tab lazy-loads only sessions and dashboard", m.pages[m.at].id = "dashboard" and m.sent.count() = 2 and m.sent[0].path = "/v1/admin/sessions" and m.sent[1].path = "/v1/admin/dashboard")

    ' Bouncing away and back while dashboard is STILL in-flight fires ZERO duplicate requests!
    m.sent = []
    pressKey("up")      ' back to cached general tab -> 0 requests!
    check("revisiting cached general tab within TTL fires 0 requests", m.pages[m.at].id = "general" and m.sent.count() = 0)
    pressKey("down")    ' back to in-flight dashboard tab -> 0 duplicate requests!
    check("revisiting tab with in-flight GETs fires 0 duplicate requests", m.pages[m.at].id = "dashboard" and m.sent.count() = 0)

    ' 3. Failed read is NOT cached: revisiting retries the failed endpoint
    fresh("owner")
    onRole()
    answer(m.sent[0], {ok: false, status: 500, data: invalid})
    answer(m.sent[1], {ok: true, status: 200, data: {version: "1.0.0"}})
    m.sent = []
    pressKey("down")    ' move to dashboard
    m.sent = []
    pressKey("up")      ' return to general -> only failed general endpoint retried; healthy updates stays cached!
    check("revisiting tab retries only failed endpoint and keeps healthy endpoint cached", m.sent.count() = 1 and m.sent[0].path = "/v1/admin/settings/general")

    ' 4. Advancing clock past 30s TTL re-fetches tab on selection
    answer(m.sent[0], {ok: true, status: 200, data: {values: {name: "My Server", updateCheck: "automatic", heavyWork: {hours: "any"}, backgroundSpeed: "normal"}}})
    m.nowMs = 31000
    m.sent = []
    pressKey("down")
    m.sent = []
    pressKey("up")
    check("expired cache (>30s TTL) re-fetches active tab endpoints", m.sent.count() = 2 and m.sent[0].path = "/v1/admin/settings/general" and m.sent[1].path = "/v1/admin/updates")

    ' 5. Explicit refresh via onRefresh() or replay key invalidates cache and reloads ONLY active tab
    answer(m.sent[0], {ok: true, status: 200, data: {values: {name: "My Server", updateCheck: "automatic", heavyWork: {hours: "any"}, backgroundSpeed: "normal"}}})
    answer(m.sent[1], {ok: true, status: 200, data: {version: "1.0.0"}})
    m.sent = []
    onRefresh()
    check("onRefresh() reloads only active tab (2 GETs) even within TTL", m.sent.count() = 2 and m.sent[0].path = "/v1/admin/settings/general" and m.sent[1].path = "/v1/admin/updates")
    staleReq = m.sent[0]
    m.sent = []
    handled = onKeyEvent("replay", true)
    check("replay key triggers explicit active-tab reload", handled = true and m.sent.count() = 2)
    ' Late response from pre-refresh generation is ignored
    answer(staleReq, {ok: true, status: 200, data: {values: {name: "Stale"}}})
    check("stale response from previous generation is dropped", m.data.general = invalid)

    ' 6. Admin role opening ServerScreen fetches ONLY sessions (1 GET, never owner-only endpoints!)
    fresh("admin")
    onRole()
    check("admin open fetches only active dashboard sessions (1 GET)", m.pages[0].id = "dashboard" and m.sent.count() = 1 and m.sent[0].path = "/v1/admin/sessions")
    m.sent = []
    pressKey("down")    ' people tab
    check("admin selecting people tab lazy-loads members, invitations, devices (3 GETs)", m.pages[m.at].id = "people" and m.sent.count() = 3 and m.sent[0].path = "/v1/admin/members" and m.sent[1].path = "/v1/admin/invitations" and m.sent[2].path = "/v1/admin/devices")

    ' 7. Cleanup on screen teardown clears cache, inFlight, stops, page children, and ignores late responses
    lateReq = m.sent[0]
    onCleanup()
    check("onCleanup() stops hold and clears data, cachedAt, inFlight, stops, and page children", m.holdStopped = true and m.data.count() = 0 and m.cachedAt.count() = 0 and m.inFlight.count() = 0 and m.stops.count() = 0 and m.nodes.page.getChildCount() = 0)
    answer(lateReq, {ok: true, status: 200, data: {items: [{username: "ghost"}]}})
    check("late response arriving after onCleanup() is ignored", m.data.count() = 0)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub fresh(role as string)
    m.sent = []
    m.nodes = {}
    m.nowMs = 0
    m.holdStopped = false
    m.top = {
        role: role,
        active: true,
        nodes: m.nodes,
        hasFocus: function() as boolean : return true : end function,
        setFocus: function(on as boolean) as boolean : return true : end function,
        observeField: function(field as string, cb as string) as boolean : return true : end function,
        findNode: function(id as string) as object
            if m.nodes[id] = invalid then m.nodes[id] = standIn(id)
            return m.nodes[id]
        end function
    }
    init()
    m.clock = {totalMilliseconds: function() as integer : return m.parent.nowMs : end function, parent: m}
end sub

function standIn(id as string) as object
    return {
        id: id,
        text: "",
        uri: "",
        color: "",
        blendColor: "",
        width: 0,
        height: 0,
        rowWidth: 0,
        rowHeight: 84,
        visible: true,
        on: false,
        separator: false,
        model: invalid,
        translation: [0, 0],
        children: [],
        boundingRect: function() as object : return {width: 200, height: 48} : end function,
        removeChildrenIndex: function(count as integer, at as integer) as boolean : m.children = [] : return true : end function,
        createChild: function(kind as string) as object
            child = standIn(kind)
            m.children.push(child)
            return child
        end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function
    }
end function

sub answer(request as object, result as object)
    event = {result: result, ctx: request.ctx, getData: function() as object : return m.result : end function, getRoSGNode: function() as object : return m : end function}
    onRead(event)
end sub

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx})
    return {}
end function

function colours() as object
    return {text: "0xEDF5FAFF", textSecondary: "0xBDCCD6FF", raised: "0x132634FF", raisedBright: "0x1D3848FF", raisedHigh: "0x1D3848FF", accent: "0x409FD4FF"}
end function

function frames() as object
    return {settings: {listX: 80, top: 80, headerGap: 28, listWidth: 420, listRow: 56, pageX: 560, pageWidth: 1200, foot: 980, sectionGap: 32}}
end function

function metrics() as object
    return {focusSpread: 8}
end function

sub setType(node as object, role as string, colour as string)
end sub

function storeRead(key as string) as string
    if lcase(key) = "servername" then return "Home"
    return ""
end function

sub holdKey(key as string, down as boolean)
end sub

sub stopHold()
    m.holdStopped = true
end sub

function countText(n as integer, one as string, many as string) as string
    if n = 1 then return "1 " + one
    return n.toStr() + " " + many
end function

function guideTime(seconds as integer, ampm as boolean) as string
    return "12:00 PM"
end function
