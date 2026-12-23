sub init()
    m.top.functionName = "serve"
end sub

function defaultTimeoutMs() as integer
    return 20000
end function

function probeTimeoutMs() as integer
    return 3500
end function

function servicesFailoverTimeoutMs() as integer
    return 8000
end function

function probeFanout() as integer
    return 3
end function

function httpsHeadStartMs() as integer
    return 300
end function

function isHttpsOrigin(origin as dynamic) as boolean
    return isText(origin) and left(lcase(origin), 8) = "https://"
end function

function failoverThreshold() as integer
    return 2
end function

function failoverCooldownMs() as integer
    return 30000
end function

sub ensureFailoverState()
    if m.consecutiveFailures = invalid then m.consecutiveFailures = 0
    if m.failingOver = invalid then m.failingOver = false
    if m.failoverWaiting = invalid then m.failoverWaiting = []
    if m.failoverOrigin = invalid then m.failoverOrigin = ""
    if m.failoverServerId = invalid then m.failoverServerId = ""
    if m.failoverTried = invalid then m.failoverTried = {}
    if m.failoverProbe = invalid then m.failoverProbe = invalid
    if m.failoverTransferKey = invalid then m.failoverTransferKey = ""
    if m.lastFailoverFailedAt = invalid then m.lastFailoverFailedAt = -1000000
    if m.servicesBlockedUntil = invalid then m.servicesBlockedUntil = 0&
    if m.activeProbes = invalid then m.activeProbes = []
    if m.nextProbeId = invalid then m.nextProbeId = 0
    if m.sessionEpoch = invalid then m.sessionEpoch = 0
    if m.renewalEpoch = invalid then m.renewalEpoch = -1
    if m.renewalServerId = invalid then m.renewalServerId = ""
    if m.renewalOrigin = invalid then m.renewalOrigin = ""
end sub

sub serve()
    m.port = createObject("roMessagePort")
    m.top.observeField("request", m.port)
    m.top.observeField("session", m.port)
    ' Cache session on the task thread so requests and renewals never rendezvous with the render thread.
    m.session = m.top.session
    m.sessionSynced = true
    m.deviceInfo = createObject("roDeviceInfo")
    m.pending = {}      ' transfer identity -> {xfer, req, retried, started, timeoutMs, ...}
    m.waiting = []      ' requests held while the sign-in is renewed
    m.renewing = false
    ensureFailoverState()
    m.top.ready = true
    m.clock = createObject("roTimespan")
    while true
        timeout = 0
        if m.pending.count() > 0 or hasDeferredProbes() then timeout = nextTimeoutMs()
        msg = wait(timeout, m.port)
        t = type(msg)
        if t = "roSGNodeEvent"
            field = msg.getField()
            if field = "session"
                onSessionUpdated(msg.getData())
            else if field = "request"
                send(msg.getData(), false)
            end if
        else if t = "roUrlEvent"
            finish(msg)
        end if
        if m.pending.count() > 0 or hasDeferredProbes() then giveUpOnSilent()
    end while
end sub

sub onSessionUpdated(nextSession as dynamic)
    ensureFailoverState()
    prev = currentSession()
    prevOrigin = ""
    prevServerId = ""
    prevRefresh = ""
    if prev <> invalid
        if isText(prev.origin) then prevOrigin = prev.origin
        if isText(prev.serverId) then prevServerId = prev.serverId
        if isText(prev.refreshToken) then prevRefresh = prev.refreshToken
    end if
    nextOrigin = ""
    nextServerId = ""
    nextRefresh = ""
    if nextSession <> invalid
        if isText(nextSession.origin) then nextOrigin = nextSession.origin
        if isText(nextSession.serverId) then nextServerId = nextSession.serverId
        if isText(nextSession.refreshToken) then nextRefresh = nextSession.refreshToken
    end if
    m.session = nextSession
    m.sessionSynced = true
    serverBoundary = (nextOrigin <> prevOrigin or nextServerId <> prevServerId or (prevRefresh <> "" and nextRefresh = ""))
    if serverBoundary
        oldEpoch = m.sessionEpoch
        m.sessionEpoch = oldEpoch + 1
        m.consecutiveFailures = 0
        if m.failingOver = true and (nextServerId <> m.failoverServerId or nextRefresh = "")
            abortFailover()
        end if
        abortRenewal()
        abortSessionRequests(oldEpoch)
    else if prevRefresh <> nextRefresh and m.renewing = true
        m.sessionEpoch = m.sessionEpoch + 1
        abortRenewal()
    end if
end sub

sub abortRenewal()
    cancelRenewal()
    held = m.waiting
    m.waiting = []
    for each req in held
        answer(req, {ok: false, status: 0, error: {code: "session_changed", message: "The server session changed.", retry: false}})
    end for
end sub

' A renewal under way is given up, its answer never read. The requests waiting for it go on waiting:
' the caller answers them or renews again. Nothing is lost when it renews again, because the renewal's
' request id is kept and the server answers the same id with the same new token.
sub cancelRenewal()
    ensureFailoverState()
    for each key in m.pending.keys()
        p = m.pending[key]
        if p <> invalid and (p.renewal = true or p.check = true)
            cancelTransfer(p.xfer)
            m.pending.delete(key)
        end if
    end for
    m.renewing = false
    m.renewalEpoch = -1
    m.renewalServerId = ""
    m.renewalOrigin = ""
end sub

sub abortSessionRequests(oldEpoch as integer)
    for each key in m.pending.keys()
        p = m.pending[key]
        if p <> invalid and p.isSessionReq = true and p.sessionEpoch <> invalid and p.sessionEpoch <= oldEpoch
            cancelTransfer(p.xfer)
            if isText(p.destFile) and p.destFile <> "" then DeleteFile(p.destFile)
            m.pending.delete(key)
            answer(p.req, {ok: false, status: 0, error: {code: "session_changed", message: "The server session changed.", retry: false}})
        end if
    end for
