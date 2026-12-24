' Unit tests for Companion Fling / Remote Control Receiver on Roku:
'   - Pure rules (source/Receiver.brs): request parsing, trusted sender storage, command freshness, SSE/chunked parser
'   - ReceiverHost (components/ReceiverHost.brs): registration, renewal, 409 play_from_other_devices_off,
'     clean deregistration on sign-out / toggle off, trusted auto-accept, untrusted prompt Allow / Always allow / Decline,
'     play request reporting playing & failed, control requests, remote command dispatch & deduplication.
'   - ReceiverPrompt (components/kit/ReceiverPrompt.brs): copy, 3-button layout, Allow / Always allow / Decline & Back key.

sub main()
    m._passed = 0
    m._failed = 0
    m.store = {}
    m.sent = []
    m.timers = {}

    testPureRules()
    testSseParser()
    testHostLifecycle()
    testHostRequestsAndTrust()
    testHostRemoteCommands()
    testPromptComponent()

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

sub testPureRules()
    ' Request parsing: play request with all fields + subtitleTrackId "" (explicit off) vs omitted
    reqOff = parseReceiverRequest({
        id: "rcq_1", receiverId: "dev_tv", kind: "play", state: "asking",
        from: {deviceId: "dev_phone", deviceName: "Living Room Phone", signInId: "si_phone"},
        play: {itemId: "mv_1", positionMs: 42000, audioTrackId: "aud_en", subtitleTrackId: "", queueId: "q_9"},
        createdAt: "2026-12-23T22:00:00Z", expiresAt: "2026-12-23T22:02:00Z"
    })
    check("parseReceiverRequest parses play fields and explicit empty subtitleTrackId as off", reqOff <> invalid and reqOff.id = "rcq_1" and reqOff.play.itemId = "mv_1" and reqOff.play.positionMs = 42000 and reqOff.play.audioTrackId = "aud_en" and reqOff.play.hasSubtitlePick = true and reqOff.play.subtitleTrackId = "" and reqOff.play.queueId = "q_9")

    reqDefaultSub = parseReceiverRequest({
        id: "rcq_2", kind: "play", state: "allowed",
        from: {deviceId: "dev_tab", deviceName: "Tablet", signInId: "si_tab"},
        play: {itemId: "ep_2", positionMs: 0, audioStreamId: "aud_jp", subtitleStreamId: "sub_en"}
    })
    check("parseReceiverRequest accepts streamId aliases and tracks subtitle pick", reqDefaultSub <> invalid and reqDefaultSub.play.audioTrackId = "aud_jp" and reqDefaultSub.play.hasSubtitlePick = true and reqDefaultSub.play.subtitleTrackId = "sub_en")

    reqOmittedSub = parseReceiverRequest({
        id: "rcq_3", kind: "play", state: "asking",
        from: {deviceId: "dev_tab", deviceName: "Tablet", signInId: "si_tab"},
        play: {itemId: "ep_3", positionMs: 1000}
    })
    check("parseReceiverRequest leaves hasSubtitlePick false when subtitle field is omitted", reqOmittedSub <> invalid and reqOmittedSub.play.hasSubtitlePick = false)
    check("parseReceiverRequest rejects invalid kind or state", parseReceiverRequest({id: "x", kind: "unknown", state: "asking"}) = invalid and parseReceiverRequest({id: "x", kind: "play", state: "bogus"}) = invalid)

    ' Renew clamping and backoff
    check("clampRenewEverySeconds clamps low, high, and default values", clampRenewEverySeconds(1000) = 5 and clampRenewEverySeconds(60000) = 60 and clampRenewEverySeconds(300000) = 120 and clampRenewEverySeconds(invalid) = 60)
    check("receiverBackoffSeconds scales 4, 8, 16, 32, 60 and caps at 60", receiverBackoffSeconds(1) = 4 and receiverBackoffSeconds(2) = 8 and receiverBackoffSeconds(3) = 16 and receiverBackoffSeconds(4) = 32 and receiverBackoffSeconds(5) = 60 and receiverBackoffSeconds(9) = 60)

    ' Allowed sender storage helpers
    list = withAllowedSender([], {signInId: "si_1", deviceId: "d_1", deviceName: "Phone"})
    check("isAllowedSender matches remembered signInId and rejects different signInId", isAllowedSender(list, {signInId: "si_1", deviceId: "d_1"}) = true and isAllowedSender(list, {signInId: "si_2", deviceId: "d_1"}) = false)
    list2 = withoutAllowedSender(list, "si_1")
    check("withoutAllowedSender removes trusted sender cleanly", list2.count() = 0 and isAllowedSender(list2, {signInId: "si_1", deviceId: "d_1"}) = false)

    ' Remote command parsing, dedup, staleness, and ended detection
    nowDt = createObject("roDateTime")
    nowSec = nowDt.asSeconds()
    freshCmd = parseRemoteCommand({
        id: "pbs_1", state: "playing",
        command: {id: "cmd_1", state: "paused", seekMs: 15500, skip: "next", audioTrackId: "a2", subtitleTrackId: "", at: nowDt.toISOString()}
    }, "pbs_1", "", nowSec)
    check("parseRemoteCommand extracts fresh command fields", freshCmd <> invalid and freshCmd.kind = "command" and freshCmd.id = "cmd_1" and freshCmd.state = "paused" and freshCmd.seekMs = 15500 and freshCmd.skip = "next" and freshCmd.audioTrackId = "a2" and freshCmd.hasSubtitlePick = true and freshCmd.subtitleTrackId = "")
    check("parseRemoteCommand ignores duplicate command id", parseRemoteCommand({id: "pbs_1", state: "playing", command: {id: "cmd_1", state: "paused"}}, "pbs_1", "cmd_1", nowSec) = invalid)
    check("parseRemoteCommand ignores mismatched session id", parseRemoteCommand({id: "pbs_other", state: "playing", command: {id: "cmd_2", state: "paused"}}, "pbs_1", "", nowSec) = invalid)

    staleDt = createObject("roDateTime")
    staleDt.fromSeconds(nowSec - 30)
    check("parseRemoteCommand ignores commands older than 15 seconds", parseRemoteCommand({id: "pbs_1", state: "playing", command: {id: "cmd_old", state: "paused", at: staleDt.toISOString()}}, "pbs_1", "", nowSec) = invalid)

    endedCmd = parseRemoteCommand({id: "pbs_1", state: "ended", end: {reason: "stopped_elsewhere"}}, "pbs_1", "", nowSec)
    check("parseRemoteCommand translates ended session into ended signal", endedCmd <> invalid and endedCmd.kind = "ended" and endedCmd.reason = "stopped_elsewhere")
