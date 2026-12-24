sub init()
    m.renewTimer = m.top.findNode("renewTimer")
    m.pollTimer = m.top.findNode("pollTimer")
    m.startTimeoutTimer = m.top.findNode("startTimeoutTimer")
    if m.renewTimer <> invalid then m.renewTimer.observeField("fire", "onRenewTimer")
    if m.pollTimer <> invalid then m.pollTimer.observeField("fire", "onPollTimer")
    if m.startTimeoutTimer <> invalid then m.startTimeoutTimer.observeField("fire", "onStartTimeout")

    m.active = false
    m.enabled = false
    m.serverKey = ""
    m.registered = false
    m.epoch = 0
    m.failures = 0
    m.renewEverySec = 60
    m.eventsConnected = false
    m.readingRequests = false
    m.readingCommand = false
    m.handled = {}
    m.handledOrder = []
    m.askingReq = invalid
    m.taking = invalid
    m.takingPriorSessionId = ""
    m.playerState = {sessionId: "", itemId: "", state: "idle", failed: false}
    m.lastCommandId = ""
    m.lastCommandSessionId = ""
end sub

sub onConfig()
    cfg = m.top.config
    if cfg = invalid or type(cfg) <> "roAssociativeArray" then return
    nextActive = (cfg.active = true)
    nextEnabled = (cfg.enabled = true)
    nextServer = receiverText(cfg.serverKey)
    deregister = (cfg.deregister <> false)

    wantRunning = (nextActive and nextEnabled)
    wasRunning = (m.active and m.enabled)
    serverChanged = (nextServer <> m.serverKey)

    if not wantRunning
        wasRegistered = m.registered
        stopHost(deregister and wasRegistered)
        m.active = nextActive
        m.enabled = nextEnabled
        m.serverKey = nextServer
        return
    end if

    if wasRunning and not serverChanged and m.top.phase <> "off" and m.top.phase <> "turned-off"
        return
    end if

    if serverChanged and m.registered
        stopHost(deregister)
    end if

    m.active = true
    m.enabled = true
    m.serverKey = nextServer
    startHost()
end sub

sub startHost()
    m.epoch = m.epoch + 1
    m.failures = 0
    m.readingRequests = false
    m.readingCommand = false
    m.taking = invalid
    m.askingReq = invalid
    m.top.asking = {}
    m.top.phase = "opening"
    if m.startTimeoutTimer <> invalid then m.startTimeoutTimer.control = "stop"
    registerNow()
    updatePollCadence()
end sub

sub stopHost(sendDelete as boolean)
    m.epoch = m.epoch + 1
    m.registered = false
    m.failures = 0
    m.readingRequests = false
    m.readingCommand = false
    m.taking = invalid
    m.askingReq = invalid
    if m.renewTimer <> invalid then m.renewTimer.control = "stop"
    if m.pollTimer <> invalid then m.pollTimer.control = "stop"
    if m.startTimeoutTimer <> invalid then m.startTimeoutTimer.control = "stop"
    m.top.asking = {}
    m.top.phase = "off"
    if sendDelete
        api("DELETE", "/v1/receivers/current", invalid, "onClosed", {epoch: m.epoch})
    end if
end sub

sub onClosed(event as object)
end sub

function isRunning() as boolean
    return m.active = true and m.enabled = true and m.top.phase <> "off" and m.top.phase <> "turned-off"
end function

function ctxEpochMatches(event as object) as boolean
    if event = invalid then return false
    node = invalid
    if type(event) = "roSGNodeEvent"
        node = event.getRoSGNode()
    else if type(event) = "roAssociativeArray" and event.getRoSGNode <> invalid
        node = event.getRoSGNode()
    end if
    if node = invalid or node.ctx = invalid then return true
    if node.ctx.epoch <> invalid and node.ctx.epoch <> m.epoch then return false
    return true
end function

' --- Registration & renewal (PUT /v1/receivers/current) ----------------------------------------

sub registerNow()
    if not isRunning() then return
    if m.renewTimer <> invalid then m.renewTimer.control = "stop"
    api("PUT", "/v1/receivers/current", invalid, "onRegistered", {epoch: m.epoch})
end sub

sub onRenewTimer()
    if isRunning() then registerNow()
end sub