end sub

function currentSession() as dynamic
    if m.sessionSynced = true then return m.session
    if m.top <> invalid then return m.top.session
    return invalid
end function

function nextRequestUuid() as string
    if m.deviceInfo = invalid then m.deviceInfo = createObject("roDeviceInfo")
    return m.deviceInfo.getRandomUUID()
end function

sub taskLog(level as string, area as string, message as string)
    if m.top <> invalid
        m.top.logEntry = {level: level, area: area, message: message}
    end if
end sub

sub cancelTransfer(xfer as object)
    if xfer = invalid then return
    if type(xfer) = "roUrlTransfer"
        xfer.asyncCancel()
    else if type(xfer) = "roAssociativeArray" and xfer.asyncCancel <> invalid
        xfer.asyncCancel()
    end if
end sub

function isCandidateLaunched(probe as object, idx as integer) as boolean
    if probe = invalid then return true
    if probe.launched <> invalid then return probe.launched[idx.toStr()] = true
    return idx < probe.nextIdx
end function

function hasUnlaunchedCandidates(probe as object) as boolean
    if probe = invalid then return false
    for idx = 0 to probe.queue.count() - 1
        if not isCandidateLaunched(probe, idx) then return true
    end for
    return false
end function

function isCandidateDeferred(probe as object, idx as integer, now as integer) as boolean
    origin = probe.queue[idx]
    return (not isHttpsOrigin(origin)) and hasEarlierHttpsPending(probe, idx) and (now - probe.started) < httpsHeadStartMs()
end function

function hasDeferredProbes() as boolean
    ensureFailoverState()
    for each probe in m.activeProbes
        if probe <> invalid and not probe.done and probe.active.count() < probe.fanout and hasUnlaunchedCandidates(probe)
            return true
        end if
    end for
    return false
end function

function nextTimeoutMs() as integer
    ensureFailoverState()
    now = m.clock.totalMilliseconds()
    best = 1000
    for each key in m.pending.keys()
        p = m.pending[key]
        if p <> invalid
            limit = defaultTimeoutMs()
            if p.timeoutMs <> invalid and p.timeoutMs > 0 then limit = p.timeoutMs
            leftMs = (p.started + limit) - now
            if leftMs < best then best = leftMs
        end if
    end for
    for each probe in m.activeProbes
        if probe <> invalid and not probe.done and probe.active.count() < probe.fanout
            for idx = 0 to probe.queue.count() - 1
                if not isCandidateLaunched(probe, idx) and not isHttpsOrigin(probe.queue[idx]) and hasEarlierHttpsPending(probe, idx)
                    leftMs = (probe.started + httpsHeadStartMs()) - now
                    if leftMs < best then best = leftMs
                    exit for
                end if
            end for
        end if
    end for
    if best < 50 then best = 50
    return best
end function

' Roku's transfers have no time limit of their own. Route probes time out in 3.5 seconds so dead
' LAN/IPv6 routes never stall connection; regular requests time out in 20 seconds.
sub giveUpOnSilent()
    ensureFailoverState()
    now = m.clock.totalMilliseconds()
    for each key in m.pending.keys()
        p = m.pending[key]
        if p = invalid then continue for
        limit = defaultTimeoutMs()
        if p.timeoutMs <> invalid and p.timeoutMs > 0 then limit = p.timeoutMs
        if now - p.started >= limit
            cancelTransfer(p.xfer)
            if isText(p.destFile) and p.destFile <> "" then DeleteFile(p.destFile)
            m.pending.delete(key)
            if p.probe <> invalid
                onProbeReply(p, key, 0, invalid)
            else if p.failoverStep <> invalid
                onFailoverServicesReply(p, 0, invalid, invalid)
            else if p.renewal = true
                renewed(p, 0, invalid)
            else
                if p.isSessionReq = true
                    if (p.sessionEpoch <> invalid and p.sessionEpoch <> m.sessionEpoch)
                        answer(p.req, {ok: false, status: 0, error: {code: "session_changed", message: "The server session changed.", retry: false}})
                        continue for
                    end if
                    if handleSessionNetworkFailure(p.req, p.targetOrigin) then continue for
                end if
                answer(p.req, {ok: false, status: 0, error: {code: "unreachable", message: "The server could not be reached.", retry: true}})
            end if
        end if
    end for
    pumpDeferredProbes()
end sub

sub pumpDeferredProbes()
    ensureFailoverState()
    if m.activeProbes.count() = 0 then return
    snapshot = []
    snapshot.append(m.activeProbes)
    for each probe in snapshot
        if probe <> invalid and not probe.done then pumpProbe(probe)
    end for
end sub

' --- Concurrent Happy Eyeballs route probing (2-3 transfers at once on m.port, 3.5s timeout) ---

function probeMatches(status as integer, data as dynamic, expectedServerId as string) as boolean
    if expectedServerId <> ""
        return serverAnswer(status, data, expectedServerId) = "same"
    end if
    return status = 200 and type(data) = "roAssociativeArray" and isText(data.id) and data.id <> "" and data.apiMajor <> invalid
end function

' Returns true when any higher-priority (earlier index) HTTPS candidate in this probe has not yet
' failed or timed out, so cleartext HTTP can never silently downgrade an in-flight HTTPS route.
function hasEarlierHttpsPending(probe as object, idx as integer) as boolean
    if probe = invalid then return false
    for each k in probe.active.keys()
        entry = probe.active[k]
        if entry <> invalid and entry.idx < idx and isHttpsOrigin(entry.origin) then return true
    end for
    j = 0
    while j < idx and j < probe.queue.count()
        if not isCandidateLaunched(probe, j) and isHttpsOrigin(probe.queue[j]) then return true
        j = j + 1
    end while
    return false
end function

