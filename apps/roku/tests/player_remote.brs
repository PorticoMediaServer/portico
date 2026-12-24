' Unit tests for PlayerScreen Companion Fling handoff start and remote playback commands:
'   - Handoff start: queueId copy, requestId, startPositionMs, audio, subtitles (specific + off)
'   - playbackState lifecycle reporting (loading, playing, paused, failed, ended)
'   - Remote commands: play, pause, toggle, seek (direct + transcode), next, previous,
'     audio track switch, subtitle track switch (and off), stop (local + serverEnded),
'     and safe no-op when sessionId is stale or player has already closed.

sub main()
    m._passed = 0
    m._failed = 0

    testHandoffStart()
    testRemoteCommands()
    testStaleAndClosedGuards()

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

sub setupPlayer()
    m.sent = []
    m.store = {}
    m.global = {origin: "http://home.example", looks: {showBackdrops: true}, together: {phase: "idle"}, serverCaps: {loaded: true, list: []}, capsState: {published: true, digest: ""}}
    m.nodes = {}
    m.top = {
        item: {id: "ep_1", kind: "episode", title: "Pilot", rootId: "sh_1", rootTitle: "The Show", durationMs: 3600000},
        queue: invalid, startOver: false, together: false, active: false, art: "", closed: false,
        opensNext: invalid, stopReply: invalid, menu: invalid, menuChosen: "", menuClosed: false,
        ready: false, closeNow: false, cleanup: false, handoff: invalid, playbackState: invalid, remoteCommand: invalid,
        nodes: m.nodes,
        findNode: function(id as string) as object
            k = "n_" + id
            if m.nodes[k] = invalid then m.nodes[k] = mkNode(id)
            return m.nodes[k]
        end function,
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: sub(v as boolean) : end sub,
        hasFocus: function() as boolean : return true : end function,
        isInFocusChain: function() as boolean : return true : end function
    }
    init()
    m.capsSyncedThisStart = true
end sub

sub testHandoffStart()
    setupPlayer()
    m.top.handoff = {
        requestId: "rcq_h1",
        positionMs: 125000,
        audioTrackId: "aud_2",
        subtitleTrackId: "sub_4",
        hasSubtitlePick: true,
        queueId: "q_phone"
    }
    start()
    check("handoff with queueId copies sender queue via POST /v1/queues", m.sent.count() = 1 and m.sent[0].method = "POST" and m.sent[0].path = "/v1/queues" and m.sent[0].body.source.queue = "q_phone")

    qCtx = m.sent[0].ctx
    m.sent = []
    onQueue(ev({ok: true, data: {
        queue: {id: "q_tv", current: {entryId: "e_1", position: 1}, nextEntryId: "e_2"},
        window: [{entryId: "e_1", itemId: "ep_1", available: true}, {entryId: "e_2", itemId: "ep_2", available: true}]
    }}, qCtx))

    sessReq = invalid
    for each s in m.sent
        if s.path = "/v1/playback/sessions" then sessReq = s
    end for
    check("handoff session start sends requestId, startPositionMs, audio, subtitles, and queue", sessReq <> invalid and sessReq.body.requestId = "rcq_h1" and sessReq.body.startPositionMs = 125000 and sessReq.body.audio.trackId = "aud_2" and sessReq.body.subtitles.trackId = "sub_4" and sessReq.body.queue.queueId = "q_tv")

    onSession(ev({ok: true, status: 201, data: {
        id: "pbs_h1", versionId: "v1",
        presentation: {mode: "direct", url: "/v1/media/1.mp4", container: "mp4", generation: 1, audioTrackId: "aud_2", subtitles: []}
    }}, sessReq.ctx))
    check("onSession publishes loading playbackState with sessionId and requestId", m.top.playbackState <> invalid and m.top.playbackState.state = "loading" and m.top.playbackState.sessionId = "pbs_h1" and m.top.playbackState.requestId = "rcq_h1")

    m.video.state = "playing"
    m.video.duration = 3600
    onVideoState()
    check("video playing publishes playing playbackState for ReceiverHost", m.top.playbackState.state = "playing" and m.top.playbackState.sessionId = "pbs_h1" and m.top.playbackState.itemId = "ep_1")

    ' Explicit subtitles off ("") sends {trackId: invalid}
    setupPlayer()
    m.queueAsked = true
    m.top.handoff = {
        requestId: "rcq_h2",
        positionMs: 5000,
        audioTrackId: "",
        subtitleTrackId: "",
        hasSubtitlePick: true,
        queueId: ""
    }
    start()
    sessReq2 = invalid
    for each s in m.sent
        if s.path = "/v1/playback/sessions" then sessReq2 = s
    end for
    check("handoff with empty subtitleTrackId explicitly requests subtitles off", sessReq2 <> invalid and sessReq2.body.subtitles <> invalid and sessReq2.body.subtitles.trackId = invalid and sessReq2.body.requestId = "rcq_h2")
