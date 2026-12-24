' Pure rules for Companion Fling and remote playback receiver support on Roku.
' Handles receiver request parsing, per-server remembered sender trust, remote command validation,
' renewal/backoff timing, and incremental HTTP/SSE parsing for the server change feed.

function receiverText(value as dynamic) as string
    if value = invalid then return ""
    if getInterface(value, "ifString") <> invalid then return value
    return ""
end function

function receiverNumber(value as dynamic) as dynamic
    if value = invalid then return invalid
    t = type(value)
    if t = "roInt" or t = "roInteger" or t = "Integer" or t = "roLongInteger" or t = "LongInteger" or t = "roFloat" or t = "Float" or t = "roDouble" or t = "Double"
        return value
    end if
    return invalid
end function

function receiverMs(value as dynamic) as integer
    n = receiverNumber(value)
    if n = invalid or n < 0 then return 0
    return int(n + 0.5)
end function

' Validates and normalizes one ReceiverRequest object from GET /v1/receivers/current/requests.
function parseReceiverRequest(raw as dynamic) as dynamic
    if raw = invalid or type(raw) <> "roAssociativeArray" then return invalid
    id = receiverText(raw.id)
    kind = receiverText(raw.kind)
    state = receiverText(raw.state)
    if id = "" then return invalid
    if kind <> "play" and kind <> "control" then return invalid
    if state <> "asking" and state <> "allowed" and state <> "playing" and state <> "declined" and state <> "failed" and state <> "cancelled" then return invalid

    fromObj = {deviceId: "", deviceName: "", signInId: ""}
    if raw.from <> invalid and type(raw.from) = "roAssociativeArray"
        fromObj.deviceId = receiverText(raw.from.deviceId)
        fromObj.deviceName = receiverText(raw.from.deviceName)
        fromObj.signInId = receiverText(raw.from.signInId)
    end if

    playObj = invalid
    if raw.play <> invalid and type(raw.play) = "roAssociativeArray"
        itemId = receiverText(raw.play.itemId)
        if itemId <> ""
            audioId = receiverText(raw.play.audioTrackId)
            if audioId = "" then audioId = receiverText(raw.play.audioStreamId)

            hasSubtitlePick = false
            subtitleId = ""
            if raw.play.doesExist("subtitleTrackId")
                hasSubtitlePick = true
                subtitleId = receiverText(raw.play.subtitleTrackId)
            else if raw.play.doesExist("subtitleStreamId")
                hasSubtitlePick = true
                subtitleId = receiverText(raw.play.subtitleStreamId)
            end if

            playObj = {
                itemId: itemId,
                positionMs: receiverMs(raw.play.positionMs),
                audioTrackId: audioId,
                subtitleTrackId: subtitleId,
                hasSubtitlePick: hasSubtitlePick,
                queueId: receiverText(raw.play.queueId)
            }
        end if
    end if

    return {
        id: id,
        receiverId: receiverText(raw.receiverId),
        kind: kind,
        state: state,
        failed: receiverText(raw.failed),
        from: fromObj,
        play: playObj,
        sessionId: receiverText(raw.sessionId),
        createdAt: receiverText(raw.createdAt),
        expiresAt: receiverText(raw.expiresAt)
    }
end function

' Open requests are still waiting for an answer or, for a move, waiting for playback to begin.
function isReceiverRequestOpen(req as dynamic) as boolean
    if req = invalid or type(req) <> "roAssociativeArray" then return false
    if req.state = "asking" then return true
    return req.state = "allowed" and req.kind = "play"
end function

' Server-guided receiver renewal cadence clamped to [5, 120] seconds, defaulting to 60 seconds.
function clampRenewEverySeconds(renewEveryMs as dynamic) as integer
    ms = receiverMs(renewEveryMs)
    if ms <= 0 then ms = 60000
    secs = int((ms + 999) / 1000)
    if secs < 5 then secs = 5
    if secs > 120 then secs = 120
    return secs
end function

' Bounded exponential backoff after transient receiver registration failures: 4, 8, 16, 32, 60s.
function receiverBackoffSeconds(failures as integer) as integer
    n = failures
    if n < 1 then n = 1
    if n > 5 then n = 5
    secs = 2
    for i = 1 to n
        secs = secs * 2
    end for
    if secs > 60 then secs = 60
    return secs
end function

' Timeout in seconds for starting a flung playback request, bounded to [10, 130] seconds.
function receiverStartTimeoutSeconds(expiresAt as string, nowSeconds as integer) as integer
    if expiresAt <> "" and nowSeconds > 0
        dt = createObject("roDateTime")
        if dt <> invalid
            dt.fromISO8601String(expiresAt)
            remaining = dt.asSeconds() - nowSeconds
            if remaining >= 10 and remaining <= 130 then return remaining
            if remaining > 130 then return 130
            if remaining > 0 then return 10
        end if
    end if
    return 120
end function

' --- Per-server remembered sender trust (stored via roRegistrySection) -------------------------

function receiverAllowedKey(serverKey as string) as string
    k = lcase(serverKey.trim())
    if k = "" then k = "default"
    return "receiverAllowed:" + k
end function

' Canonical sender trust key: signInId rotates when a sender signs in again; falls back to deviceId.
function receiverSenderId(from as dynamic) as string
    if from = invalid or type(from) <> "roAssociativeArray" then return ""
    sid = receiverText(from.signInId)
    if sid <> "" then return sid
    return receiverText(from.deviceId)
end function

function loadAllowedSenders(raw as string) as object
    out = []
    if raw = "" then return out
    parsed = parseJson(raw)
    if parsed = invalid or type(parsed) <> "roArray" then return out
    for each entry in parsed
        if entry <> invalid and type(entry) = "roAssociativeArray"
            sid = receiverText(entry.signInId)
            did = receiverText(entry.deviceId)
            name = receiverText(entry.name)
            if sid <> "" or did <> ""
                out.push({signInId: sid, deviceId: did, name: name})
            end if
        end if
    end for
    return out
end function

function isAllowedSender(list as dynamic, from as dynamic) as boolean
    if list = invalid or type(list) <> "roArray" or from = invalid or type(from) <> "roAssociativeArray" then return false
    sid = receiverText(from.signInId)
    did = receiverText(from.deviceId)
    for each entry in list
        if entry <> invalid and type(entry) = "roAssociativeArray"
            if sid <> "" and receiverText(entry.signInId) = sid then return true
            if sid = "" and did <> "" and receiverText(entry.deviceId) = did then return true
        end if
    end for
    return false
end function

function withAllowedSender(list as dynamic, from as dynamic) as object
    out = []
    sid = receiverText(from.signInId)
    did = receiverText(from.deviceId)
    name = receiverText(from.deviceName)
    if name = "" then name = "Another device"
    if sid = "" and did = "" then return out
    if list <> invalid and type(list) = "roArray"
        for each entry in list
            if entry <> invalid and type(entry) = "roAssociativeArray"
                sameSignIn = (sid <> "" and receiverText(entry.signInId) = sid)
                sameDeviceOnly = (sid = "" and did <> "" and receiverText(entry.deviceId) = did)
                if not sameSignIn and not sameDeviceOnly then out.push(entry)
            end if
        end for
    end if
    out.push({signInId: sid, deviceId: did, name: name})
    while out.count() > 32
        out.shift()
    end while
    return out
end function

function withoutAllowedSender(list as dynamic, senderId as string) as object
    out = []
    if list = invalid or type(list) <> "roArray" then return out
    for each entry in list
        if entry <> invalid and type(entry) = "roAssociativeArray"
            if receiverText(entry.signInId) <> senderId and receiverText(entry.deviceId) <> senderId
                out.push(entry)
            end if
        end if
    end for
    return out
end function

' Copy shown in the non-blocking receiver authorization prompt.
function receiverPromptCopy(req as object) as object
    name = ""
    if req <> invalid and req.from <> invalid then name = receiverText(req.from.deviceName)
    if name = "" then name = "Another device"
    if req <> invalid and req.kind = "control"
        return {
            title: "Allow " + name + " to control this TV?",
            body: name + " wants to control playback on this TV."
        }
    end if
    return {
        title: "Allow " + name + " to play on this TV?",
        body: name + " wants to play on this TV and control playback."
    }
end function

' --- Remote playback command parsing & staleness filtering -------------------------------------

' Parses GET /v1/playback/sessions/{id} into either an ended notification, a fresh remote command,
' or invalid when there is nothing new to apply. Commands older than 15 seconds are ignored so
' delayed or replayed updates never surprise an active viewer.
function parseRemoteCommand(sessionData as dynamic, expectedSessionId as string, lastCommandId as string, nowSeconds = 0 as integer) as dynamic
    if sessionData = invalid or type(sessionData) <> "roAssociativeArray" then return invalid
    sid = receiverText(sessionData.id)
    if expectedSessionId = "" or sid <> expectedSessionId then return invalid

    if receiverText(sessionData.state) = "ended"
        reason = ""
        if sessionData.end <> invalid and type(sessionData.end) = "roAssociativeArray"
            reason = receiverText(sessionData.end.reason)
        end if
        return {kind: "ended", sessionId: expectedSessionId, reason: reason}
    end if

    c = sessionData.command
    if c = invalid or type(c) <> "roAssociativeArray" then return invalid
    cmdId = receiverText(c.id)
    if cmdId = "" or cmdId = lastCommandId then return invalid

    atText = receiverText(c.at)
    if nowSeconds > 0 and atText <> ""
        dt = createObject("roDateTime")
        if dt <> invalid
            dt.fromISO8601String(atText)
            atSec = dt.asSeconds()
            if atSec > 0 and nowSeconds - atSec > 15 then return invalid
        end if
    end if

    cmd = {
        kind: "command",
        id: cmdId,
        sessionId: expectedSessionId,
        state: "",
        toggle: false,
        stop: false,
        seekMs: invalid,
        skip: "",
        audioTrackId: "",
        subtitleTrackId: "",
        hasSubtitlePick: false
    }

    st = receiverText(c.state)
    if st = "playing" or st = "paused" or st = "stopped"
        cmd.state = st
        if st = "stopped" then cmd.stop = true
    else if st = "toggle"
        cmd.toggle = true
    end if
    if c.toggle = true then cmd.toggle = true
    if c.stop = true then cmd.stop = true

    seekNum = receiverNumber(c.seekMs)
    if seekNum <> invalid
        if seekNum < 0 then seekNum = 0
        cmd.seekMs = int(seekNum + 0.5)
    end if

    skip = receiverText(c.skip)
    if skip = "next" or skip = "previous" then cmd.skip = skip

    audioId = receiverText(c.audioTrackId)
    if audioId = "" then audioId = receiverText(c.audioStreamId)
    cmd.audioTrackId = audioId

    if c.doesExist("subtitleTrackId")
        cmd.hasSubtitlePick = true
        cmd.subtitleTrackId = receiverText(c.subtitleTrackId)
    else if c.doesExist("subtitleStreamId")
        cmd.hasSubtitlePick = true
        cmd.subtitleTrackId = receiverText(c.subtitleStreamId)
    end if

    return cmd
end function

' --- Plain-HTTP origin & incremental SSE parser for EventsTask ---------------------------------

' Parses an http:// origin into {host, port, hostHeader, basePath}. Returns invalid for https://
' (Roku roStreamSocket does not provide TLS; HTTPS servers use the receiver's fallback cadence).
function parseHttpOrigin(origin as string) as dynamic
    raw = origin.trim()
    if lcase(left(raw, 7)) <> "http://" then return invalid
    rest = mid(raw, 8)
    slash = instr(1, rest, "/")
    authority = rest
    basePath = ""
    if slash > 0
        authority = left(rest, slash - 1)
        basePath = mid(rest, slash)
        while len(basePath) > 0 and right(basePath, 1) = "/"
            basePath = left(basePath, len(basePath) - 1)
        end while
    end if
    if authority = "" then return invalid

    host = authority
    port = 80
    if left(authority, 1) = "["
        closeIdx = instr(2, authority, "]")
        if closeIdx <= 2 then return invalid
        host = mid(authority, 2, closeIdx - 2)
        tail = mid(authority, closeIdx + 1)
        if left(tail, 1) = ":"
            p = val(mid(tail, 2))
            if p <= 0 or p > 65535 then return invalid
            port = int(p)
        end if
    else
        colon = instr(1, authority, ":")
        if colon > 0
            host = left(authority, colon - 1)
            p = val(mid(authority, colon + 1))
            if p <= 0 or p > 65535 then return invalid
            port = int(p)
        end if
    end if
    if host = "" then return invalid
    return {host: host, port: port, hostHeader: authority, basePath: basePath}
end function

function parseHexLength(text as string) as integer
    s = text.trim()
    semi = instr(1, s, ";")
    if semi > 0 then s = left(s, semi - 1).trim()
    if s = "" then return -1
    digits = "0123456789abcdef"
    total = 0
    for i = 1 to len(s)
        ch = lcase(mid(s, i, 1))
        digitIdx = instr(1, digits, ch)
        if digitIdx <= 0 then return -1
        total = total * 16 + (digitIdx - 1)
    end for
    return total
end function

function sseParserNew() as object
    return {
        rawBuf: "",
        headersDone: false,
        status: 0,
        chunked: false,
        chunkState: "size",
        chunkRemaining: 0,
        sseBuf: "",
        eventName: "",
        eventId: "",
        dataLines: [],
        done: false,
        error: ""
    }
end function

' Feeds bytes received from the server into the incremental HTTP + SSE parser.
' Returns {events: [{event, id, data, json}], status, headersDone, heartbeat, done, error}.
function sseParserFeed(p as object, incoming as string) as object
    events = []
    heartbeat = false
    if incoming <> "" then p.rawBuf = p.rawBuf + incoming

    if not p.headersDone
        sep = instr(1, p.rawBuf, chr(13) + chr(10) + chr(13) + chr(10))
        sepLen = 4
        if sep = 0
            sep = instr(1, p.rawBuf, chr(10) + chr(10))
            sepLen = 2
        end if
        if sep = 0 then return {events: events, status: p.status, headersDone: false, heartbeat: false, done: false, error: ""}
        head = left(p.rawBuf, sep - 1)
        p.rawBuf = mid(p.rawBuf, sep + sepLen)
        p.headersDone = true
        lines = head.replace(chr(13), "").split(chr(10))
        if lines.count() > 0
            parts = lines[0].trim().split(" ")
            if parts.count() >= 2 then p.status = int(val(parts[1]))
        end if
        for i = 1 to lines.count() - 1
            line = lines[i]
            colon = instr(1, line, ":")
            if colon > 1
                hName = lcase(left(line, colon - 1).trim())
                hVal = lcase(mid(line, colon + 1).trim())
                if hName = "transfer-encoding" and instr(1, hVal, "chunked") > 0 then p.chunked = true
            end if
        end for
        if p.status <> 200
            p.done = true
            p.error = "http_" + p.status.toStr()
            return {events: events, status: p.status, headersDone: true, heartbeat: false, done: true, error: p.error}
        end if
    end if

    if p.chunked
        while not p.done
            if p.chunkState = "size"
                nl = instr(1, p.rawBuf, chr(10))
                if nl = 0 then exit while
                sizeLine = left(p.rawBuf, nl - 1).replace(chr(13), "")
                p.rawBuf = mid(p.rawBuf, nl + 1)
                size = parseHexLength(sizeLine)
                if size < 0
                    p.done = true
                    p.error = "bad_chunk"
                    exit while
                else if size = 0
                    p.done = true
                    exit while
                end if
                p.chunkRemaining = size
                p.chunkState = "data"
            else if p.chunkState = "data"
                if len(p.rawBuf) < p.chunkRemaining
                    p.sseBuf = p.sseBuf + p.rawBuf
                    p.chunkRemaining = p.chunkRemaining - len(p.rawBuf)
                    p.rawBuf = ""
                    exit while
                end if
                p.sseBuf = p.sseBuf + left(p.rawBuf, p.chunkRemaining)
                p.rawBuf = mid(p.rawBuf, p.chunkRemaining + 1)
                p.chunkRemaining = 0
                p.chunkState = "crlf"
            else
                nl = instr(1, p.rawBuf, chr(10))
                if nl = 0 then exit while
                p.rawBuf = mid(p.rawBuf, nl + 1)
                p.chunkState = "size"
            end if
        end while
    else
        p.sseBuf = p.sseBuf + p.rawBuf
        p.rawBuf = ""
    end if

    while true
        nl = instr(1, p.sseBuf, chr(10))
        if nl = 0 then exit while
        line = left(p.sseBuf, nl - 1)
        if right(line, 1) = chr(13) then line = left(line, len(line) - 1)
        p.sseBuf = mid(p.sseBuf, nl + 1)
        if line = ""
            if p.eventName <> "" or p.dataLines.count() > 0 or p.eventId <> ""
                payload = p.dataLines.join(chr(10))
                evName = p.eventName
                if evName = "" then evName = "message"
                parsedJson = invalid
                if payload <> "" then parsedJson = parseJson(payload)
                events.push({event: evName, id: p.eventId, data: payload, json: parsedJson})
                p.eventName = ""
                p.dataLines = []
            end if
        else if left(line, 1) = ":"
            heartbeat = true
        else
            colon = instr(1, line, ":")
            field = line
            valStr = ""
            if colon > 0
                field = left(line, colon - 1)
                valStr = mid(line, colon + 1)
                if left(valStr, 1) = " " then valStr = mid(valStr, 2)
            end if
            if field = "event"
                p.eventName = valStr
            else if field = "id"
                p.eventId = valStr
            else if field = "data"
                p.dataLines.push(valStr)
            end if
        end if
    end while

    return {events: events, status: p.status, headersDone: p.headersDone, heartbeat: heartbeat, done: p.done, error: p.error}
end function
