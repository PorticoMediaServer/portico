' TogetherScreen's own code with stand-ins. A page opened while a group is running draws the room in
' init(), before the scene has put it on the screen: having no parent then must not end its listening,
' or Leave and End reach the group and the page never shows it.

sub main()
    m.failed = 0
    m.passed = 0
    m.nodes = {}
    m.top = {
        nodes: m.nodes,
        getParent: function() as dynamic : return invalid : end function,
        isInFocusChain: function() as boolean : return false : end function,
        findNode: function(id as string) as object
            if m.nodes[id] = invalid then m.nodes[id] = {text: "", visible: false, width: 100, uri: "", color: "", translation: [0, 0]}
            return m.nodes[id]
        end function
    }
    m.group = {
        phase: "live", dropped: 0, ask: invalid,
        room: {
            name: "Movie night", you: {host: true, mayControl: true}, host: {present: true}, receivedAt: UpTime(0),
            queue: [{entryId: "e1", itemId: "m1", kind: "movie", title: "Dune", available: true}], members: [],
            clock: {entryId: "e1", state: "playing", positionMs: 60000, at: "2026-01-01T00:00:00Z"}
        },
        unobserveFieldScoped: sub(field as string) : m.dropped = m.dropped + 1 : end sub
    }
    m.items = {m1: {id: "m1", kind: "movie", title: "Dune", year: 2021, durationMs: 600000}}
    m.tick = {control: "start"}
    m.state = {visible: false, active: false}
    m.confirm = {visible: false}
    m.sheetKind = ""

    m.view = "room"
    onTick()
    check("the room's first drawing keeps the page listening to the group", m.group.dropped = 0 and m.tick.control = "start")
    check("and draws the place the group is at", m.top.findNode("nowMeta").text <> "")

    m.group.phase = "ended"
    m.group.room.ended = {reason: "ended_by_host"}
    onRoom()
    check("a group that ends is shown as ended", m.view = "ended" and m.state.visible = true)
    m.group.phase = ""
    m.focusKey = ""
    m.groupIds = []
    onRoom()
    check("a group left gives way to the lobby", m.view = "lobby")

    onCleanup()
    check("the page stops listening when the scene puts it away", m.group.dropped = 3 and m.tick.control = "stop")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic) as object
    return {}
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    return ""
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

function UpTime(precision as integer) as float
    return 1000.0
end function
