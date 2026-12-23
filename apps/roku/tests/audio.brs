' AudioScreen hardening tests:
' - audioStreamFormat never overwrites HLS and supports ogg/opus/aac
' - onProgress (403/410/404/ended), stop position fallback via m.lastPos, error UI + preserved startKey, remote seek keys

sub main()
    m.failed = 0
    m.passed = 0

    ' streamFormat selection
    check("HLS .m3u8 is never overwritten by container=flac", audioStreamFormat({url: "/stream/master.m3u8", container: "flac"}) = "hls")
    check("HLS .m3u8 is never overwritten by container=mp4", audioStreamFormat({url: "/stream/master.m3u8", container: "mp4"}) = "hls")
    check("non-direct mode resolves to hls", audioStreamFormat({url: "/stream/audio", mode: "transcode", container: "aac"}) = "hls")
    check("ogg container maps to ogg", audioStreamFormat({url: "/stream/a.ogg", mode: "direct", container: "ogg"}) = "ogg")
    check("opus container maps to ogg", audioStreamFormat({url: "/stream/a.opus", mode: "direct", container: "opus"}) = "ogg")
    check("raw aac container maps to aac", audioStreamFormat({url: "/stream/a.aac", mode: "direct", container: "aac"}) = "aac")
    check("m4a container maps to mp4", audioStreamFormat({url: "/stream/a.m4a", mode: "direct", container: "m4a"}) = "mp4")
    check("flac container maps to flac", audioStreamFormat({url: "/stream/a.flac", mode: "direct", container: "flac"}) = "flac")
    check("wav container maps to wav", audioStreamFormat({url: "/stream/a.wav", mode: "direct", container: "wav"}) = "wav")
    check("mp3 default maps to mp3", audioStreamFormat({url: "/stream/a.mp3", mode: "direct", container: "mp3"}) = "mp3")

    ' stopSession uses m.lastPos when m.audio.position drops to 0
    setupAudio()
    m.audio.position = 0.0
    m.lastPos = 142.5
    m.session = {id: "ses_1", progressToken: "pt_1"}
    m.playedMs = 30000
    m.clockRunning = false
    stopSession()
    check("stopSession sends m.lastPos when audio.position is 0", m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].body.positionMs = 142500 and m.sent[0].callback = "onStopped")

    ' onProgress handles 403, 410, 404, and state="ended"
    setupAudio()
    m.session = {id: "ses_2"}
    onProgress(ev({ok: false, status: 403, error: {message: "Viewing hours ended."}}, {id: "ses_2"}))
    check("onProgress 403 shows error UI with message and clears session", m.notice.visible = true and m.notice.body = "Viewing hours ended." and m.session = invalid)

    setupAudio()
    m.session = {id: "ses_3"}
    onProgress(ev({ok: true, status: 200, data: {state: "ended", end: {message: "Stopped elsewhere"}}}, {id: "ses_3"}))
    check("onProgress state=ended shows error UI", m.notice.visible = true and m.notice.body = "Stopped elsewhere" and m.session = invalid)

    setupAudio()
    m.session = {id: "ses_4"}
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    m.lastPos = 55.0
    onProgress(ev({ok: false, status: 404, error: {}}, {id: "ses_4"}))
    check("onProgress 404 restarts session at last known position", m.sent.count() = 1 and m.sent[0].path = "/v1/playback/sessions" and m.sent[0].body.startPositionMs = 55000)

    ' onSession failure shows error UI AND preserves m.startKey across Try again
    setupAudio()
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    m.ask = {item: {id: "tr_1", kind: "track"}}
    m.startKey = "idem-audio-1"
    onSession(ev({ok: false, status: 500, error: {message: "Server busy."}}, invalid))
    check("onSession error shows error UI, hides playerUi and ring, shows backdrop, and preserves m.startKey", m.notice.visible = true and m.playerUi.visible = false and m.noticeBack.visible = true and m.ring.visible = false and m.notice.body = "Server busy." and m.startKey = "idem-audio-1")
    onNotice({getData: function() as string : return "retry" : end function})
    check("Try again restores playerUi, hides noticeBack, and reuses the exact same Idempotency-Key", m.notice.visible = false and m.playerUi.visible = true and m.noticeBack.visible = false and m.sent.count() = 1 and m.sent[0].key = "idem-audio-1")

    ' Remote rewind / fastforward keys seek cleanly
    setupAudio()
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    m.session = {id: "ses_5"}
    m.ask = {item: {id: "bk_1", kind: "audiobook"}}
    m.item = {id: "bk_1", durationMs: 3600000}
    m.audio.position = 100.0
    m.audio.duration = 3600.0
    m.lastPos = 100.0
    onKeyEvent("fastforward", true)
    check("fastforward seeks audiobook forward 30s", m.audio.seek = 130.0)
    m.audio.position = 130.0
    onKeyEvent("rewind", true)
    check("rewind seeks audiobook back 15s", m.audio.seek = 115.0)

    ' Stale onSession is ignored and cleans up orphaned server session
    setupAudio()
    m._seq = {}
    m.queue = {id: "q_2", current: {entryId: "e_2"}}
    staleSesSeq = nextSeq("session")
    curSesSeq = nextSeq("session")
    onSession(ev({ok: true, status: 201, data: {id: "ses_old", presentation: {url: "/a/old.mp3"}}}, {seq: staleSesSeq, queueId: "q_2"}))
    check("stale AudioScreen onSession drops old session and sends DELETE", m.session = invalid and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/playback/sessions/ses_old")

    ' Stale onAdvanced does not call leave or overwrite current queue
    setupAudio()
    m._seq = {}
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    advance("next")
    advance("next")
    check("double advance stamps distinct advance seqs", m.sent.count() = 2 and m.sent[0].ctx.seq < m.sent[1].ctx.seq)
    onAdvanced(ev({ok: false, status: 500, data: invalid}, m.sent[0].ctx))
    check("stale onAdvanced error does not leave or clear queue", m.top.closed = false and m.queue <> invalid and m.queue.id = "q_1")

    ' OnCommitted retries transient error once, then falls back to advance("next") instead of desyncing
    setupAudio()
    m._seq = {}
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    m.session = {id: "ses_t1", progressToken: "pt_1"}
    m.index = 0
    m.audio.contentIndex = 1
    m.prepared = {token: "tok_next"}
    onIndex()
    check("onIndex sends commit-next with queueId/seq/token ctx", m.sent.count() = 1 and m.sent[0].path = "/v1/queues/q_1/commit-next" and m.sent[0].ctx.token = "tok_next" and m.sent[0].ctx.retried = false)
    ' First commit-next fails with 500 -> retries once
    onCommitted(ev({ok: false, status: 500, data: invalid}, m.sent[0].ctx))
    check("transient commit-next failure retries once with same token", m.sent.count() = 2 and m.sent[1].path = "/v1/queues/q_1/commit-next" and m.sent[1].ctx.retried = true)
    ' Retry also fails -> stops old session and advances queue cleanly so m.session never stays stuck on Track 1
    onCommitted(ev({ok: false, status: 500, data: invalid}, m.sent[1].ctx))
    check("repeated commit-next failure stops old session and falls back to advance(next)", m.session = invalid and m.sent.count() = 4 and m.sent[2].method = "DELETE" and m.sent[3].path = "/v1/queues/q_1/advance")

    ' Stale onCommitted for old queueId is ignored and deletes orphaned committed session
    setupAudio()
    m._seq = {}
    m.queue = {id: "q_new", current: {entryId: "e_new"}}
    m.session = {id: "ses_new"}
    onCommitted(ev({ok: true, status: 200, data: {session: {id: "ses_stale"}, queue: {id: "q_old"}}}, {queueId: "q_old", seq: 1}))
    check("stale onCommitted preserves current queue/session and deletes orphaned session", m.queue.id = "q_new" and m.session.id = "ses_new" and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/playback/sessions/ses_stale")

    ' FitAudioTitle steps down font size when a single word would break mid-word
    m._fonts = invalid
    m.global = invalid
    titleLbl = {
        text: "", width: 0, wrap: false, maxLines: 1, lineSpacing: 0, color: "", font: invalid,
        boundingRect: function() as object
            sz = 96
            if m.font <> invalid and m.font.size <> invalid then sz = m.font.size
            return {width: int(len(m.text) * sz * 0.52), height: int(sz * 1.25)}
        end function
    }
    fitAudioTitle(titleLbl, "Calibration Prelude", 500)
    check("fitAudioTitle steps down from 96px display so Calibration never wraps mid-word", titleLbl.font.size < 96 and titleLbl.text = "Calibration Prelude" and titleLbl.width = 500 and titleLbl.wrap = true)
    fitAudioTitle(titleLbl, "Dune", 500)
    check("fitAudioTitle keeps 96px display for short titles", titleLbl.font.size = 96)

    ' AudioScreen onProgress 410 fetches session end reason and surfaces owner stop message
    setupAudio()
    m.session = {id: "ses_audio_stop"}
    onProgress(ev({ok: false, status: 410, error: {code: "session_ended", message: "This playback has ended."}}, {id: "ses_audio_stop"}))
    check("AudioScreen onProgress 410 fetches GET /v1/playback/sessions/{id} for owner stop message", m.sent.count() = 1 and m.sent[0].path = "/v1/playback/sessions/ses_audio_stop" and m.sent[0].callback = "onSessionEndedRead")
    onSessionEndedRead(ev({ok: true, status: 200, data: {state: "ended", end: {reason: "terminated", message: "Owner stopped music"}}}, m.sent[0].ctx))
    check("AudioScreen onSessionEndedRead shows Playback stopped with owner message", m.notice.visible = true and m.notice.title = "Playback stopped" and m.notice.body = "Owner stopped music" and m.session = invalid)

    ' A lost connection is tried again on the same song, with longer waits; the queue does not move
    setupAudio()
    m.queue = {id: "q_1", current: {entryId: "e_1"}, nextEntryId: "e_2"}
    m.item = {id: "tr_1", kind: "track", title: "Song"}
    m.ask = {item: m.item}
    m.session = {id: "ses_1"}
    m.audio.state = "error"
    m.audio.errorCode = -1
    m.audio.position = 0.0
    m.lastPos = 42.0
    m.duration = 200.0
    onState()
    check("a lost connection waits a second before the same song", countTo("/advance") = 0 and m.againTimer.control = "start" and m.againTimer.duration = 1 and m.notice.visible = false and m.resumeAtMs = 42000)
    m.sent = []
    onAgain()
    check("and starts it where it was", m.sent.count() = 1 and m.sent[0].path = "/v1/playback/sessions" and m.sent[0].body.queue.entryId = "e_1" and m.sent[0].body.startPositionMs = 42000)
    heldKey = m.sent[0].key
    onSession(ev({ok: false, status: 0, error: {message: "No answer."}}, m.sent[0].ctx))
    check("a start that was never answered is asked again under its own key", m.againTimer.duration = 2 and m.startKey = heldKey and m.notice.visible = false)
    onAgain()
    onSession(ev({ok: false, status: 503, error: {message: "Busy."}}, m.sent[m.sent.count() - 1].ctx))
    onAgain()
    onSession(ev({ok: false, status: 503, error: {message: "Busy."}}, m.sent[m.sent.count() - 1].ctx))
    check("after three tries the page says so, still on the same song", m.notice.visible = true and countTo("/advance") = 0 and m.queue.current.entryId = "e_1")

    ' A song that itself cannot be played is passed over
    setupAudio()
    m.queue = {id: "q_1", current: {entryId: "e_1"}, nextEntryId: "e_2"}
    m.item = {id: "tr_1", kind: "track", title: "Song"}
    m.ask = {item: m.item}
    m.session = {id: "ses_1"}
    m.audio.state = "error"
    m.audio.errorCode = -5
    onState()
    check("a song this TV cannot play moves the queue on", countTo("/advance") = 1)

    ' The server did not move the queue: the page says so and Try again asks for the same move
    move = m.sent[m.sent.count() - 1]
    onAdvanced(ev({ok: false, status: 503, error: {code: "busy", message: "Busy."}}, move.ctx))
    check("a failed move keeps the queue and says so", m.queue <> invalid and m.queue.id = "q_1" and m.notice.visible = true and m.top.closed = false)
    m.sent = []
    onNotice({getData: function() as string : return "retry" : end function})
    check("Try again asks for the same move", m.sent.count() = 1 and m.sent[0].path = "/v1/queues/q_1/advance" and m.sent[0].body.reason = move.body.reason)

    ' A video starts while the music is still being made ready: no answer or timer starts it over the video
    setupAudio()
    m.item = {id: "tr_1", kind: "track", title: "Song"}
    m.ask = {item: m.item}
    createQueue()
    asked = m.sent[0]
    park()
    check("music whose queue is still on its way is set aside", m.parked = true)
    m.sent = []
    onQueue(ev({ok: true, status: 201, data: {queue: {id: "q_2", current: {entryId: "e_1"}}, window: []}}, asked.ctx))
    check("its queue arriving starts nothing", countTo("/v1/playback/sessions") = 0 and m.queue.id = "q_2")
    onAgain()
    check("nor does a wait that ends", countTo("/v1/playback/sessions") = 0)
    unpark(m.parkedAt)
    check("Play brings it back from where it was asked to start", countTo("/v1/playback/sessions") = 1 and m.sent[m.sent.count() - 1].body.startPositionMs = invalid)

    ' Focus on the action row lights that row alone, never the Up next row as well
    setupAudio()
    m.showLyrics = false
    m.f.nextHeight = 800
    m.rows = {translation: [0, 0]}
    m.rowYs = [0, 88]
    m.scroll = 0
    m.row = 0
    m.trackRows = [{on: false}, {on: false}]
    m.focus = -2
    paintRows()
    check("no Up next row is lit while the action row has focus", not m.trackRows[0].on and not m.trackRows[1].on)
    m.focus = -1
    paintRows()
    check("the Up next row in focus is", m.trackRows[0].on and not m.trackRows[1].on)
    m.lyrics = invalid
    m.lyricsReady = invalid
    paintActions()
    check("Lyrics cannot be reached for a song without any", m.actions.buttons[0].disabled = true)
    m.lyrics = {lines: []}
    paintActions()
    check("and can once the song has them", m.actions.buttons[0].disabled = false)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function countTo(part as string) as integer
    count = 0
    for each req in m.sent
        if instr(1, req.path, part) > 0 then count = count + 1
    end for
    return count
end function

sub setupAudio()
    m.sent = []
    m.notice = {visible: false, active: false, icon: "", title: "", body: "", buttons: []}
    m.audio = {state: "playing", position: 0.0, duration: 200.0, control: "play", seek: 0.0}
    m.reportTimer = {control: "stop", duration: 10}
    m.againTimer = {control: "stop", duration: 1}
    m.played = {width: 0}
    m.atLabel = {text: ""}
    m.lengthLabel = {text: ""}
    m.transport = {setFocus: sub(v as boolean) : end sub}
    m.actions = {visible: false, active: false}
    m.playerUi = {visible: true}
    m.noticeBack = {visible: false}
    m.ring = {visible: true}
    m.f = {titleWidth: 500}
    m.top = {
        visible: true, closed: false, now: {},
        findNode: function(id as string) as dynamic
            if id = "report" then return m.reportTimer
            if id = "again" then return m.againTimer
            if id = "at" then return m.atLabel
            if id = "length" then return m.lengthLabel
            if id = "transport" then return m.transport
            if id = "playerUi" then return m.playerUi
            if id = "noticeBack" then return m.noticeBack
            if id = "art" or id = "from" or id = "fromIcon" then return {uri: "", text: "", visible: false}
            return invalid
        end function,
        reportTimer: m.reportTimer, againTimer: m.againTimer, atLabel: m.atLabel, lengthLabel: m.lengthLabel, transport: m.transport,
        playerUi: m.playerUi, noticeBack: m.noticeBack
    }
    m.chapters = []
    m.upNext = []
    m.focus = 2
    m.spots = []
    for each kind in ["shuffle", "previous", "play", "next", "repeat"]
        m.spots.push({kind: kind, x: 0, y: 0, size: 100, icon: {uri: "", opacity: 1, blendColor: ""}, plate: {opacity: 1, blendColor: ""}, mark: {text: "", color: ""}})
    end for
    m.lastPos = 0.0
    m.restarts = 0
    m.consecutiveErrors = 0
    m.netRetries = 0
    m.retriedAt = 0.0
    m.failedAdvance = invalid
    m.queueWanted = false
    m.parkedFresh = false
    m.parked = false
    m.playedMs = 0
    m.clockRunning = false
    m.session = invalid
    m.queue = invalid
    m.ask = invalid
    m.item = invalid
    m.startKey = invalid
    m.queueKey = invalid
    m.initialStartOver = false
    m.initialStartAtMs = invalid
    m.resumeAtMs = invalid
end sub

function ev(data as object, ctx as dynamic) as object
    return {
        data: data, node: {ctx: ctx},
        getData: function() as object : return m.data : end function,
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

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, key: key})
    return {}
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    return ""
end function

function ambientUrl(path as dynamic) as string
    return ""
end function

function cardMenuChosen(which as string) as boolean
    return false
end function