sub removeActiveProbe(probe as dynamic)
    ensureFailoverState()
    if probe = invalid then return
    kept = []
    for each item in m.activeProbes
        if item <> invalid and not item.done and item.id <> probe.id
            kept.push(item)
        end if
    end for
    m.activeProbes = kept
end sub

sub startProbe(req as object, failover as dynamic)
    ensureFailoverState()
    addresses = dedupeAddresses(req.probeAddresses)
    expectedId = ""
    if isText(req.expectedServerId) then expectedId = req.expectedServerId
    timeoutMs = probeTimeoutMs()
    if req.timeoutMs <> invalid and req.timeoutMs > 0 then timeoutMs = req.timeoutMs
    fanout = probeFanout()
    if req.fanout <> invalid and req.fanout > 0 then fanout = req.fanout
    m.nextProbeId = m.nextProbeId + 1
    probe = {
        id: m.nextProbeId,
        req: req,
        failover: failover,
        queue: addresses,
        nextIdx: 0,
        launched: {},
        active: {},
        expectedServerId: expectedId,
        timeoutMs: timeoutMs,
        fanout: fanout,
        started: m.clock.totalMilliseconds(),
        fallbackWinner: invalid,
        done: false
    }
    if failover <> invalid then m.failoverProbe = probe
    if addresses.count() = 0
        finishProbe(probe, false, "", invalid)
        return
    end if
    m.activeProbes.push(probe)
    pumpProbe(probe)
end sub

sub pumpProbe(probe as object)
    if probe = invalid or probe.done then return
    now = m.clock.totalMilliseconds()
    idx = 0
    while not probe.done and probe.active.count() < probe.fanout and idx < probe.queue.count()
        if not isCandidateLaunched(probe, idx)
            ' Give higher-priority HTTPS candidates a brief head-start before sending cleartext HTTP,
            ' without stalling later HTTPS candidates behind a deferred HTTP entry.
            if not isCandidateDeferred(probe, idx, now)
                origin = probe.queue[idx]
                probe.launched[idx.toStr()] = true
                if idx >= probe.nextIdx then probe.nextIdx = idx + 1
                x = newTransfer(origin + "/v1/system")
                if x.asyncGetToString()
                    key = x.getIdentity().toStr()
                    probe.active[key] = {xfer: x, origin: origin, idx: idx}
                    m.pending[key] = {xfer: x, probe: probe, probeOrigin: origin, probeIdx: idx, started: now, timeoutMs: probe.timeoutMs}
                end if
            end if
        end if
        idx = idx + 1
    end while
    if not probe.done and probe.fallbackWinner <> invalid and not hasEarlierHttpsPending(probe, probe.fallbackWinner.idx)
        winner = probe.fallbackWinner
        probe.done = true
        cancelProbeLosers(probe)
        finishProbe(probe, true, winner.origin, winner.data)
        return
    end if
    if not probe.done and probe.active.count() = 0 and not hasUnlaunchedCandidates(probe)
        finishProbe(probe, false, "", invalid)
    end if
end sub

sub cancelProbeLosers(probe as object)
    if probe = invalid then return
    for each loserKey in probe.active.keys()
        loser = probe.active[loserKey]
        probe.active.delete(loserKey)
        m.pending.delete(loserKey)
        if loser <> invalid and loser.xfer <> invalid
            cancelTransfer(loser.xfer)
        else
            cancelTransfer(loser)
        end if
    end for
end sub

sub onProbeReply(p as object, key as string, status as integer, data as dynamic)
    probe = p.probe
    if probe = invalid or probe.done then return
    probe.active.delete(key)
    if probeMatches(status, data, probe.expectedServerId)
        idx = 0
        if p.probeIdx <> invalid then idx = p.probeIdx
        if isHttpsOrigin(p.probeOrigin) or not hasEarlierHttpsPending(probe, idx)
            probe.done = true
            cancelProbeLosers(probe)
            finishProbe(probe, true, p.probeOrigin, data)
            return
        end if
        ' Hold cleartext HTTP match as fallback until all higher-priority HTTPS candidates finish.
        if probe.fallbackWinner = invalid or idx < probe.fallbackWinner.idx
            probe.fallbackWinner = {origin: p.probeOrigin, data: data, idx: idx}
        end if
    end if
    pumpProbe(probe)
end sub

sub finishProbe(probe as object, ok as boolean, winnerOrigin as string, data as dynamic)
    probe.done = true
    removeActiveProbe(probe)
    if probe.failover <> invalid
        m.failoverProbe = invalid
        onFailoverProbeDone(ok, winnerOrigin, probe.failover)
        return
    end if
    if ok
        answer(probe.req, {ok: true, status: 200, origin: winnerOrigin, data: data})
    else
        answer(probe.req, {ok: false, status: 0, error: {code: "unreachable", message: "The server could not be reached.", retry: true}})
    end if
end sub

' --- Mid-session route failover (saved alternates -> Portico Services refresh -> unreachable) ---

