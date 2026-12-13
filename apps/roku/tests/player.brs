' PlayerScreen + Theme hardening tests:
' - P0 #3b: Theme.brs fontFor() caches Font nodes per role
' - P0 #5c: drawSubtitle() and toggleCaptions() never clobber globalCaptionMode
' - P1 #4: openSheet() and openMiniGuide() hide m.controls; raise() stays suppressed while open
' - P1 #5a: sessionLeaseOutcome() / onProgress / onRecheck handle 403, 410, 404, and state="ended"
' - P1 #5b: matchAudioTrack() matches across omitted codecs and reordered HLS tracks

sub main()
    m._failed = 0
    m._passed = 0

    ' P0 #3b: Font caching in Theme.brs
    m._fonts = invalid
    m.global = invalid
    f1 = fontFor("body")
    f2 = fontFor("body")
    f3 = fontFor("title")
    check("fontFor caches and returns the same Font node for a role", f1.isSameNode(f2))
    check("fontFor returns a distinct Font node for a different role", not f1.isSameNode(f3))

    ' P0 #5c: drawSubtitle & toggleCaptions do not clobber globalCaptionMode
    m.global = {origin: "http://home.example"}
    m.video = {subtitleTrack: "", globalCaptionMode: "Instant replay", availableSubtitleTracks: [{TrackName: "cc1"}], state: "playing", position: 10.0, duration: 100.0, control: "play", errorCode: 0, errorMsg: ""}
    pWithSub = {subtitle: {trackId: "s1"}, subtitles: [{trackId: "s1", format: "vtt", url: "/subs/en.vtt"}]}
    drawSubtitle(pWithSub, false)
    check("drawSubtitle selects subtitleTrack without modifying globalCaptionMode", m.video.subtitleTrack = "http://home.example/subs/en.vtt" and m.video.globalCaptionMode = "Instant replay")
    drawSubtitle({subtitle: invalid, subtitles: []}, true)
    check("drawSubtitle clears subtitleTrack on Off without modifying globalCaptionMode", m.video.subtitleTrack = "" and m.video.globalCaptionMode = "Instant replay")

    m.captionsOn = false
    m.sheetOpen = true ' suppress raise() side effects during unit test
    m.miniGuide = {visible: false}
    m.pillValues = "x"
    toggleCaptions()
    check("Live toggleCaptions turns on via subtitleTrack without modifying globalCaptionMode", m.video.subtitleTrack = "cc1" and m.video.globalCaptionMode = "Instant replay")
    toggleCaptions()
    check("Live toggleCaptions turns off via subtitleTrack without modifying globalCaptionMode", m.video.subtitleTrack = "" and m.video.globalCaptionMode = "Instant replay")

    ' P1 #4: Hide player chrome when side sheet or mini-guide opens
    m.sheetOpen = false
    m.controls = {visible: true}
    m.tools = {visible: true}
    m.hide = {control: "start"}
    m.top = {menu: invalid, item: {lineup: []}, hasFocus: function() as boolean : return true : end function, setFocus: sub(v as boolean) : end sub}
    m.miniGuide = {visible: false, active: false, lineup: invalid, current: ""}
    m.liveChannel = {id: "ch1"}
    m.ended = false
    m.failed = false
    m.finished = {visible: false}
    openSheet({title: "Playback options", rows: []})
    check("openSheet hides controls and stops hide timer", m.controls.visible = false and m.hide.control = "stop" and m.sheetOpen = true)
    raise()
    check("raise() keeps controls hidden while a side sheet is open", m.controls.visible = false)
    m.sheetOpen = false
    m.controls.visible = true
    openMiniGuide()
    check("openMiniGuide hides controls and shows miniGuide", m.controls.visible = false and m.miniGuide.visible = true and m.miniGuide.active = true)
    raise()
    check("raise() keeps controls hidden while miniGuide is open", m.controls.visible = false)

    ' P1 #5b: matchAudioTrack handles omitted codecs and reordered HLS tracks
    versionAudio = [
        {id: "a1", language: "en", codec: "truehd", channels: 8},
        {id: "a2", language: "en", codec: "ac3", channels: 6},
        {id: "a3", language: "fr", codec: "aac", channels: 2}
    ]
    rokuTracks = [
        {Track: "1", Language: "eng", Format: "ac3", Channels: 6},
        {Track: "2", Language: "fra", Format: "aac", Channels: 2}
    ]
    check("matchAudioTrack finds French track even when Roku omitted TrueHD track 0", matchAudioTrack(versionAudio[2], 2, versionAudio, rokuTracks) = "2")
    hlsTracks = [
        {Track: "eng_comm", Language: "en", Name: "Director Commentary"},
        {Track: "eng_main", Language: "en", Name: "Main Audio"}
    ]
    hlsVersion = [
        {id: "v0", language: "en", title: "Main Audio"},
        {id: "v1", language: "en", title: "Director Commentary"}
    ]
    check("matchAudioTrack matches reordered HLS track by title", matchAudioTrack(hlsVersion[1], 1, hlsVersion, hlsTracks) = "eng_comm")
    check("matchAudioTrack matches exact Track id directly", matchAudioTrack({id: "eng_main"}, 0, hlsVersion, hlsTracks) = "eng_main")

    ' P1 #5a: sessionLeaseOutcome handles 403, 410, 404, and state="ended" cleanly
    oEndedLive = sessionLeaseOutcome({ok: true, status: 200, data: {state: "ended", end: {message: "Tuner busy"}}}, true)
    check("state=ended with end.message fails with server message", oEndedLive.action = "fail" and oEndedLive.message = "Tuner busy")
    oEndedNoMsg = sessionLeaseOutcome({ok: true, status: 200, data: {state: "ended"}}, false)
    check("state=ended without end object fails cleanly", oEndedNoMsg.action = "fail" and oEndedNoMsg.message <> "")
    o403 = sessionLeaseOutcome({ok: false, status: 403, error: {message: "Outside viewing hours."}}, false)
    check("403 fails with server error message", o403.action = "fail" and o403.message = "Outside viewing hours.")
    o410 = sessionLeaseOutcome({ok: false, status: 410, error: {message: "Stopped from another device."}}, true)
    check("410 fails with server error message", o410.action = "fail" and o410.message = "Stopped from another device.")
    o404 = sessionLeaseOutcome({ok: false, status: 404, error: {}}, false)
    check("404 requests clean session restart", o404.action = "restart")

    ' A3 P2-1: Out-of-order onChanged, onSeekAnswer, onSession, onAdvanced/onWindow are fenced
    m.sent = []
    m._seq = {}
    m.ended = false
    m.failed = false
    m.sheetOpen = true
    m.miniGuide = {visible: false}
    m.report = {control: "stop", duration: 10}
    m.tick = {control: "stop"}
    m.hide = {control: "stop"}
    m.settle = {control: "stop"}
    m.again = {control: "stop", duration: 1}
    m.retry = {control: "stop"}
    m.wait = {visible: false}
    m.undo = {visible: false}
    m.prompt = {visible: false}
    m.upNext = {visible: false}
    m.finished = {visible: false}
    m.controls = {visible: false}
    m.notice = {visible: false, active: false}
    m.video = {subtitleTrack: "", audioTrack: "", state: "playing", position: 10.0, duration: 100.0, control: "play", seek: 0.0, content: invalid, errorCode: 0, errorMsg: "", availableAudioTracks: []}
    m.session = {id: "ses_1"}
    m.presentation = {url: "/s/v1.m3u8", mode: "transcode", audioTrackId: "a1"}
    m.options = {versions: [{id: "v1", audio: [{id: "a1"}, {id: "a2"}]}], qualities: [{mode: "fixed", id: "q1"}, {mode: "fixed", id: "q2"}]}
    m.top = {
        menu: invalid, item: {id: "item_1", kind: "movie", title: "Film 1", lineup: []}, startOver: false, together: false, closed: false,
        hasFocus: function() as boolean : return true : end function,
        setFocus: sub(v as boolean) : end sub,
        findNode: function(id as string) as dynamic
            if id = "waitText" or id = "waitTitle" or id = "title" or id = "code" or id = "sub" then return {text: "", width: 0, translation: [0, 0], boundingRect: function() as object : return {width: 10, height: 10} : end function}
            if id = "spin" or id = "count" or id = "sleep" or id = "follow" or id = "undoRun" then return {control: "stop"}
            return invalid
        end function
    }
    ' Two back-to-back quality picks -> seq 1 then seq 2; stale seq 1 arriving after seq 2 is dropped
    onMenuChosen({getData: function() as string : return "qua:0" : end function})
    onMenuChosen({getData: function() as string : return "qua:1" : end function})
    check("onMenuChosen assigns increasing change seqs", m.sent.count() = 2 and m.sent[0].ctx.seq = 1 and m.sent[1].ctx.seq = 2 and m.sent[1].ctx.sessionId = "ses_1")
    m.sheetOpen = true ' suppress raise() paint side effects in headless test
    onChanged(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode", audioTrackId: "a2"}}}, m.sent[1].ctx))
    onChanged(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode", audioTrackId: "a1"}}}, m.sent[0].ctx))
    check("stale onChanged seq 1 does not clobber newer seq 2 presentation", m.presentation.audioTrackId = "a2")

    ' Two back-to-back transcoded seeks -> stale target 600 arriving after 1200 is ignored
    m.sent = []
    seekTo(600.0)
    seekTo(1200.0)
    check("seekTo assigns increasing seek seqs", m.sent.count() = 2 and m.sent[0].ctx.seq = 1 and m.sent[1].ctx.seq = 2)
    onSeekAnswer(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode"}}}, m.sent[1].ctx))
    onSeekAnswer(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode"}}}, m.sent[0].ctx))
    check("stale onSeekAnswer does not snap video.seek back to earlier target", m.video.seek = 1200.0)

    ' Stale onSession after session switch / leave is ignored AND stops orphaned server session
    m.sent = []
    staleStartSeq = nextSeq("start")
    newerStartSeq = nextSeq("start")
    m.session = invalid
    onSession(ev({ok: true, status: 201, data: {id: "ses_orphan", presentation: {url: "/s/old.m3u8"}}}, {seq: staleStartSeq}))
    check("stale onSession does not adopt old session and sends DELETE to clean up orphan", m.session = invalid and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/playback/sessions/ses_orphan")

    ' Rapid double moveQueue: stale onAdvanced failure does not call leave(false) or clobber queue
    m.sent = []
    m.ended = false
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    moveQueue("next", invalid)
    moveQueue("next", invalid)
    check("double moveQueue stamps distinct queue seqs", m.sent.count() = 2 and m.sent[0].ctx.seq < m.sent[1].ctx.seq)
    onAdvanced(ev({ok: false, status: 500, data: invalid}, m.sent[0].ctx))
    check("stale onAdvanced error does not exit player", m.ended = false and m.queue.id = "q_1")

    ' A3 P1-7 Roku: Watch Together rapid title switch A -> B -> C while B is in flight
    m.sent = []
    m.ended = false
    m.failed = false
    m.f = {left: 80, top: 60, right: 1840}
    m.group = {
        phase: "live",
        ask: invalid,
        room: {
            queue: [{entryId: "e_B", itemId: "item_B", available: true}, {entryId: "e_C", itemId: "item_C", available: true}],
            clock: {entryId: "e_B", playing: true, positionMs: 0, at: 0},
            receivedAt: 0,
            inStepMs: 1500,
            jumpMs: 3000
        }
    }
    m.followed = "e_A"
    m.switchingEntryId = invalid
    follow()
    check("A -> B initiates switchTo(B)", m.sent.count() = 1 and m.sent[0].path = "/v1/items/item_B" and m.switchingEntryId = "e_B")
    ctxB = m.sent[0].ctx
    ' Before item_B responds, host switches B -> C!
    m.group.room.clock.entryId = "e_C"
    follow()
    check("rapid B -> C during in-flight B immediately switches to C instead of ignoring", m.sent.count() = 2 and m.sent[1].path = "/v1/items/item_C" and m.switchingEntryId = "e_C")
    ctxC = m.sent[1].ctx
    ' Stale B failure arrives after C started -> must NOT fail or overwrite C!
    onGroupItem(ev({ok: false, status: 500, data: invalid}, ctxB))
    check("stale B failure is ignored while switching to C", m.failed = false and m.switchingEntryId = "e_C")
    ' Now C succeeds -> adopts item_C and starts playback session
    m.queueAsked = true
    m.queue = invalid
    m.options = {versions: []}
    m.prefs = {}
    onGroupItem(ev({ok: true, status: 200, data: {id: "item_C", kind: "movie", title: "Movie C"}}, ctxC))
    check("C response adopts item_C, sets m.followed=e_C, and starts playback", m.top.item.id = "item_C" and m.followed = "e_C" and m.switchingEntryId = invalid and m.sent.count() >= 3 and m.sent[2].path = "/v1/playback/sessions")

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub

sub logApp(level as string, area as string, message as string)
end sub

function imageUrl(path as dynamic, w as integer, h as integer) as string
    return ""
end function

function UpTime(dummy as integer) as integer
    return 0
end function

function ev(data as object, ctx as dynamic) as object
    return {
        data: data, node: {ctx: ctx},
        getData: function() as object : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function
    }
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string) as object
    if m.sent <> invalid then m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, key: key})
    return {}
end function