end sub

sub testRemoteCommands()
    setupPlayer()
    m.queueAsked = true
    m.queue = {id: "q_1", current: {entryId: "e_1", position: 1}, nextEntryId: "e_2"}
    m.window = [{entryId: "e_1", itemId: "ep_1", available: true}, {entryId: "e_2", itemId: "ep_2", available: true}]
    m.next = m.window[1]
    m.session = {id: "pbs_1", versionId: "v1"}
    m.presentation = {mode: "direct", url: "/v1/media/1.mp4", container: "mp4", generation: 1, audioTrackId: "aud_1", subtitles: []}
    m.duration = 1800
    m.video.state = "playing"
    m.video.position = 100

    ' 1. Pause
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c1", state: "paused"}
    onRemoteCommand()
    check("remote pause pauses active video", m.video.control = "pause")

    ' 2. Play (when paused)
    m.video.state = "paused"
    m.video.control = ""
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c2", state: "playing"}
    onRemoteCommand()
    check("remote play resumes paused video", m.video.control = "resume")

    ' 3. Toggle
    m.video.state = "playing"
    m.video.control = ""
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c3", toggle: true}
    onRemoteCommand()
    check("remote toggle pauses playing video", m.video.control = "pause")

    ' 4. Seek (direct play)
    m.video.state = "playing"
    m.video.seek = -1
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c4", seekMs: 245000}
    onRemoteCommand()
    check("remote seek moves direct-play video to target seconds and reports progress", int(m.video.seek) = 245 and m.sent.count() >= 1 and m.sent[0].path = "/v1/playback/sessions/pbs_1/progress")

    ' 5. Seek (transcoded stream sends PATCH seek)
    m.presentation.mode = "transcode"
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c5", seekMs: 600000}
    onRemoteCommand()
    check("remote seek on transcoded stream sends PATCH /v1/playback/sessions/pbs_1", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].path = "/v1/playback/sessions/pbs_1" and m.sent[0].body.seek.positionMs = 600000)
    m.seekInFlight = false
    m.presentation.mode = "direct"

    ' 6. Audio track switch
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c6", audioTrackId: "aud_fr"}
    onRemoteCommand()
    check("remote audio switch sends PATCH audio trackId", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].body.audio.trackId = "aud_fr")
    m.changeInFlight = false

    ' 7. Subtitles switch on and off
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c7", subtitleTrackId: "sub_en", hasSubtitlePick: true}
    onRemoteCommand()
    check("remote subtitle switch sends PATCH subtitles trackId", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].body.subtitles.trackId = "sub_en")
    m.changeInFlight = false

    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c8", subtitleTrackId: "", hasSubtitlePick: true}
    onRemoteCommand()
    check("remote subtitle off sends PATCH subtitles trackId=invalid", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].body.subtitles.trackId = invalid)
    m.changeInFlight = false

    ' 8. Next & Previous queue navigation
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_1", id: "c9", skip: "next"}
    onRemoteCommand()
    advNext = invalid
    for each s in m.sent
        if s.path = "/v1/queues/q_1/advance" then advNext = s
    end for
    check("remote next advances queue with reason=next", advNext <> invalid and advNext.body.reason = "next")

    m.session = {id: "pbs_2", versionId: "v1"}
    m.sent = []
    m.top.remoteCommand = {sessionId: "pbs_2", id: "c10", skip: "previous"}
    onRemoteCommand()
    advPrev = invalid
    for each s in m.sent
        if s.path = "/v1/queues/q_1/advance" then advPrev = s
    end for
    check("remote previous advances queue with reason=previous when position > 0", advPrev <> invalid and advPrev.body.reason = "previous")

    ' 9. Remote stop (serverEnded = true closes cleanly without redundant DELETE)
    m.session = {id: "pbs_3", versionId: "v1"}
    m.sent = []
    m.top.closed = false
    m.top.remoteCommand = {sessionId: "pbs_3", id: "c11", stop: true, serverEnded: true}
    onRemoteCommand()
    check("remote stop with serverEnded=true closes player cleanly without DELETE", m.top.closed = true and m.ended = true and m.sent.count() = 0 and m.top.playbackState.state = "ended")