sub onRegistered(event as object)
    if not ctxEpochMatches(event) or not isRunning() then return
    result = event.getData()
    if result <> invalid and result.ok = true
        m.registered = true
        m.failures = 0
        renewMs = invalid
        if result.data <> invalid and type(result.data) = "roAssociativeArray" then renewMs = result.data.renewEveryMs
        m.renewEverySec = clampRenewEverySeconds(renewMs)
        if m.top.phase = "opening" or m.top.phase = "error" then m.top.phase = "waiting"
        scheduleRenew(m.renewEverySec)
        readRequests()
        readCommand()
        updatePollCadence()
        return
    end if

    status = 0
    errCode = ""
    if result <> invalid
        if result.status <> invalid then status = result.status
        if result.error <> invalid and type(result.error) = "roAssociativeArray" then errCode = receiverText(result.error.code)
    end if

    if status = 409 and errCode = "play_from_other_devices_off"
        ' Play from other devices is disabled on the server for this device: stop without retrying.
        m.registered = false
        m.failures = 0
        m.askingReq = invalid
        m.taking = invalid
        if m.renewTimer <> invalid then m.renewTimer.control = "stop"
        if m.pollTimer <> invalid then m.pollTimer.control = "stop"
        if m.startTimeoutTimer <> invalid then m.startTimeoutTimer.control = "stop"
        m.top.asking = {}
        m.top.phase = "turned-off"
        return
    end if

    if status = 401
        stopHost(false)
        return
    end if

    m.failures = m.failures + 1
    m.top.phase = "error"
    scheduleRenew(receiverBackoffSeconds(m.failures))
end sub

sub scheduleRenew(seconds as integer)
    if m.renewTimer = invalid then return
    m.renewTimer.control = "stop"
    m.renewTimer.duration = seconds
    m.renewTimer.control = "start"
end sub

' --- Events feed & fallback polling cadence ----------------------------------------------------

sub onEventsConnected()
    was = m.eventsConnected
    m.eventsConnected = (m.top.eventsConnected = true)
    updatePollCadence()
    if m.eventsConnected and not was and isRunning()
        ' Reconnected to the change feed: catch up on anything asked while disconnected.
        readRequests()
        readCommand()
    end if
end sub

sub onServerEvent()
    if not isRunning() then return
    ev = m.top.serverEvent
    if ev = invalid or type(ev) <> "roAssociativeArray" then return
    kind = receiverText(ev.kind)
    if kind = "resync"
        ' After a server restart the server forgets open receivers: re-register immediately.
        registerNow()
        return
    end if
    if kind = "change"
        topic = receiverText(ev.topic)
        if topic = "receiver"
            readRequests()
        else if topic = "playback"
            activeId = activeSessionId()
            evId = receiverText(ev.id)
            if activeId <> "" and (evId = "" or evId = activeId)
                readCommand()
            end if
        end if
    end if
end sub

sub updatePollCadence()
    if m.pollTimer = invalid then return
    if not isRunning() or not m.registered
        m.pollTimer.control = "stop"
        return
    end if
    if m.eventsConnected
        ' SSE delivers receiver and playback notifications immediately; keep a quiet safety sweep.
        interval = 30
    else if activeSessionId() <> "" or m.taking <> invalid
        ' No live SSE (e.g. HTTPS server): poll briskly during active playback for responsive remote control.
        interval = 2
    else
        ' No live SSE while idle: poll cleanly for incoming fling requests.
        interval = 4
    end if
    if m.pollTimer.duration <> interval or m.pollTimer.control <> "start"
        m.pollTimer.control = "stop"
        m.pollTimer.duration = interval
        m.pollTimer.control = "start"
    end if
end sub

sub onPollTimer()
    if not isRunning() or not m.registered then return
    readRequests()
    readCommand()
end sub

' --- Incoming play & control requests ----------------------------------------------------------

function allowedSenders() as object
    return loadAllowedSenders(storeRead(receiverAllowedKey(m.serverKey)))
end function

sub rememberSender(from as object)
    updated = withAllowedSender(allowedSenders(), from)
    patch = {}
    patch[receiverAllowedKey(m.serverKey)] = formatJson(updated)
    storeWrite(patch)
end sub

sub onForgetSender()
    senderId = receiverText(m.top.forgetSender)
    if senderId = "" then return
    updated = withoutAllowedSender(allowedSenders(), senderId)
    patch = {}
    patch[receiverAllowedKey(m.serverKey)] = formatJson(updated)
    storeWrite(patch)
    ' Re-registering clears the server's in-memory allowed list for this sign-in so the
    ' forgotten device is prompted again on its next request.
    if isRunning() and m.registered
        api("DELETE", "/v1/receivers/current", invalid, "onForgottenReopen", {epoch: m.epoch})
    end if
end sub

sub onForgottenReopen(event as object)
    if not ctxEpochMatches(event) or not isRunning() then return
    registerNow()
end sub

sub markHandled(requestId as string)
    if m.handled[requestId] = true then return
    m.handled[requestId] = true
    m.handledOrder.push(requestId)
    while m.handledOrder.count() > 64
        oldest = m.handledOrder.shift()
        m.handled.delete(oldest)
    end while
end sub

sub readRequests()
    if not isRunning() or not m.registered or m.readingRequests = true then return
    m.readingRequests = true
    api("GET", "/v1/receivers/current/requests", invalid, "onRequests", {epoch: m.epoch})
end sub

sub onRequests(event as object)
    if not ctxEpochMatches(event) then return
    m.readingRequests = false
    if not isRunning() then return
    result = event.getData()
    if result = invalid or result.ok <> true or result.data = invalid or result.data.items = invalid then return

    pending = []
    for each raw in result.data.items
        req = parseReceiverRequest(raw)
        if req <> invalid and isReceiverRequestOpen(req) then pending.push(req)
    end for

    allowed = allowedSenders()

    ' Show one untrusted asking request at a time; close the prompt if the request disappeared.
    nextAsking = invalid
    for each req in pending
        if req.state = "asking" and not isAllowedSender(allowed, req.from) and m.handled[req.id] <> true
            nextAsking = req
            exit for
        end if
    end for
    prevAskingId = ""
    if m.askingReq <> invalid then prevAskingId = m.askingReq.id
    nextAskingId = ""
    if nextAsking <> invalid then nextAskingId = nextAsking.id
    if prevAskingId <> nextAskingId
        m.askingReq = nextAsking
        if nextAsking <> invalid then m.top.asking = nextAsking else m.top.asking = {}
    end if

    ' Auto-proceed for already-allowed requests or trusted remembered senders.
    for each req in pending
        if m.handled[req.id] <> true
            if req.state = "allowed" or isAllowedSender(allowed, req.from)
                proceedRequest(req)
            end if
        end if
    end for
end sub

sub onPromptAnswer()
    ans = m.top.promptAnswer
    if ans = invalid or type(ans) <> "roAssociativeArray" then return
    reqId = receiverText(ans.requestId)
    decision = receiverText(ans.decision)
    if m.askingReq = invalid or m.askingReq.id <> reqId then return
    req = m.askingReq
    m.askingReq = invalid
    m.top.asking = {}

    if decision = "decline"
        markHandled(req.id)
        api("PATCH", "/v1/receivers/current/requests/" + req.id.encodeUriComponent(), {answer: "declined"}, "onDeclined", {epoch: m.epoch})
        return
    end if

    if decision = "always"
        rememberSender(req.from)
    end if
    proceedRequest(req)
end sub

sub onDeclined(event as object)
    if not ctxEpochMatches(event) or not isRunning() then return
    readRequests()
end sub

sub proceedRequest(req as object)
    if req = invalid or m.handled[req.id] = true then return
    if req.kind = "play" and m.taking <> invalid then return
    markHandled(req.id)
    if req.state = "asking"
        api("PATCH", "/v1/receivers/current/requests/" + req.id.encodeUriComponent(), {answer: "allowed"}, "onAllowedAnswer", {epoch: m.epoch, req: req})
    else
        startAcceptedRequest(req)
    end if
end sub

sub onAllowedAnswer(event as object)
    if not ctxEpochMatches(event) or not isRunning() then return
    result = event.getData()
    node = event.getRoSGNode()
    req = invalid
    if node <> invalid and node.ctx <> invalid then req = node.ctx.req
    if req = invalid then return
    if result = invalid or result.ok <> true
        ' Allow failed (e.g. request already cancelled or transient error): release id if transient.
        if result = invalid or result.status = 0 or result.status >= 500 then m.handled.delete(req.id)
        return
    end if
    startAcceptedRequest(req)
end sub

sub startAcceptedRequest(req as object)
    if req.kind <> "play" or req.play = invalid then return
    m.taking = req
    m.takingPriorSessionId = activeSessionId()
    m.top.phase = "starting"
    nowSec = 0
    dt = createObject("roDateTime")
    if dt <> invalid then nowSec = dt.asSeconds()
    if m.startTimeoutTimer <> invalid
        m.startTimeoutTimer.control = "stop"
        m.startTimeoutTimer.duration = receiverStartTimeoutSeconds(req.expiresAt, nowSec)
        m.startTimeoutTimer.control = "start"
    end if
    updatePollCadence()
    m.top.playRequest = {
        requestId: req.id,
        itemId: req.play.itemId,
        positionMs: req.play.positionMs,
        audioTrackId: req.play.audioTrackId,
        subtitleTrackId: req.play.subtitleTrackId,
        hasSubtitlePick: req.play.hasSubtitlePick,
        queueId: req.play.queueId
    }
end sub

sub reportTakingResult(answer as string, sessionId = "" as string)
    if m.taking = invalid then return
    req = m.taking
    m.taking = invalid
    m.takingPriorSessionId = ""
    if m.startTimeoutTimer <> invalid then m.startTimeoutTimer.control = "stop"
    if isRunning() then m.top.phase = "waiting"
    body = {answer: answer}
    if sessionId <> "" then body.sessionId = sessionId
    api("PATCH", "/v1/receivers/current/requests/" + req.id.encodeUriComponent(), body, "onTakingReported", {epoch: m.epoch})
    updatePollCadence()
end sub

sub onTakingReported(event as object)
end sub

sub onStartTimeout()
    if m.taking <> invalid then reportTakingResult("failed")
end sub

sub onFailedRequest()
    reqId = receiverText(m.top.failedRequest)
    if m.taking <> invalid and (reqId = "" or m.taking.id = reqId)
        reportTakingResult("failed")
    end if
end sub

' --- Active playback state & remote commands ---------------------------------------------------

function activeSessionId() as string
    if m.playerState = invalid or type(m.playerState) <> "roAssociativeArray" then return ""
    st = receiverText(m.playerState.state)
    if st = "ended" or st = "failed" or st = "idle" then return ""
    return receiverText(m.playerState.sessionId)
end function

sub onPlayerState()
    ps = m.top.playerState
    if ps = invalid or type(ps) <> "roAssociativeArray"
        m.playerState = {sessionId: "", itemId: "", state: "idle", failed: false}
    else
        m.playerState = ps
    end if

    sid = activeSessionId()
    if sid <> m.lastCommandSessionId
        m.lastCommandSessionId = sid
        m.lastCommandId = ""
    end if

    if m.taking <> invalid and m.taking.play <> invalid
        st = receiverText(m.playerState.state)
        itemId = receiverText(m.playerState.itemId)
        psReqId = receiverText(m.playerState.requestId)
        isTarget = (psReqId <> "" and psReqId = m.taking.id) or (psReqId = "" and itemId = m.taking.play.itemId and sid <> m.takingPriorSessionId)
        if st = "playing" and sid <> "" and isTarget
            m.lastCommandId = ""
            m.lastCommandSessionId = sid
            reportTakingResult("playing", sid)
        else if (m.playerState.failed = true or st = "failed") and (psReqId = m.taking.id or (psReqId = "" and itemId = m.taking.play.itemId))
            reportTakingResult("failed")
        else if st = "ended" and psReqId <> "" and psReqId = m.taking.id
            reportTakingResult("failed")
        end if
    end if

    updatePollCadence()
end sub

sub readCommand()
    if not isRunning() or not m.registered or m.readingCommand = true then return
    sid = activeSessionId()
    if sid = "" then return
    m.readingCommand = true
    api("GET", "/v1/playback/sessions/" + sid.encodeUriComponent(), invalid, "onSessionRead", {epoch: m.epoch, sessionId: sid})
end sub

sub onSessionRead(event as object)
    if not ctxEpochMatches(event) then return
    m.readingCommand = false
    if not isRunning() then return
    node = event.getRoSGNode()
    reqSid = ""
    if node <> invalid and node.ctx <> invalid then reqSid = receiverText(node.ctx.sessionId)
    curSid = activeSessionId()
    if curSid = "" or curSid <> reqSid then return

    result = event.getData()
    if result = invalid or result.ok <> true or result.data = invalid then return

    nowSec = 0
    dt = createObject("roDateTime")
    if dt <> invalid then nowSec = dt.asSeconds()

    parsed = parseRemoteCommand(result.data, curSid, m.lastCommandId, nowSec)
    if parsed = invalid then return

    if parsed.kind = "ended"
        m.top.remoteCommand = {
            sessionId: curSid,
            id: "",
            state: "stopped",
            toggle: false,
            stop: true,
            serverEnded: true,
            seekMs: invalid,
            skip: "",
            audioTrackId: "",
            subtitleTrackId: "",
            hasSubtitlePick: false
        }
        return
    end if

    m.lastCommandId = parsed.id
    m.top.remoteCommand = parsed
end sub