function handleSessionNetworkFailure(req as object, failedOrigin as string) as boolean
    ensureFailoverState()
    s = currentSession()
    if s = invalid or s.origin = invalid or s.origin = "" or s.serverId = invalid or s.serverId = "" then return false
    ' Route already switched since this request was dispatched: replay once on the new route.
    if failedOrigin <> "" and failedOrigin <> s.origin and req.failoverRetried <> true
        req.failoverRetried = true
        send(req, false)
        return true
    end if
    ' Anti-loop guard: a request already replayed after failover never triggers another failover.
    if req.failoverRetried = true then return false
    ' Single-flight guard: concurrent failures on the dead origin join the active failover queue.
    if m.failingOver = true
        if m.failoverOrigin = s.origin
            m.failoverWaiting.push(req)
            return true
        end if
        return false
    end if
    m.consecutiveFailures = m.consecutiveFailures + 1
    if m.consecutiveFailures < failoverThreshold() and req.failoverImmediate <> true then return false
    ' Cooldown guard: do not storm alternates or Services when the network is genuinely down.
    now = m.clock.totalMilliseconds()
    if now - m.lastFailoverFailedAt < failoverCooldownMs() then return false
    alternates = alternateAddresses(s.addresses, s.origin)
    hasPortico = (storeRead("porticoRefresh") <> "" and storeRead("porticoAccountId") <> "")
    if alternates.count() = 0 and not hasPortico then return false
    m.failingOver = true
    m.failoverOrigin = s.origin
    m.failoverServerId = s.serverId
    m.failoverWaiting = [req]
    m.failoverTried = {}
    m.failoverTried[s.origin] = true
    if alternates.count() > 0
        for each addr in alternates
            m.failoverTried[addr] = true
        end for
        startProbe({probeAddresses: alternates, expectedServerId: s.serverId, timeoutMs: probeTimeoutMs()}, {phase: "saved", serverId: s.serverId})
    else
        startFailoverServicesRefresh()
    end if
    return true
end function

sub onFailoverProbeDone(ok as boolean, winnerOrigin as string, failover as object)
    ensureFailoverState()
    if not m.failingOver then return
    if ok and winnerOrigin <> ""
        s = currentSession()
        if s = invalid or s.serverId <> failover.serverId
            finishFailoverFailed()
            return
        end if
        baseAddrs = s.addresses
        if failover.freshAddresses <> invalid then baseAddrs = failover.freshAddresses
        adoptFailoverRoute(winnerOrigin, baseAddrs)
        return
    end if
    if failover.phase = "saved"
        startFailoverServicesRefresh()
    else
        finishFailoverFailed()
    end if
end sub

sub startFailoverServicesRefresh()
    ensureFailoverState()
    accountId = storeRead("porticoAccountId")
    refreshToken = storeRead("porticoRefresh")
    if accountId = "" or refreshToken = ""
        finishFailoverFailed()
        return
    end if
    now& = m.clock.totalMilliseconds()
    if m.servicesBlockedUntil > 0& and now& < m.servicesBlockedUntil
        finishFailoverFailed()
        return
    end if
    listToken = storeRead("porticoListToken:" + accountId)
    listVersion = storeRead("porticoListVersion:" + accountId)
    if listToken <> "" and listVersion <> ""
        x = newTransfer(services() + serverListCheckPath(listToken, listVersion))
        if x.asyncGetToString()
            key = x.getIdentity().toStr()
            m.failoverTransferKey = key
            m.pending[key] = {xfer: x, failoverStep: "check", accountId: accountId, expectedVersion: listVersion, started: m.clock.totalMilliseconds(), timeoutMs: servicesFailoverTimeoutMs()}
            return
        end if
        finishFailoverFailed()
        return
    end if
    sendFailoverAccountRefresh(accountId)
end sub

sub sendFailoverAccountRefresh(accountId as string)
    refreshToken = storeRead("porticoRefresh")
    if refreshToken = ""
        finishFailoverFailed()
        return
    end if
    x = newTransfer(services() + "/v1/sessions/refresh")
    if x.asyncPostFromString(formatJson({refreshToken: refreshToken}))
        key = x.getIdentity().toStr()
        m.failoverTransferKey = key
        m.pending[key] = {xfer: x, failoverStep: "refresh", accountId: accountId, started: m.clock.totalMilliseconds(), timeoutMs: servicesFailoverTimeoutMs()}
        return
    end if
    finishFailoverFailed()
end sub

sub onFailoverServicesReply(p as object, status as integer, data as dynamic, msg as dynamic)
    ensureFailoverState()
    m.failoverTransferKey = ""
    if not m.failingOver then return
    retryAfter = 0
    if msg <> invalid then retryAfter = parseRetryAfter(responseHeader(msg, "Retry-After"))
    if (status = 429 or status = 503) and retryAfter > 0
        m.servicesBlockedUntil = (1& * m.clock.totalMilliseconds()) + (1& * retryAfter * 1000&)
    end if
    if p.failoverStep = "check"
        if isServerListUnchanged({status: status, data: data}, p.expectedVersion)
            ' Services reports no list change since our last fetch: no new WAN IP is published yet.
            finishFailoverFailed()
            return
        end if
        if status = 200 or status = 404
            if status = 404
                cleared = {}
                cleared["porticoListToken:" + p.accountId] = ""
                storeWrite(cleared)
            end if
            sendFailoverAccountRefresh(p.accountId)
            return
        end if
        finishFailoverFailed()
        return
    else if p.failoverStep = "refresh"
        if status = 200 and type(data) = "roAssociativeArray" and isText(data.accessToken) and data.accessToken <> ""
            if isText(data.refreshToken) and data.refreshToken <> "" then storeWrite({porticoRefresh: data.refreshToken})
            x = newTransfer(services() + "/v1/servers?signature=rsa")
            x.addHeader("Authorization", "Bearer " + data.accessToken)
            if x.asyncGetToString()
                key = x.getIdentity().toStr()
                m.failoverTransferKey = key
                m.pending[key] = {xfer: x, failoverStep: "servers", accountId: p.accountId, started: m.clock.totalMilliseconds(), timeoutMs: servicesFailoverTimeoutMs()}
                return
            end if
        end if
        finishFailoverFailed()
        return
    else if p.failoverStep = "servers"
        if status >= 200 and status < 300
            if listCheck(data, p.accountId) = ""
                listed = listedServers(data.list.payload)
                cached = {}
                cached["porticoListCache:" + p.accountId] = formatJson(compactListedServers(listed))
                storeWrite(cached)
                freshAddrs = []
                for each server in listed
                    if server.serverId = m.failoverServerId
                        freshAddrs = dedupeAddresses(server.addresses)
                        exit for
                    end if
                end for
                untried = []
                for each addr in freshAddrs
                    if m.failoverTried[addr] = invalid
                        m.failoverTried[addr] = true
                        untried.push(addr)
                    end if
                end for
                if untried.count() > 0
                    startProbe({probeAddresses: untried, expectedServerId: m.failoverServerId, timeoutMs: probeTimeoutMs()}, {phase: "services", serverId: m.failoverServerId, freshAddresses: freshAddrs})
                    return
                end if
            end if
        end if
        finishFailoverFailed()
    end if