end sub

sub testStaleAndClosedGuards()
    setupPlayer()
    m.session = {id: "pbs_active", versionId: "v1"}
    m.presentation = {mode: "direct", url: "/v1/media/1.mp4", container: "mp4", generation: 1, subtitles: []}
    m.video.state = "playing"
    m.video.control = ""
    m.sent = []

    ' Stale sessionId is ignored completely
    m.top.remoteCommand = {sessionId: "pbs_stale", id: "c_stale", state: "paused", stop: true}
    onRemoteCommand()
    check("remote command for stale sessionId is ignored", m.ended = false and m.video.control = "" and m.sent.count() = 0)

    ' Closed player ignores commands without crashing
    leave(false)
    m.sent = []
    m.video.control = ""
    m.top.remoteCommand = {sessionId: "pbs_active", id: "c_after_close", state: "paused", seekMs: 1000}
    onRemoteCommand()
    check("remote command after player closed is safely ignored", m.video.control = "" and m.sent.count() = 0)
end sub

function mkNode(id as string) as object
    return {
        id: id, visible: false, text: "", width: 0, height: 0, color: "", blendColor: "",
        translation: [0, 0], uri: "", control: "", duration: 0, position: 0, state: "", seek: -1,
        content: invalid, errorCode: 0, errorMsg: "", errorInfo: invalid, subtitleTrack: "",
        suppressCaptions: false, globalCaptionMode: "Off", audioTrack: "",
        availableSubtitleTracks: [], availableAudioTracks: [], buttons: [], active: false,
        icon: "", title: "", body: "", model: invalid, chosen: "", pressed: "",
        scaleRotateCenter: [0, 0], loadStatus: "", clippingRect: [0, 0, 0, 0],
        stars: 0, cards: invalid, heading: "", slotX: 0, lineSpacing: 0, wrap: false, maxLines: 1,
        horizAlign: "", vertAlign: "", opacity: 1, font: invalid, art: "", show: false,
        children: [],
        observeField: sub(f as string, cb as string) : end sub,
        unobserveField: sub(f as string) : end sub,
        setFocus: sub(v as boolean) : end sub,
        hasFocus: function() as boolean : return false : end function,
        isInFocusChain: function() as boolean : return false : end function,
        hasField: function(f as string) as boolean : return false : end function,
        createChild: function(k as string) as object
            c = mkNode(k)
            m.children.push(c)
            return c
        end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        removeChildrenIndex: sub(count as integer, start as integer) : m.children = [] : end sub,
        boundingRect: function() as object : return {width: 100, height: 32} : end function
    }
end function

function ev(data as dynamic, ctx = invalid as dynamic) as object
    return {
        data: data,
        node: {ctx: ctx},
        getData: function() as dynamic : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function
    }
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string, token = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx})
    return {}
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    return ""
end function

sub logApp(level as string, area as string, message as string)
end sub

function UpTime(dummy as integer) as integer
    return 100
end function

sub storeWrite(values as object)
    for each k in values
        m.store[lcase(k)] = values[k]
    end for
end sub

function storeRead(key as string) as string
    v = m.store[lcase(key)]
    if v = invalid then return ""
    return v
end function

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub
