' Watch Together's room (components/TogetherRoom.brs) with stand-ins: a request that is not found asks
' for the group itself, and only the group being gone, or saying it has ended, ends it here.

sub main()
    m.failed = 0
    m.passed = 0

    inRoom()
    onActed(ev({ok: false, status: 404, error: {code: "not_found", message: "That title is no longer in the queue."}}, {seq: 4, sent: 0, do: "watchEntry", id: "g1"}))
    check("a queue entry that has gone asks for the group instead of ending it", m.sent.count() = 1 and m.sent[0].method = "GET" and m.sent[0].path = "/v1/groups/g1" and m.top.phase = "live")
    onEndedRead(ev({ok: true, status: 200, data: room(invalid)}, m.sent[0].ctx))
    check("a group still going goes on, with its reports", m.top.phase = "live" and m.id = "g1" and m.beat.control = "start" and m.ending = false)
    failed({status: 404, error: {code: "not_found"}})
    check("and the next request not found asks again", m.sent.count() = 2)

    onEndedRead(ev({ok: true, status: 200, data: room({reason: "ended_by_host"})}, m.sent[1].ctx))
    check("a group that says it has ended is over, with why", m.top.phase = "ended" and m.id = "" and m.top.room.ended.reason = "ended_by_host" and m.beat.control = "stop")

    inRoom()
    failed({status: 410, error: {code: "gone"}})
    onEndedRead(ev({ok: false, status: 404, error: {code: "not_found"}}, m.sent[0].ctx))
    check("a group that is not there any more is over", m.top.phase = "ended" and m.id = "")

    inRoom()
    failed({status: 404, error: {code: "not_found"}})
    onEndedRead(ev({ok: false, status: 0, error: {code: "unreachable"}}, m.sent[0].ctx))
    check("no answer about the group keeps it, reconnecting, and its reports go on", m.top.phase = "reconnecting" and m.id = "g1" and m.beat.control = "start")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub inRoom()
    m.sent = []
    m.beat = {control: "start", duration: 5}
    m.id = "g1"
    m.seq = 4
    m.taken = 3
    m.sentKey = ""
    m.ending = false
    m.top = {phase: "live", room: room(invalid), answer: invalid, report: {state: "playing", positionMs: 0}}
end sub

function room(ended as dynamic) as object
    return {id: "g1", ended: ended, reportEveryMs: 5000, queue: [], clock: {entryId: "e1"}}
end function

function UpTime(dummy as integer) as float
    return 0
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