end sub

sub testSseParser()
    o1 = parseHttpOrigin("http://192.168.1.50:32500/portico/")
    check("parseHttpOrigin parses http host, port, and basePath", o1 <> invalid and o1.host = "192.168.1.50" and o1.port = 32500 and o1.basePath = "/portico")
    o2 = parseHttpOrigin("http://media.local")
    check("parseHttpOrigin defaults port 80 for http", o2 <> invalid and o2.host = "media.local" and o2.port = 80)
    o3 = parseHttpOrigin("http://[::1]:8080")
    check("parseHttpOrigin parses IPv6 literal", o3 <> invalid and o3.host = "::1" and o3.port = 8080)
    check("parseHttpOrigin returns invalid for https origins", parseHttpOrigin("https://media.example.com") = invalid)

    ' Chunked HTTP SSE stream split across multiple reads
    p = sseParserNew()
    crlf = chr(13) + chr(10)
    hdr = "HTTP/1.1 200 OK" + crlf + "Content-Type: text/event-stream" + crlf + "Transfer-Encoding: chunked" + crlf + crlf
    r0 = sseParserFeed(p, left(hdr, 24))
    check("sseParserFeed waits for complete headers", r0.headersDone = false and r0.events.count() = 0)
    chunk1Body = ": connected" + chr(10) + chr(10) + "id: 10.1" + chr(10) + "event: ready" + chr(10) + "data: {}" + chr(10) + chr(10)
    chunk1 = hexOf(len(chunk1Body)) + crlf + chunk1Body + crlf
    r1 = sseParserFeed(p, mid(hdr, 25) + chunk1)
    check("sseParserFeed parses chunked ready event and heartbeat", r1.headersDone = true and r1.status = 200 and r1.heartbeat = true and r1.events.count() = 1 and r1.events[0].event = "ready" and r1.events[0].id = "10.1")

    chunk2Body = "id: 10.2" + chr(10) + "event: change" + chr(10) + "data: {""topic"":""receiver"",""op"":""updated"",""id"":""rcq_7""}" + chr(10) + chr(10)
    chunk2 = hexOf(len(chunk2Body)) + crlf + chunk2Body + crlf
    r2a = sseParserFeed(p, left(chunk2, 20))
    r2b = sseParserFeed(p, mid(chunk2, 21))
    check("sseParserFeed reassembles split chunked change event", r2a.events.count() = 0 and r2b.events.count() = 1 and r2b.events[0].event = "change" and r2b.events[0].json.topic = "receiver" and r2b.events[0].json.id = "rcq_7")

    ' Non-200 HTTP response closes cleanly with error
    p401 = sseParserNew()
    r401 = sseParserFeed(p401, "HTTP/1.1 401 Unauthorized" + crlf + "Content-Length: 0" + crlf + crlf)
    check("sseParserFeed flags 401 status as done with error", r401.done = true and r401.status = 401)
end sub

function hexOf(n as integer) as string
    digits = "0123456789abcdef"
    if n = 0 then return "0"
    out = ""
    v = n
    while v > 0
        out = mid(digits, (v mod 16) + 1, 1) + out
        v = int(v / 16)
    end while
    return out
end function

sub setupHost()
    m.store = {}
    m.sent = []
    m.timers = {
        renewTimer: mkTimer("renewTimer"),
        pollTimer: mkTimer("pollTimer"),
        startTimeoutTimer: mkTimer("startTimeoutTimer")
    }
    m.top = {
        config: invalid, eventsConnected: false, serverEvent: invalid, playerState: invalid,
        promptAnswer: invalid, failedRequest: "", forgetSender: "",
        phase: "off", asking: {}, playRequest: invalid, remoteCommand: invalid,
        timers: m.timers,
        findNode: function(id as string) as dynamic
            return m.timers[id]
        end function
    }
    init()
end sub

sub testHostLifecycle()
    setupHost()

    ' 1. Enable -> PUT /v1/receivers/current
    m.top.config = {active: true, enabled: true, serverKey: "srv_1"}
    onConfig()
    check("enabling ReceiverHost registers via PUT /v1/receivers/current", m.top.phase = "opening" and m.sent.count() = 1 and m.sent[0].method = "PUT" and m.sent[0].path = "/v1/receivers/current")

    ' 2. Registration reply sets renew timer from renewEveryMs and reads requests
    regCtx = m.sent[0].ctx
    m.sent = []
    onRegistered(ev({ok: true, status: 200, data: {id: "dev_tv", renewEveryMs: 45000}}, regCtx))
    check("registration reply sets phase=waiting, renewTimer=45s, and fetches pending requests", m.top.phase = "waiting" and m.timers.renewTimer.duration = 45 and m.timers.renewTimer.control = "start" and m.sent.count() = 1 and m.sent[0].path = "/v1/receivers/current/requests")
    ' Finish requests read
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[0].ctx))

    ' 3. Renewal timer fires PUT /v1/receivers/current again
    m.sent = []
    onRenewTimer()
    check("renewTimer renews receiver registration via PUT /v1/receivers/current", m.sent.count() = 1 and m.sent[0].method = "PUT" and m.sent[0].path = "/v1/receivers/current")
    onRegistered(ev({ok: true, status: 200, data: {id: "dev_tv", renewEveryMs: 60000}}, m.sent[0].ctx))
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[1].ctx))

    ' 4. SSE connected switches pollTimer to quiet 30s safety sweep and runs catch-up readRequests
    m.sent = []
    m.top.eventsConnected = true
    onEventsConnected()
    check("SSE connected relaxes pollTimer to 30s and triggers catch-up request read", m.timers.pollTimer.duration = 30 and m.timers.pollTimer.control = "start" and m.sent.count() = 1 and m.sent[0].path = "/v1/receivers/current/requests")
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[0].ctx))
    m.sent = []
    m.top.serverEvent = {kind: "resync", topic: "", op: "", id: ""}
    onServerEvent()
    check("SSE resync triggers immediate re-registration", m.sent.count() = 1 and m.sent[0].method = "PUT" and m.sent[0].path = "/v1/receivers/current")
    onRegistered(ev({ok: true, status: 200, data: {id: "dev_tv", renewEveryMs: 60000}}, m.sent[0].ctx))
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[1].ctx))

    ' 5. Toggle off sends DELETE /v1/receivers/current and stops timers
    m.sent = []
    m.top.config = {active: true, enabled: false, serverKey: "srv_1"}
    onConfig()
    check("disabling playFromOtherDevices sends DELETE /v1/receivers/current and stops timers", m.top.phase = "off" and m.timers.renewTimer.control = "stop" and m.timers.pollTimer.control = "stop" and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/receivers/current")

    ' 6. 409 play_from_other_devices_off stops cleanly with no retry loop
    m.sent = []
    m.top.config = {active: true, enabled: true, serverKey: "srv_1"}
    onConfig()
    ctx409 = m.sent[0].ctx
    m.sent = []
    onRegistered(ev({ok: false, status: 409, error: {code: "play_from_other_devices_off", message: "Off"}}, ctx409))
    check("409 play_from_other_devices_off enters turned-off state with all timers stopped and no retry", m.top.phase = "turned-off" and m.timers.renewTimer.control = "stop" and m.timers.pollTimer.control = "stop" and m.sent.count() = 0)

    ' 7. Transient failure backs off cleanly and recovers
    setupHost()
    m.top.config = {active: true, enabled: true, serverKey: "srv_1"}
    onConfig()
    onRegistered(ev({ok: false, status: 503, error: {code: "unavailable"}}, m.sent[0].ctx))
    check("transient registration failure sets phase=error and backs off 4s", m.top.phase = "error" and m.timers.renewTimer.duration = 4 and m.timers.renewTimer.control = "start")

    ' 8. Sign-out with deregister=true sends DELETE /v1/receivers/current
    setupHost()
    m.top.config = {active: true, enabled: true, serverKey: "srv_1"}
    onConfig()
    onRegistered(ev({ok: true, status: 200, data: {id: "dev_tv", renewEveryMs: 60000}}, m.sent[0].ctx))
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[1].ctx))
    m.sent = []
    m.top.config = {active: false, enabled: true, serverKey: "srv_1", deregister: true}
    onConfig()
    check("sign-out deregisters receiver via DELETE /v1/receivers/current", m.top.phase = "off" and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/receivers/current")
end sub

sub testHostRequestsAndTrust()
    setupHost()
    m.top.config = {active: true, enabled: true, serverKey: "srv_home"}
    onConfig()
    onRegistered(ev({ok: true, status: 200, data: {id: "dev_tv", renewEveryMs: 60000}}, m.sent[0].ctx))
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[1].ctx))

    ' 1. Untrusted play request -> shows asking prompt; Decline sends declined and does not save trust
    m.sent = []
    m.top.serverEvent = {kind: "change", topic: "receiver", op: "updated", id: "rcq_dec"}
    onServerEvent()
    check("SSE receiver event triggers GET /v1/receivers/current/requests", m.sent.count() = 1 and m.sent[0].path = "/v1/receivers/current/requests")
    onRequests(ev({ok: true, status: 200, data: {items: [{
        id: "rcq_dec", kind: "play", state: "asking",
        from: {deviceId: "d_guest", deviceName: "Guest Phone", signInId: "si_guest"},
        play: {itemId: "mv_10", positionMs: 12000}
    }]}}, m.sent[0].ctx))
    check("untrusted play request publishes asking without starting playback", m.top.asking.id = "rcq_dec" and m.top.playRequest = invalid)

    m.sent = []
    m.top.promptAnswer = {requestId: "rcq_dec", decision: "decline"}
    onPromptAnswer()
    check("declining untrusted request sends PATCH declined and clears asking", m.top.asking.count() = 0 and m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].path = "/v1/receivers/current/requests/rcq_dec" and m.sent[0].body.answer = "declined" and loadAllowedSenders(storeRead(receiverAllowedKey("srv_home"))).count() = 0)

    ' 2. Untrusted play request -> Always allow persists sender, sends allowed, launches playback, reports playing
    m.sent = []
    readRequests()
    onRequests(ev({ok: true, status: 200, data: {items: [{
        id: "rcq_play1", kind: "play", state: "asking",
        from: {deviceId: "d_phone", deviceName: "My Phone", signInId: "si_phone"},
        play: {itemId: "mv_42", positionMs: 95000, audioTrackId: "aud_2", subtitleTrackId: "sub_3", queueId: "q_7"}
    }]}}, m.sent[0].ctx))
    check("untrusted sender prompts before play", m.top.asking.id = "rcq_play1")

    m.sent = []
    m.top.promptAnswer = {requestId: "rcq_play1", decision: "always"}
    onPromptAnswer()
    check("Always allow persists sender and PATCHes allowed", loadAllowedSenders(storeRead(receiverAllowedKey("srv_home"))).count() = 1 and m.sent.count() = 1 and m.sent[0].body.answer = "allowed")

    ' Server accepts allowed -> ReceiverHost emits playRequest and enters starting phase
    allowCtx = m.sent[0].ctx
    m.sent = []
    onAllowedAnswer(ev({ok: true, status: 200, data: {id: "rcq_play1", state: "allowed"}}, allowCtx))
    check("accepted play request emits playRequest with position, tracks, queueId, and requestId", m.top.phase = "starting" and m.top.playRequest <> invalid and m.top.playRequest.requestId = "rcq_play1" and m.top.playRequest.itemId = "mv_42" and m.top.playRequest.positionMs = 95000 and m.top.playRequest.audioTrackId = "aud_2" and m.top.playRequest.subtitleTrackId = "sub_3" and m.top.playRequest.queueId = "q_7")

    ' Player enters playing state -> ReceiverHost reports playing with sessionId
    m.sent = []
    m.top.playerState = {sessionId: "pbs_tv_1", itemId: "mv_42", state: "playing", failed: false, requestId: "rcq_play1"}
    onPlayerState()
    check("player entering playing reports PATCH playing with sessionId", m.top.phase = "waiting" and m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].path = "/v1/receivers/current/requests/rcq_play1" and m.sent[0].body.answer = "playing" and m.sent[0].body.sessionId = "pbs_tv_1")

    ' 3. Trusted sender auto-accepts play request and reports failed when playback fails
    m.top.playRequest = invalid
    m.sent = []
    readRequests()
    onRequests(ev({ok: true, status: 200, data: {items: [{
        id: "rcq_play2", kind: "play", state: "asking",
        from: {deviceId: "d_phone", deviceName: "My Phone", signInId: "si_phone"},
        play: {itemId: "mv_bad", positionMs: 0}
    }]}}, m.sent[0].ctx))
    check("remembered sender auto-accepts without showing prompt", m.top.asking.count() = 0 and m.sent.count() = 2 and m.sent[1].method = "PATCH" and m.sent[1].body.answer = "allowed")
    allowCtx2 = m.sent[1].ctx
    m.sent = []
    onAllowedAnswer(ev({ok: true, status: 200, data: {id: "rcq_play2", state: "allowed"}}, allowCtx2))
    check("trusted play request emits playRequest", m.top.playRequest <> invalid and m.top.playRequest.itemId = "mv_bad")
    m.sent = []
    m.top.playerState = {sessionId: "", itemId: "mv_bad", state: "failed", failed: true, requestId: "rcq_play2"}
    onPlayerState()
    check("failed playback reports PATCH failed", m.top.phase = "waiting" and m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].path = "/v1/receivers/current/requests/rcq_play2" and m.sent[0].body.answer = "failed")

    ' 4. Control request from trusted sender auto-accepts and never launches playRequest
    m.top.playRequest = invalid
    m.sent = []
    readRequests()
    onRequests(ev({ok: true, status: 200, data: {items: [{
        id: "rcq_ctrl1", kind: "control", state: "asking",
        from: {deviceId: "d_phone", deviceName: "My Phone", signInId: "si_phone"}
    }]}}, m.sent[0].ctx))
    check("trusted control request sends PATCH allowed without prompting", m.top.asking.count() = 0 and m.sent.count() = 2 and m.sent[1].method = "PATCH" and m.sent[1].path = "/v1/receivers/current/requests/rcq_ctrl1" and m.sent[1].body.answer = "allowed")
    onAllowedAnswer(ev({ok: true, status: 200, data: {id: "rcq_ctrl1", state: "allowed"}}, m.sent[1].ctx))
    check("control request does not emit playRequest", m.top.playRequest = invalid)

    ' 5. One-time Allow does NOT persist sender to registry
    m.sent = []
    readRequests()
    onRequests(ev({ok: true, status: 200, data: {items: [{
        id: "rcq_once", kind: "control", state: "asking",
        from: {deviceId: "d_once", deviceName: "Friend Phone", signInId: "si_once"}
    }]}}, m.sent[0].ctx))
    check("untrusted control request prompts viewer", m.top.asking.id = "rcq_once")
    m.sent = []
    m.top.promptAnswer = {requestId: "rcq_once", decision: "allow"}
    onPromptAnswer()
    check("Allow sends PATCH allowed without persisting sender to registry", m.sent.count() = 1 and m.sent[0].body.answer = "allowed" and isAllowedSender(loadAllowedSenders(storeRead(receiverAllowedKey("srv_home"))), {signInId: "si_once"}) = false)

    ' 6. Forgetting a sender clears registry and bounces DELETE + PUT /v1/receivers/current
    m.sent = []
    m.top.forgetSender = "si_phone"
    onForgetSender()
    check("forgetSender removes trusted sender and sends DELETE /v1/receivers/current", loadAllowedSenders(storeRead(receiverAllowedKey("srv_home"))).count() = 0 and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/receivers/current")
    delCtx = m.sent[0].ctx
    m.sent = []
    onForgottenReopen(ev({ok: true, status: 204}, delCtx))
    check("forgetSender re-registers via PUT /v1/receivers/current after DELETE", m.sent.count() = 1 and m.sent[0].method = "PUT" and m.sent[0].path = "/v1/receivers/current")
end sub

sub testHostRemoteCommands()
    setupHost()
    m.top.config = {active: true, enabled: true, serverKey: "srv_home"}
    onConfig()
    onRegistered(ev({ok: true, status: 200, data: {id: "dev_tv", renewEveryMs: 60000}}, m.sent[0].ctx))
    onRequests(ev({ok: true, status: 200, data: {items: []}}, m.sent[1].ctx))

    ' Active playback session
    m.top.playerState = {sessionId: "pbs_99", itemId: "mv_1", state: "playing", failed: false}
    onPlayerState()
    check("active playback without SSE switches pollTimer to 2s", m.timers.pollTimer.duration = 2 and m.timers.pollTimer.control = "start")

    ' Playback SSE event for another session is ignored
    m.sent = []
    m.top.serverEvent = {kind: "change", topic: "playback", op: "updated", id: "pbs_other"}
    onServerEvent()
    check("SSE playback event for another session is ignored", m.sent.count() = 0)

    ' Playback SSE event for active session fetches session and dispatches command once
    m.top.serverEvent = {kind: "change", topic: "playback", op: "updated", id: "pbs_99"}
    onServerEvent()
    check("SSE playback event for active session reads GET /v1/playback/sessions/pbs_99", m.sent.count() = 1 and m.sent[0].path = "/v1/playback/sessions/pbs_99")

    nowIso = createObject("roDateTime").toISOString()
    onSessionRead(ev({ok: true, status: 200, data: {id: "pbs_99", state: "playing", command: {id: "cmd_a", state: "paused", at: nowIso}}}, m.sent[0].ctx))
    check("ReceiverHost emits parsed remoteCommand", m.top.remoteCommand <> invalid and m.top.remoteCommand.id = "cmd_a" and m.top.remoteCommand.state = "paused" and m.top.remoteCommand.sessionId = "pbs_99")

    ' Duplicate command id is not re-emitted
    m.top.remoteCommand = invalid
    m.sent = []
    readCommand()
    onSessionRead(ev({ok: true, status: 200, data: {id: "pbs_99", state: "playing", command: {id: "cmd_a", state: "paused", at: nowIso}}}, m.sent[0].ctx))
    check("duplicate remote command id is ignored", m.top.remoteCommand = invalid)

    ' Remote stop (server session state = ended) emits stop with serverEnded=true
    m.sent = []
    readCommand()
    onSessionRead(ev({ok: true, status: 200, data: {id: "pbs_99", state: "ended", end: {reason: "stopped_elsewhere"}}}, m.sent[0].ctx))
    check("server-ended session emits remote stop with serverEnded=true", m.top.remoteCommand <> invalid and m.top.remoteCommand.stop = true and m.top.remoteCommand.serverEnded = true)

    ' Stale session reply after player closed is ignored
    m.top.remoteCommand = invalid
    m.sent = []
    readCommand()
    inFlightCtx = m.sent[0].ctx
    m.top.playerState = {sessionId: "", itemId: "", state: "ended", failed: false}
    onPlayerState()
    onSessionRead(ev({ok: true, status: 200, data: {id: "pbs_99", state: "playing", command: {id: "cmd_late", state: "paused", at: nowIso}}}, inFlightCtx))
    check("late command reply after player closed is ignored", m.top.remoteCommand = invalid)
end sub

sub testPromptComponent()
    copyPlay = receiverPromptCopy({kind: "play", from: {deviceName: "iPhone"}})
    check("play prompt title names device", copyPlay.title = "Allow iPhone to play on this TV?")
    copyCtrl = receiverPromptCopy({kind: "control", from: {deviceName: "MacBook"}})
    check("control prompt title names device", copyCtrl.title = "Allow MacBook to control this TV?")
    copyAnon = receiverPromptCopy({kind: "play", from: {deviceName: ""}})
    check("anonymous prompt falls back to Another device", copyAnon.title = "Allow Another device to play on this TV?")
end sub

function mkTimer(id as string) as object
    return {
        id: id, duration: 0, control: "stop",
        observeField: sub(f as string, cb as string) : end sub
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

sub storeWrite(values as object)
    for each k in values
        if values[k] = invalid or values[k] = ""
            m.store.delete(lcase(k))
        else
            m.store[lcase(k)] = values[k]
        end if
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
