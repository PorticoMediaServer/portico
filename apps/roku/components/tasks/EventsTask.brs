sub init()
    m.top.functionName = "serve"
end sub

function currentSession() as dynamic
    if m.sessionSynced = true then return m.session
    if m.top <> invalid then return m.top.session
    return invalid
end function

sub taskLog(level as string, area as string, message as string)
    if m.top <> invalid
        m.top.logEntry = {level: level, area: area, message: message}
    end if
end sub

sub setConnected(value as boolean)
    if m.isConnected <> value
        m.isConnected = value
        if m.top <> invalid then m.top.connected = value
    end if
end sub

sub serve()
    m.port = createObject("roMessagePort")
    m.top.observeField("session", m.port)
    m.top.observeField("enabled", m.port)
    m.session = m.top.session
    m.sessionSynced = true
    m.enabled = (m.top.enabled = true)
    m.isConnected = false
    m.sock = invalid
    m.parser = invalid
    m.cursor = ""
    m.serverKey = ""
    m.failures = 0
    m.reconnectAtMs = 0
    m.lastActivityMs = 0
    m.connecting = false
    m.clock = createObject("roTimespan")

    while true
        maybeConnect()
        waitMs = nextWaitMs()
        msg = wait(waitMs, m.port)
        t = type(msg)
        if t = "roSGNodeEvent"
            field = msg.getField()
            if field = "session"
                onSessionChanged(msg.getData())
            else if field = "enabled"
                onEnabledChanged(msg.getData() = true)
            end if
        else if t = "roSocketEvent"
            onSocketEvent()
        end if
        checkStall()
    end while
end sub

function sessionServerKey(s as dynamic) as string
    if s = invalid or type(s) <> "roAssociativeArray" then return ""
    sid = receiverText(s.serverId)
    if sid <> "" then return sid
    return receiverText(s.origin)
end function

sub onSessionChanged(nextSession as dynamic)
    prevKey = m.serverKey
    prevToken = ""
    prevOrigin = ""
    cur = currentSession()
    if cur <> invalid and type(cur) = "roAssociativeArray"
        prevToken = receiverText(cur.accessToken)
        prevOrigin = receiverText(cur.origin)
    end if
    m.session = nextSession
    m.sessionSynced = true
    nextKey = sessionServerKey(nextSession)
    nextToken = ""
    nextOrigin = ""
    if nextSession <> invalid and type(nextSession) = "roAssociativeArray"
        nextToken = receiverText(nextSession.accessToken)
        nextOrigin = receiverText(nextSession.origin)
    end if

    if nextKey <> prevKey or nextOrigin <> prevOrigin
        m.serverKey = nextKey
        m.cursor = ""
        m.failures = 0
        m.reconnectAtMs = 0
        closeSocket()
    else if nextToken <> prevToken
        ' A renewed access token lets an unauthorized or waiting stream reconnect immediately.
        if m.sock = invalid
            m.failures = 0
            m.reconnectAtMs = 0
        end if
    end if
end sub

sub onEnabledChanged(on as boolean)
    m.enabled = on
    if not on
        m.failures = 0
        m.reconnectAtMs = 0
        closeSocket()
    else
        m.reconnectAtMs = 0
    end if
end sub

sub closeSocket()
    if m.sock <> invalid
        m.sock.notifyReadable(false)
        m.sock.notifyWritable(false)
        m.sock.close()
        m.sock = invalid
    end if
    m.parser = invalid
    m.connecting = false
    setConnected(false)
end sub

sub scheduleReconnect()
    closeSocket()
    m.failures = m.failures + 1
    delaySec = receiverBackoffSeconds(m.failures)
    m.reconnectAtMs = m.clock.totalMilliseconds() + delaySec * 1000
end sub

function nextWaitMs() as integer
    if not m.enabled then return 0
    s = currentSession()
    if s = invalid or type(s) <> "roAssociativeArray" then return 0
    token = receiverText(s.accessToken)
    origin = receiverText(s.origin)
    if token = "" or parseHttpOrigin(origin) = invalid then return 0

    now = m.clock.totalMilliseconds()
    if m.sock <> invalid
        limit = 45000
        if m.connecting then limit = 10000
        leftMs = (m.lastActivityMs + limit) - now
        if leftMs < 100 then leftMs = 100
        if leftMs > 5000 then leftMs = 5000
        return leftMs
    end if
    if m.reconnectAtMs > now
        leftMs = m.reconnectAtMs - now
        if leftMs < 100 then leftMs = 100
        return leftMs
    end if
    return 100
end function

sub maybeConnect()
    if not m.enabled or m.sock <> invalid then return
    now = m.clock.totalMilliseconds()
    if m.reconnectAtMs > now then return
    s = currentSession()
    if s = invalid or type(s) <> "roAssociativeArray" then return
    token = receiverText(s.accessToken)
    origin = receiverText(s.origin)
    if token = "" then return
    parsed = parseHttpOrigin(origin)
    if parsed = invalid
        ' HTTPS origins are not supported by roStreamSocket; ReceiverHost handles fallback polling.
        setConnected(false)
        return
    end if

    sock = createObject("roStreamSocket")
    addr = createObject("roSocketAddress")
    if sock = invalid or addr = invalid
        scheduleReconnect()
        return
    end if
    addr.setHostName(parsed.host)
    addr.setPort(parsed.port)
    if not addr.isAddressValid()
        scheduleReconnect()
        return
    end if
    sock.setMessagePort(m.port)
    sock.setSendToAddress(addr)
    sock.notifyWritable(true)
    sock.notifyReadable(true)
    m.sock = sock
    m.parsedOrigin = parsed
    m.connecting = true
    m.parser = sseParserNew()
    m.lastActivityMs = now
    sock.connect()
end sub

sub sendSubscribeRequest()
    if m.sock = invalid or m.parsedOrigin = invalid then return
    s = currentSession()
    if s = invalid or type(s) <> "roAssociativeArray"
        closeSocket()
        return
    end if
    token = receiverText(s.accessToken)
    if token = ""
        closeSocket()
        return
    end if
    crlf = chr(13) + chr(10)
    path = m.parsedOrigin.basePath + "/v1/events"
    req = "GET " + path + " HTTP/1.1" + crlf
    req = req + "Host: " + m.parsedOrigin.hostHeader + crlf
    req = req + "Authorization: Bearer " + token + crlf
    req = req + "Accept: text/event-stream" + crlf
    req = req + "Cache-Control: no-cache" + crlf
    req = req + "Connection: close" + crlf
    if m.cursor <> "" then req = req + "Last-Event-ID: " + m.cursor + crlf
    req = req + crlf
    sent = m.sock.sendStr(req)
    if sent <= 0
        scheduleReconnect()
        return
    end if
    m.sock.notifyWritable(false)
    m.connecting = false
    m.lastActivityMs = m.clock.totalMilliseconds()
end sub

sub onSocketEvent()
    if m.sock = invalid then return
    if m.connecting
        if m.sock.isWritable()
            sendSubscribeRequest()
            return
        end if
        if m.sock.isException() or not m.sock.isConnected()
            scheduleReconnect()
            return
        end if
    end if

    if m.sock.isException()
        scheduleReconnect()
        return
    end if

    if m.sock.isReadable()
        chunk = m.sock.receiveStr(4096)
        if chunk = ""
            ' Remote closed cleanly or EOF on readable notification.
            scheduleReconnect()
            return
        end if
        m.lastActivityMs = m.clock.totalMilliseconds()
        stepResult = sseParserFeed(m.parser, chunk)
        if stepResult.headersDone and stepResult.status = 200
            m.failures = 0
            setConnected(true)
        end if
        for each ev in stepResult.events
            if ev.id <> "" then m.cursor = ev.id
            dispatchSseEvent(ev)
        end for
        if stepResult.done
            if stepResult.status = 401 or stepResult.status = 403
                taskLog("warn", "events", "change feed closed with HTTP " + stepResult.status.toStr())
            end if
            scheduleReconnect()
        end if
    end if
end sub

sub dispatchSseEvent(ev as object)
    if m.top = invalid or ev = invalid then return
    evName = receiverText(ev.event)
    if evName = "resync"
        m.top.event = {kind: "resync", topic: "", op: "", id: "", cursor: ev.id}
    else if evName = "ready"
        m.top.event = {kind: "ready", topic: "", op: "", id: "", cursor: ev.id}
    else if evName = "change" and ev.json <> invalid and type(ev.json) = "roAssociativeArray"
        topic = receiverText(ev.json.topic)
        if topic = "receiver" or topic = "playback"
            m.top.event = {
                kind: "change",
                topic: topic,
                op: receiverText(ev.json.op),
                id: receiverText(ev.json.id),
                cursor: ev.id
            }
        end if
    end if
end sub

sub checkStall()
    if m.sock = invalid then return
    now = m.clock.totalMilliseconds()
    limit = 45000
    if m.connecting then limit = 10000
    if now - m.lastActivityMs >= limit
        taskLog("warn", "events", "change feed timed out; reconnecting")
        scheduleReconnect()
    end if
end sub