end sub

sub adoptFailoverRoute(newOrigin as string, candidateAddresses as dynamic)
    ensureFailoverState()
    s = currentSession()
    if s = invalid or s.serverId <> m.failoverServerId
        finishFailoverFailed()
        return
    end if
    ' a renewal is tied to the address it was asked at: its answer would no longer count, and every
    ' signed-in request waits for it, so it is asked again at the new address
    renewAgain = (m.renewing = true)
    if renewAgain then cancelRenewal()
    addrs = normalizeCandidateAddresses(newOrigin, candidateAddresses)
    s.origin = newOrigin
    s.addresses = addrs
    m.session = s
    m.top.session = s
    m.top.routeChanged = {origin: newOrigin, addresses: addrs, serverId: s.serverId}
    m.consecutiveFailures = 0
    m.failingOver = false
    m.failoverOrigin = ""
    m.failoverServerId = ""
    m.failoverTried = {}
    m.failoverProbe = invalid
    m.failoverTransferKey = ""
    held = m.failoverWaiting
    m.failoverWaiting = []
    if renewAgain then renew()       ' before the held requests, which then wait for the new token
    for each req in held
        req.failoverRetried = true
        send(req, false)
    end for
end sub

sub finishFailoverFailed()
    ensureFailoverState()
    m.failingOver = false
    m.failoverOrigin = ""
    m.failoverServerId = ""
    m.failoverTried = {}
    m.failoverProbe = invalid
    m.failoverTransferKey = ""
    m.consecutiveFailures = 0
    m.lastFailoverFailedAt = m.clock.totalMilliseconds()
    held = m.failoverWaiting
    m.failoverWaiting = []
    for each req in held
        answer(req, {ok: false, status: 0, error: {code: "unreachable", message: "The server could not be reached.", retry: true}})
    end for
end sub

sub abortFailover()
    ensureFailoverState()
    if m.failoverProbe <> invalid
        m.failoverProbe.done = true
        removeActiveProbe(m.failoverProbe)
        cancelProbeLosers(m.failoverProbe)
        m.failoverProbe = invalid
    end if
    if m.failoverTransferKey <> "" and m.pending[m.failoverTransferKey] <> invalid
        cancelTransfer(m.pending[m.failoverTransferKey].xfer)
        m.pending.delete(m.failoverTransferKey)
    end if
    m.failoverTransferKey = ""
    m.failingOver = false
    m.failoverOrigin = ""
    m.failoverServerId = ""
    m.failoverTried = {}
    held = m.failoverWaiting
    m.failoverWaiting = []
    for each req in held
        answer(req, {ok: false, status: 0, error: {code: "unreachable", message: "The server could not be reached.", retry: true}})
    end for
end sub

function responseHeader(msg as dynamic, wanted as string) as string
    if msg = invalid then return ""
    headers = invalid
    if type(msg) = "roUrlEvent"
        headers = msg.getResponseHeaders()
    else if type(msg) = "roAssociativeArray"
        if msg.getResponseHeaders <> invalid
            headers = msg.getResponseHeaders()
        else if msg.headers <> invalid
            headers = msg.headers
        end if
    end if
    if type(headers) <> "roAssociativeArray" then return ""
    low = lcase(wanted)
    for each k in headers
        if lcase(k) = low
            v = headers[k]
            if isText(v) then return v
            if v <> invalid then return v.toStr()
        end if
    end for
    return ""
end function

sub send(req as object, retried as boolean)
    ensureFailoverState()
    if type(req.probeAddresses) = "roArray" and req.probeAddresses.count() > 0
        startProbe(req, invalid)
        return
    end if
    s = currentSession()
    ' A sign-in request names its own server; everything else goes to the one signed in to.
    origin = req.origin
    isSessionReq = (origin = invalid or origin = "")
    if isSessionReq
        if s = invalid or s.origin = invalid or s.origin = ""
            answer(req, {ok: false, status: 0, error: {code: "no_server", message: "No server is chosen."}})
            return
        end if
        if m.failingOver = true and req.public <> true
            m.failoverWaiting.push(req)
            return
        end if
        origin = s.origin
    end if
    if m.renewing and req.public <> true
        m.waiting.push(req)
        return
    end if
    destFile = ""
    if isText(req.destFile) and req.destFile <> "" then destFile = req.destFile
    isFileReq = (destFile <> "")
    if isFileReq
        accept = "image/jpeg"
        if isText(req.accept) and req.accept <> "" then accept = req.accept
        x = newFileTransfer(origin + req.path, accept)
    else
        x = newTransfer(origin + req.path)
    end if
    sentToken = ""
    usedSessionToken = false
    if req.token <> invalid and req.token <> ""
        x.addHeader("Authorization", "Bearer " + req.token)
        sentToken = req.token
    else if req.public <> true and s <> invalid
        usedSessionToken = true
        if isText(s.accessToken) and s.accessToken <> ""
            x.addHeader("Authorization", "Bearer " + s.accessToken)
            sentToken = s.accessToken
        end if
    end if
    if req.ifMatch <> invalid and req.ifMatch <> "" then x.addHeader("If-Match", req.ifMatch)
    method = req.method
    body = ""
    if req.body <> invalid then body = formatJson(req.body)
    started = false
    if isFileReq
        started = x.asyncGetToFile(destFile)
    else if method = "GET"
        started = x.asyncGetToString()
    else
        if method = "POST"
            key = req.key
            if key = invalid or key = "" then key = nextRequestUuid()
            req.key = key
            x.addHeader("Idempotency-Key", key)
        else
            x.setRequest(method)
        end if
        started = x.asyncPostFromString(body)
    end if
    if not started
        if isFileReq then DeleteFile(destFile)
        if isSessionReq and handleSessionNetworkFailure(req, origin) then return
        answer(req, {ok: false, status: 0, error: {code: "unreachable", message: "The server could not be reached.", retry: true}})
        return
    end if
    timeoutMs = defaultTimeoutMs()
    if req.timeoutMs <> invalid and req.timeoutMs > 0 then timeoutMs = req.timeoutMs
    reqServerId = ""
    if isSessionReq and s <> invalid and isText(s.serverId) then reqServerId = s.serverId
    m.pending[x.getIdentity().toStr()] = {xfer: x, req: req, retried: retried, started: m.clock.totalMilliseconds(), timeoutMs: timeoutMs, isSessionReq: isSessionReq, targetOrigin: origin, sessionEpoch: m.sessionEpoch, serverId: reqServerId, sentToken: sentToken, usedSessionToken: usedSessionToken, destFile: destFile}
end sub

sub finish(msg as object)
    key = msg.getSourceIdentity().toStr()
    p = m.pending[key]
    if p = invalid then return
    m.pending.delete(key)
    status = msg.getResponseCode()
    if status < 0 then status = 0
    isFileReq = (isText(p.destFile) and p.destFile <> "")
    data = invalid
    if not isFileReq
        text = msg.getString()
        if text <> invalid and text <> "" then data = parseJson(text)
    else if status < 200 or status >= 300
        DeleteFile(p.destFile)
    end if
    if p.probe <> invalid
        onProbeReply(p, key, status, data)
        return
    end if
    if p.failoverStep <> invalid
        onFailoverServicesReply(p, status, data, msg)
        return
    end if
    if p.check = true
        checked(p, status, data)
        return
    end if
    if p.renewal = true
        renewed(p, status, data)
        return
    end if
    if p.isSessionReq = true
        ensureFailoverState()
        if (p.sessionEpoch <> invalid and p.sessionEpoch <> m.sessionEpoch)
            if isFileReq then DeleteFile(p.destFile)
            answer(p.req, {ok: false, status: 0, error: {code: "session_changed", message: "The server session changed.", retry: false}})
            return
        end if
        curS = currentSession()
        if isText(p.serverId) and p.serverId <> "" and (curS = invalid or curS.serverId <> p.serverId)
            if isFileReq then DeleteFile(p.destFile)
            answer(p.req, {ok: false, status: 0, error: {code: "session_changed", message: "The server session changed.", retry: false}})
            return
        end if
        if status > 0
            m.consecutiveFailures = 0
        else
            if handleSessionNetworkFailure(p.req, p.targetOrigin) then return
        end if
    end if
    if status = 401 and p.req.public <> true and not p.retried
        s = currentSession()
        if p.usedSessionToken = true and s <> invalid and isText(s.accessToken) and s.accessToken <> "" and p.sentToken <> s.accessToken
            ' Another request already rotated the session access token while this one was in flight.
            p.req.retriedAfterRenewal = true
            send(p.req, true)
            return
        end if
        ' The access token ran out: renew once, then send this again.
        p.req.retriedAfterRenewal = true
        m.waiting.push(p.req)
        renew()
        return
    end if
    if status >= 200 and status < 300 and p.req.path = "/v1/servers?signature=rsa"
        checkErr = listCheck(data, listAccount(p.req))
        if checkErr = "unknown_key"
            answer(p.req, {ok: false, status: status, error: {code: "list_key_unknown", message: "Update Portico on this TV to check your server list.", retry: false}})
        else if checkErr <> ""
            ' Portico Services' list of the account's servers must hold its second signature (roRSA works only on
            ' a task's thread, so it is checked here): the screens never see a list that does not
            answer(p.req, {ok: false, status: status, error: {code: "list_unchecked", message: "This TV could not check the list of servers from Portico Services. Try again later.", retry: true}})
        else
            answer(p.req, {ok: true, status: status, data: data})
        end if
    else if status >= 200 and status < 300
        keepAccountSignIn(p.req, data)
        if isFileReq
            answer(p.req, {ok: true, status: status, data: {file: p.destFile}})
        else
            answer(p.req, {ok: true, status: status, data: data})
        end if
    else
        err = {code: "unreachable", message: "The server could not be reached.", retry: true}
        if status > 0 then err = {code: "http_" + status.toStr(), message: "The server could not do that.", retry: (status = 429 or status >= 500)}
        out = {ok: false, status: status, error: serverError(data, err)}
        retryAfter = parseRetryAfter(responseHeader(msg, "Retry-After"))
        if retryAfter > 0 then out.retryAfterSeconds = retryAfter
        answer(p.req, out)
    end if
end sub

' The error a reply carries, over `standard` for whatever it leaves out. Portico sends an object with a
' code and a sentence; a proxy or a tunnel in front of the server may send text, a list or nothing, and
' the screens read error.code and error.message as words.
function serverError(data as dynamic, standard as object) as object
    if type(data) <> "roAssociativeArray" or type(data.error) <> "roAssociativeArray" then return standard
    err = data.error
    if not isText(err.code) then err.code = standard.code
    if not isText(err.message) or err.message = "" then err.message = standard.message
    if err.requestId <> invalid and not isText(err.requestId) then err.requestId = invalid
    return err
end function

' Portico Services gives a new refresh token with every renewal of the account's sign-in, and the old
' one stops working soon after. It is kept here, before any screen hears of it: the screen that asked
' may have closed. Not when another account has signed in since, or this one has signed out.
sub keepAccountSignIn(req as object, data as dynamic)
    if req.path <> "/v1/sessions/refresh" or req.origin <> services() then return
    if type(data) <> "roAssociativeArray" or not isText(data.refreshToken) or data.refreshToken = "" then return
    if type(req.body) <> "roAssociativeArray" or req.body.refreshToken <> storeRead("porticoRefresh") then return
    storeWrite({porticoRefresh: data.refreshToken})
end sub

sub answer(req as object, result as object)
    if not result.ok
        ' the app's log: the route, the status, the server's error code and its request id
        method = "GET"
        if isText(req.method) and req.method <> "" then method = req.method
        path = "/v1/system"
        if isText(req.path) and req.path <> "" then path = req.path
        said = method + " " + path + " answered " + result.status.toStr()
        if result.error <> invalid and result.error.code <> invalid then said = said + " " + result.error.code
        if result.error <> invalid and result.error.requestId <> invalid then said = said + ", request " + result.error.requestId
        taskLog("warn", "network", said)
    end if
    if req.reply <> invalid then req.reply.result = result
end sub

' Renewal follows the server's rule: the request id is saved before it is sent, so a renewal
' whose answer was lost is asked again with the same id and gets the same new token.
sub renew()
    ensureFailoverState()
    if m.renewing then return
    s = currentSession()
    if s = invalid or s.refreshToken = invalid or s.refreshToken = ""
        ended()
        return
    end if
    ' A sign-in kept before the server's id was: sign in again (nothing in the field holds one).
    if s.serverId = invalid or s.serverId = ""
        ended()
        return
    end if
    m.renewing = true
    m.renewalEpoch = m.sessionEpoch
    m.renewalServerId = s.serverId
    m.renewalOrigin = s.origin
    ' Before the refresh token goes anywhere, the address is asked who it is.
    ' This catches "the address is now another machine or another
    ' server": a home address handed to another computer, a server reinstalled with a new
    ' identity. It does NOT stop an impostor that copies the id from the real server's answer:
    ' the real proof (the server signing a challenge, /v1/system/identity-proof, Ed25519) cannot
    ' be checked in BrightScript, which has no such primitive, and on a plain-HTTP home address
    ' nothing on a Roku can tell a stand-in from the server. The full identity check and trust
    ' in a server's private certificate are not done here.
    x = newTransfer(s.origin + "/v1/system")
    x.asyncGetToString()
    m.pending[x.getIdentity().toStr()] = {xfer: x, renewal: true, check: true, sessionEpoch: m.sessionEpoch, serverId: s.serverId, targetOrigin: s.origin, started: m.clock.totalMilliseconds(), timeoutMs: defaultTimeoutMs()}
end sub

function isRenewalCurrent(p as dynamic) as boolean
    ensureFailoverState()
    if not m.renewing then return false
    if p <> invalid and p.sessionEpoch <> invalid and p.sessionEpoch <> m.sessionEpoch then return false
    if m.renewalEpoch <> m.sessionEpoch then return false
    s = currentSession()
    if s = invalid then return false
    curServerId = ""
    if isText(s.serverId) then curServerId = s.serverId
    curOrigin = ""
    if isText(s.origin) then curOrigin = s.origin
    if p <> invalid and isText(p.serverId) and p.serverId <> "" and p.serverId <> curServerId then return false
    if p <> invalid and isText(p.targetOrigin) and p.targetOrigin <> "" and p.targetOrigin <> curOrigin then return false
    if m.renewalServerId <> "" and m.renewalServerId <> curServerId then return false
    if m.renewalOrigin <> "" and m.renewalOrigin <> curOrigin then return false
    ' Cross-thread fence: if MainScene already switched servers or signed out in the registry
    ' before the roSGNodeEvent("session") was dequeued ahead of a late roUrlEvent, drop it.
    storedServerId = storeRead("serverId")
    if storedServerId <> "" and curServerId <> "" and storedServerId <> curServerId then return false
    if storedServerId <> "" and p <> invalid and isText(p.serverId) and p.serverId <> "" and storedServerId <> p.serverId then return false
    if isText(s.refreshToken) and s.refreshToken <> "" and storeRead("refreshToken") = "" then return false
    return true
end function

' What the address answered: "same" (the server signed in to), "other" (another Portico server),
' "notPortico" (something answers, not as Portico) or "unreachable" (no answer, or a server error).
function serverAnswer(status as integer, data as dynamic, serverId as string) as string
    if status <= 0 or status >= 500 then return "unreachable"
    if status <> 200 or type(data) <> "roAssociativeArray" or getInterface(data.id, "ifString") = invalid or data.apiMajor = invalid then return "notPortico"
    if data.id = serverId then return "same"
    return "other"
end function

sub checked(p as dynamic, status as integer, data as dynamic)
    if not isRenewalCurrent(p) then return
    s = currentSession()
    serverId = ""
    if s <> invalid and s.serverId <> invalid then serverId = s.serverId
    who = serverAnswer(status, data, serverId)
    if who = "same"
        sendRenewal(p)
    else if who = "unreachable"
        renewed(p, 0, invalid)
    else
        ' Not the server signed in to: the refresh token is not sent, and is kept, so the viewer
        ' can try again once the address is right. Waiting requests get the reason.
        m.renewing = false
        m.renewalEpoch = -1
        m.renewalServerId = ""
        m.renewalOrigin = ""
        held = m.waiting
        m.waiting = []
        for each req in held
            answer(req, {ok: false, status: 0, error: {code: "server_changed", message: "This address no longer answers as your server.", retry: true}})
        end for
        m.top.serverChanged = who
    end if
end sub

sub sendRenewal(p as dynamic)
    if not isRenewalCurrent(p) then return
    s = currentSession()
    requestId = storeRead("renewalId")
    if requestId = ""
        requestId = nextRequestUuid()
        storeWrite({renewalId: requestId})
    end if
    x = newTransfer(s.origin + "/v1/auth/refresh")
    x.addHeader("Idempotency-Key", requestId)
    x.asyncPostFromString(formatJson({refreshToken: s.refreshToken, installationId: s.installationId, requestId: requestId}))
    m.pending[x.getIdentity().toStr()] = {xfer: x, renewal: true, sessionEpoch: m.sessionEpoch, serverId: s.serverId, targetOrigin: s.origin, started: m.clock.totalMilliseconds(), timeoutMs: defaultTimeoutMs()}
end sub

sub renewed(p as dynamic, status as integer, data as dynamic)
    if not isRenewalCurrent(p) then return
    m.renewing = false
    m.renewalEpoch = -1
    m.renewalServerId = ""
    m.renewalOrigin = ""
    held = m.waiting
    m.waiting = []
    if status = 200 and type(data) = "roAssociativeArray" and isText(data.accessToken) and data.accessToken <> ""
        s = currentSession()
        s.accessToken = data.accessToken
        if data.refreshToken <> invalid then s.refreshToken = data.refreshToken
        storeWrite({refreshToken: s.refreshToken, renewalId: ""})
        m.session = s
        m.top.session = s
        for each req in held
            send(req, true)
        end for
    else if status = 401 or status = 400
        storeWrite({renewalId: ""})
        for each req in held
            answer(req, {ok: false, status: 401, error: {code: "sign_in_ended", message: "Sign in again."}})
        end for
        ended()
    else if status = 403 and type(data) = "roAssociativeArray" and type(data.error) = "roAssociativeArray"
        ' Not now (outside this account's viewing hours, or away from home): the sign-in stands
        ' and the server's own sentence says why. The same renewal is asked again later.
        for each req in held
            answer(req, {ok: false, status: 403, error: serverError(data, {code: "http_403", message: "The server could not do that.", retry: false})})
        end for
    else
        ' The server was out of reach: the sign-in stands, the waiting requests fail as unreachable.
        for each req in held
            answer(req, {ok: false, status: 0, error: {code: "unreachable", message: "The server could not be reached.", retry: true}})
        end for
    end if
end sub

sub ended()
    m.top.signInEnded = true
end sub

' --- The account's server list: its RSA signature, then its rules; what holds is pinned (_scratch/roku/ACCOUNT-SIGNATURE.md)

' The account the list must belong to: passed in req.accountId by Api.brs to avoid cross-thread
' reply.ctx reads, with a single-read fallback for direct unit-test callers.
function listAccount(req as object) as string
    if isText(req.accountId) then return req.accountId
    if req.reply = invalid then return ""
    ctx = req.reply.ctx
    if ctx = invalid or not isText(ctx.accountId) then return ""
    return ctx.accountId
end function

function listHolds(data as dynamic, accountId as string) as boolean
    return listCheck(data, accountId) = ""
end function

' Returns "" when the RSA signature and list rules hold, "unknown_key" when none of the response's
' signing keys are pinned in this app build (key rotation), or a short failure code otherwise.
function listCheck(data as dynamic, accountId as string) as string
    if type(data) <> "roAssociativeArray" or type(data.list) <> "roAssociativeArray" then return "invalid"
    if not isValidBase64url(data.list.payload) then return "invalid"
    if len(data.list.payload) > 1400000 then return "invalid"     ' more than 1 MiB of payload, as client-core refuses
    sigs = rsaSignaturesOf(data)
    if sigs.count() = 0 then return "invalid"
    knownSigs = []
    seenIds = []
    for each sig in sigs
        seenIds.push(sig.keyId)
        if isKnownListKey(sig.keyId) then knownSigs.push(sig)
    end for
    if knownSigs.count() = 0
        taskLog("warn", "network", "server list signed with unknown RSA key(s): " + seenIds.join(", "))
        return "unknown_key"
    end if
    payload = base64urlBytes(data.list.payload)
    if payload.count() = 0 or payload.count() > 1048576 then return "invalid"
    digest = digestOf(payload)
    verified = false
    for each sig in knownSigs
        if isValidBase64url(sig.signature)
            if rsaVerifyDigest(sig.keyId, digest, base64urlBytes(sig.signature))
                verified = true
                exit for
            end if
        end if
    end for
    if not verified then return "signature"
    list = parseJson(payload.toAsciiString())
    ' held per account, as the native apps keep it: another account's list does not hold this one back
    held = invalid
    if storeRead("porticoListVersion:" + accountId) <> "" then held = storeRead("porticoListVersion:" + accountId).toFloat()
    if listRules(list, accountId, held, serverIdOf) <> "" then return "rules"
    ' pinned: the version (a lower one is refused from now on), watch token (for free /v1/server-list
    ' checks), and each server's key fingerprint, which a server found on the home network must announce.
    prints = {}
    for each server in list.servers
        prints[server.serverId] = bytesBase64url(digestOf(base64urlBytes(server.publicKey)))
    end for
    pinned = {}
    pinned["porticoListVersion:" + accountId] = list.version.toStr().trim()
    pinned["porticoPrints:" + accountId] = formatJson(prints)
    listToken = listTokenOf(data)
    if listToken <> "" then pinned["porticoListToken:" + accountId] = listToken
    storeWrite(pinned)
    return ""
end function

function digestOf(bytes as object) as object
    return sha256Bytes(bytes)
end function

' A server's id: srv_ + base64url(SHA-256("portico.server.identity.v1" 0x00 + its public key)).
function serverIdOf(publicKey as string) as string
    key = base64urlBytes(publicKey)
    if key.count() <> 32 then return ""     ' an Ed25519 key is 32 bytes
    bytes = createObject("roByteArray")
    bytes.fromAsciiString("portico.server.identity.v1")
    bytes.push(0)
    bytes.append(key)
    return "srv_" + bytesBase64url(digestOf(bytes))
end function
