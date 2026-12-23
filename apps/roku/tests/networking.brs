' Networking unit tests on components/tasks/ApiTask.brs + source/Servers.brs:
'   1. Concurrent Happy Eyeballs route probe fan-out, short 3.5s probe timeout, winner selection,
'      loser asyncCancel(), and server identity validation.
'   2. Retry-After header parsing (delta-seconds + HTTP-date) and ±20% jittered backoff bounds.
'   3. Mid-session route failover (saved alternates -> Portico Services refresh with /v1/server-list
'      check -> routeChanged + request replay) and storm / infinite-loop guards.
' Run via tools/test.sh; nothing here touches a network.

sub main()
    m.failed = 0
    m.passed = 0

    testConcurrentProbeFanoutAndCancellation()
    testProbeIdentityValidation()
    testProbeShortTimeoutVsNormalTimeout()
    testRetryAfterParsingAndHeaderSurfacing()
    testJitteredBackoffAndRetryAfterFloor()
    testMidSessionFailoverSavedAlternates()
    testMidSessionFailoverServicesRefresh()
    testFailoverStormAndLoopGuards()
    testProbeHttpsPreferenceOverCleartextHttp()
    testProbeNoHeadOfLineStallBehindDeferredHttp()
    testColdLaunchImmediateFailover()
    testFailoverDuringRenewal()
    testErrorsThatAreNotPorticos()
    testAccountSignInKept()

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub testConcurrentProbeFanoutAndCancellation()
    fresh("srv_home", "http://lan1.local:32500", [])
    probeReply = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: probeReply,
        probeAddresses: ["http://lan1.local:32500", "http://[fe80::1]:32500", "https://wan.example", "https://relay.example/r/1"],
        expectedServerId: "srv_home",
        timeoutMs: 3500
    }, false)

    check("fan-out launches 3 concurrent /v1/system transfers at once (not 1, not 4)", m.sent.count() = 3 and m.sent[0].url = "http://lan1.local:32500/v1/system" and m.sent[1].url = "http://[fe80::1]:32500/v1/system" and m.sent[2].url = "https://wan.example/v1/system")
    check("all 3 wave-1 transfers are pending on the same port", m.pending.count() = 3)

    ' WAN (index 2) answers first with matching serverId and apiMajor
    reply(2, 200, {id: "srv_home", name: "Home", apiMajor: 1})
    check("first valid match wins and returns winning origin", probeReply.result <> invalid and probeReply.result.ok = true and probeReply.result.origin = "https://wan.example" and probeReply.result.data.id = "srv_home")
    check("loser transfers are cancelled via asyncCancel()", m.sent[0].cancelled = true and m.sent[1].cancelled = true and m.sent[2].cancelled = false)
    check("no pending transfers remain and queued relay was never touched", m.pending.count() = 0 and m.sent.count() = 3)
end sub

sub testProbeIdentityValidation()
    fresh("srv_home", "http://lan1.local:32500", [])
    probeReply = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: probeReply,
        probeAddresses: ["http://impostor.local:32500", "http://notportico.local:32500", "http://err500.local:32500", "https://real.example"],
        expectedServerId: "srv_home",
        timeoutMs: 3500
    }, false)

    check("wave 1 starts 3 candidates", m.sent.count() = 3)
    ' Candidate 0 answers as a DIFFERENT server -> rejected, immediately launches queued candidate 3
    reply(0, 200, {id: "srv_other", name: "Impostor", apiMajor: 1})
    check("wrong serverId is rejected and queued candidate 4 starts immediately", probeReply.result = invalid and m.sent.count() = 4 and m.sent[3].url = "https://real.example/v1/system")
    ' Candidate 1 answers without apiMajor (notPortico) -> rejected
    reply(1, 200, {id: "srv_home", name: "Fake"})
    check("missing apiMajor is rejected as notPortico", probeReply.result = invalid)
    ' Candidate 2 answers 500 -> rejected
    reply(2, 500, {})
    check("500 error is rejected while wave-2 candidate still races", probeReply.result = invalid and m.pending.count() = 1)
    ' Candidate 3 answers as the real server -> wins!
    reply(3, 200, {id: "srv_home", name: "Home", apiMajor: 1})
    check("verified server match on wave 2 succeeds with real origin", probeReply.result <> invalid and probeReply.result.ok = true and probeReply.result.origin = "https://real.example")

    ' All candidates invalid or unreachable -> probe fails with unreachable
    fresh("srv_home", "http://lan1.local:32500", [])
    failReply = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: failReply,
        probeAddresses: ["http://a.local:32500", "http://b.local:32500"],
        expectedServerId: "srv_home",
        timeoutMs: 3500
    }, false)
    reply(0, 200, {id: "srv_wrong", apiMajor: 1})
    reply(1, 0, invalid)
    check("when all candidates fail identity or network checks, probe answers unreachable", failReply.result <> invalid and not failReply.result.ok and failReply.result.status = 0 and failReply.result.error.code = "unreachable")
end sub

sub testProbeShortTimeoutVsNormalTimeout()
    fresh("srv_home", "https://home.example", [])
    normalReply = {result: invalid}
    probeReply = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: normalReply, public: false}, false)
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: probeReply,
        probeAddresses: ["http://blackhole1.local:32500", "http://blackhole2.local:32500", "http://blackhole3.local:32500", "https://relay.example/r/1"],
        expectedServerId: "srv_home",
        timeoutMs: 3500
    }, false)

    check("normal request + 3 wave-1 probes all pending at t=0", m.pending.count() = 4 and m.sent.count() = 4)
    m.nowMs = 3400
    check("nextTimeoutMs tightens to 100ms remaining before 3.5s deadline", nextTimeoutMs() = 100)
    m.nowMs = 3499
    giveUpOnSilent()
    check("nothing cancelled at 3499ms", m.pending.count() = 4 and not m.sent[1].cancelled)

    m.nowMs = 3500
    giveUpOnSilent()
    check("at 3500ms all 3 silent wave-1 probes are cancelled and wave-2 relay starts", m.sent[1].cancelled = true and m.sent[2].cancelled = true and m.sent[3].cancelled = true and m.sent.count() = 5 and m.sent[4].url = "https://relay.example/r/1/v1/system")
    check("normal 20s request is NOT cancelled at 3500ms", normalReply.result = invalid and not m.sent[0].cancelled and m.pending.count() = 2)

    m.nowMs = 3650
    reply(4, 200, {id: "srv_home", name: "Home", apiMajor: 1})
    check("wave-2 relay answers cleanly at 3650ms (vs 60s sequential stall)", probeReply.result <> invalid and probeReply.result.ok = true and probeReply.result.origin = "https://relay.example/r/1")

    m.nowMs = 19999
    giveUpOnSilent()
    check("normal request still alive at 19999ms", normalReply.result = invalid and not m.sent[0].cancelled)

    m.nowMs = 20000
    giveUpOnSilent()
    check("normal request times out at 20000ms", m.sent[0].cancelled = true and normalReply.result <> invalid and not normalReply.result.ok and normalReply.result.error.code = "unreachable")
end sub

sub testRetryAfterParsingAndHeaderSurfacing()
    ' Pure parseRetryAfter checks: delta-seconds
    check("Retry-After integer seconds", parseRetryAfter("30") = 30 and parseRetryAfter(" 120 ") = 120)
    check("Retry-After zero/negative/garbage returns 0", parseRetryAfter("0") = 0 and parseRetryAfter("-5") = 0 and parseRetryAfter("soon") = 0 and parseRetryAfter(invalid) = 0 and parseRetryAfter("") = 0)
    check("Retry-After huge integer clamps safely to 86400", parseRetryAfter("999999999999999999") = 86400 and parseRetryAfter("00000000000000") = 0)

    ' Pure parseRetryAfter checks: HTTP-date (Wed, 24 Sep 2026 01:00:00 GMT = 1790211600)
    nowSec = 1790211600
    check("utcEpochSeconds matches known RFC 9110 timestamp", utcEpochSeconds(2026, 9, 24, 1, 0, 0) = 1790211600&)
    check("Retry-After future HTTP-date computes exact seconds", parseRetryAfter("Wed, 24 Sep 2026 01:00:45 GMT", nowSec) = 45)
    check("Retry-After past HTTP-date returns 0", parseRetryAfter("Wed, 24 Sep 2026 00:59:00 GMT", nowSec) = 0)
    check("Retry-After invalid calendar date (Feb 31) returns 0", parseRetryAfter("Wed, 31 Feb 2026 01:00:45 GMT", nowSec) = 0)
    check("Retry-After far future HTTP-date clamps to 86400", parseRetryAfter("Fri, 25 Sep 2026 05:00:00 GMT", nowSec) = 86400)

    ' ApiTask.finish() surfaces Retry-After on 429 and 503 headers (case-insensitive)
    fresh("srv_home", "https://home.example", [])
    r429 = {result: invalid}
    send({method: "GET", path: "/v1/servers?signature=rsa", origin: "https://web.getportico.tv", public: true, reply: r429}, false)
    replyWithHeaders(0, 429, {error: {code: "rate_limited", message: "Slow down", retry: true}}, {"Retry-After": "75"})
    check("ApiTask surfaces Retry-After integer seconds on 429", r429.result <> invalid and r429.result.status = 429 and r429.result.retryAfterSeconds = 75)

    r503 = {result: invalid}
    send({method: "GET", path: "/v1/server-list/tok?have=1", origin: "https://web.getportico.tv", public: true, reply: r503}, false)
    replyWithHeaders(1, 503, {}, {"retry-after": "180"})
    check("ApiTask surfaces lowercase retry-after on 503 and marks retryable", r503.result <> invalid and r503.result.status = 503 and r503.result.retryAfterSeconds = 180 and r503.result.error.retry = true)

    rNoHdr = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: rNoHdr, public: false}, false)
    replyWithHeaders(2, 503, {}, {})
    check("absent Retry-After header leaves retryAfterSeconds unset", rNoHdr.result <> invalid and rNoHdr.result.status = 503 and rNoHdr.result.retryAfterSeconds = invalid)
end sub

sub testJitteredBackoffAndRetryAfterFloor()
    ' Deterministic ±20% bounds across the 20 -> 40 -> 80 -> 160 -> 300 progression
    check("±20% jitter on 20s is [16, 24]", jitteredSeconds(20, 0.0) = 16 and jitteredSeconds(20, 0.5) = 20 and jitteredSeconds(20, 1.0) = 24)
    check("±20% jitter on 40s is [32, 48]", jitteredSeconds(40, 0.0) = 32 and jitteredSeconds(40, 0.5) = 40 and jitteredSeconds(40, 1.0) = 48)
    check("±20% jitter on 300s is [240, 360]", jitteredSeconds(300, 0.0) = 240 and jitteredSeconds(300, 0.5) = 300 and jitteredSeconds(300, 1.0) = 360)

    ' Randomized samples stay strictly within [16, 24]
    inBounds = true
    for i = 1 to 40
        v = jitteredSeconds(20)
        if v < 16 or v > 24 then inBounds = false
    end for
    check("40 randomized jitteredSeconds(20) draws all stay within ±20% [16..24]", inBounds)

    ' Retry-After floor is never undercut and adds [0, +20%] spread when Retry-After dominates
    check("Retry-After 120s dominates base 20s without undercutting", retryDelaySeconds(20, 120, 0.0) = 120 and retryDelaySeconds(20, 120, 0.5) = 132 and retryDelaySeconds(20, 120, 1.0) = 144)
    check("small Retry-After 10s allows full ±20% jitter around larger base 40s", retryDelaySeconds(40, 10, 0.0) = 32 and retryDelaySeconds(40, 10, 1.0) = 48)
end sub

sub testMidSessionFailoverSavedAlternates()
    fresh("srv_home", "http://lan-dead.local:32500", ["http://lan-dead.local:32500", "https://wan-good.example", "https://relay-backup.example/r/1"])

    ' Failure #1: does NOT trigger failover yet
    r1 = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: r1, public: false}, false)
    reply(0, 0, invalid)
    check("single status=0 failure surfaces unreachable without starting failover", r1.result <> invalid and r1.result.status = 0 and m.failingOver = false and m.sent.count() = 1)

    ' A healthy response resets consecutive failure count back to 0
    rOk = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: rOk, public: false}, false)
    reply(1, 200, {profile: {id: "p1"}})
    check("any status>0 response resets consecutive failure counter", m.consecutiveFailures = 0)

    ' Now simulate 2 consecutive status=0 failures on dead LAN route
    rFail1 = {result: invalid}
    send({method: "GET", path: "/v1/libraries", reply: rFail1, public: false}, false)
    reply(2, -28, invalid)
    check("1st consecutive failure increments counter to 1 and does not failover", m.consecutiveFailures = 1 and rFail1.result <> invalid and m.failingOver = false)

    rFail2 = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: rFail2, public: false}, false)
    reply(3, 0, invalid)
    check("2nd consecutive failure holds request and starts concurrent probe of saved alternates", rFail2.result = invalid and m.failingOver = true and m.sent.count() = 6 and m.sent[4].url = "https://wan-good.example/v1/system" and m.sent[5].url = "https://relay-backup.example/r/1/v1/system")

    ' Another request arriving while failover is running joins the queue (no duplicate failover!)
    rQueued = {result: invalid}
    send({method: "GET", path: "/v1/live/channels", reply: rQueued, public: false}, false)
    check("request arriving mid-failover queues without starting extra transfers", rQueued.result = invalid and m.sent.count() = 6 and m.failoverWaiting.count() = 2)

    ' WAN alternate answers as srv_home -> wins, cancels relay loser, emits routeChanged, replays both held requests!
    reply(4, 200, {id: "srv_home", name: "Home", apiMajor: 1})
    check("failover cancels losing alternate transfer", m.sent[5].cancelled = true)
    check("failover switches session origin and emits routeChanged", m.session.origin = "https://wan-good.example" and m.top.session.origin = "https://wan-good.example" and m.top.routeChanged <> invalid and m.top.routeChanged.origin = "https://wan-good.example" and m.top.routeChanged.addresses[0] = "https://wan-good.example")
    check("failover replays both held requests on the new healthy origin", m.failingOver = false and m.sent.count() = 8 and m.sent[6].url = "https://wan-good.example/v1/home" and m.sent[7].url = "https://wan-good.example/v1/live/channels")

    reply(6, 200, {shelves: []})
    reply(7, 200, {items: []})
    check("replayed requests deliver 200 answers transparently to callers", rFail2.result <> invalid and rFail2.result.ok = true and rQueued.result <> invalid and rQueued.result.ok = true)
end sub

sub testMidSessionFailoverServicesRefresh()
    ' Build a deterministic valid publicKey + matching serverId for listRules()
    pubKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    srvId = serverIdOf(pubKey)

    ' Case A: All saved routes fail, saved listToken returns 204 -> short-circuits Services refresh!
    fresh(srvId, "https://old-wan.example", ["https://old-wan.example", "http://dead-lan.local:32500"])
    m.store["porticorefresh"] = "acct-ref-1"
    m.store["porticoaccountid"] = "acc_1"
    m.store["porticolisttoken:acc_1"] = "watch.mac"
    m.store["porticolistversion:acc_1"] = "7"

    r1 = {result: invalid}
    r2 = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: r1, public: false}, false)
    reply(0, 0, invalid)
    send({method: "GET", path: "/v1/home", reply: r2, public: false}, false)
    reply(1, 0, invalid)
    ' Phase 1 probes dead-lan -> fails
    check("Phase 1 probes saved alternate", m.sent.count() = 3 and m.sent[2].url = "http://dead-lan.local:32500/v1/system")
    reply(2, 0, invalid)
    ' Phase 2 calls free /v1/server-list/watch.mac?have=7
    check("Phase 2 checks free /v1/server-list/{token} before refreshing account token", m.sent.count() = 4 and m.sent[3].url = "https://web.getportico.tv/v1/server-list/watch.mac?have=7")
    reply(3, 204, invalid)
    check("204 unchanged short-circuits Services refresh and surfaces unreachable", m.sent.count() = 4 and not m.failingOver and r2.result <> invalid and r2.result.error.code = "unreachable")

    ' Case B: After cooldown, Services reports list changed (200) -> refreshes token -> RSA-verified list -> probes new WAN IP!
    m.nowMs = 35000
    m.rsaOk = true
    r3 = {result: invalid}
    r4 = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: r3, public: false}, false)
    reply(4, 0, invalid)
    send({method: "GET", path: "/v1/home", reply: r4, public: false}, false)
    reply(5, 0, invalid)
    ' Phase 1 fails
    reply(6, 0, invalid)
    ' Phase 2 check returns 200 {version: 8}
    check("Phase 2 sends /v1/server-list check after cooldown", m.sent[7].url = "https://web.getportico.tv/v1/server-list/watch.mac?have=7")
    reply(7, 200, {version: 8})
    check("changed version triggers POST /v1/sessions/refresh", m.sent.count() = 9 and m.sent[8].url = "https://web.getportico.tv/v1/sessions/refresh")
    reply(8, 200, {accessToken: "svc-acc-2", refreshToken: "acct-ref-2"})
    check("rotated Portico refresh token persisted and GET /v1/servers?signature=rsa requested", m.store["porticorefresh"] = "acct-ref-2" and m.sent.count() = 10 and m.sent[9].url = "https://web.getportico.tv/v1/servers?signature=rsa" and m.sent[9].headers["Authorization"] = "Bearer svc-acc-2")

    payloadObj = {
        kind: "portico.server-list",
        accountId: "acc_1",
        version: 8,
        servers: [{serverId: srvId, publicKey: pubKey, name: "Home", owner: true, addresses: ["https://old-wan.example", "https://new-wan.example"]}]
    }
    b = createObject("roByteArray")
    b.fromAsciiString(formatJson(payloadObj))
    b64 = bytesBase64url(b)
    reply(9, 200, {list: {payload: b64}, listRsa: {keyId: "eSciPMCuwQAE", signature: "AAAA"}, listToken: "watch2.mac", listVersion: 8})

    check("Phase 2 skips already-tried old-wan and probes only fresh https://new-wan.example", m.sent.count() = 11 and m.sent[10].url = "https://new-wan.example/v1/system" and m.store["porticolisttoken:acc_1"] = "watch2.mac" and m.store["porticolistversion:acc_1"] = "8")
    reply(10, 200, {id: srvId, name: "Home", apiMajor: 1})
    check("fresh Services address wins, updates session + routeChanged, and replays held request", m.session.origin = "https://new-wan.example" and m.top.routeChanged.origin = "https://new-wan.example" and m.sent.count() = 12 and m.sent[11].url = "https://new-wan.example/v1/home")
    reply(11, 200, {shelves: ["ok"]})
    check("replayed request succeeds on refreshed WAN IP", r4.result <> invalid and r4.result.ok = true)
end sub

sub testFailoverStormAndLoopGuards()
    ' Cooldown guard: after failover fails, subsequent failures within 30s do not start another failover
    fresh("srv_home", "https://a.example", ["https://a.example", "https://b.example"])
    m.nowMs = 1000
    r1 = {result: invalid}
    r2 = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: r1, public: false}, false)
    reply(0, 0, invalid)
    send({method: "GET", path: "/v1/home", reply: r2, public: false}, false)
    reply(1, 0, invalid)
    ' Alternate b.example fails too
    reply(2, 0, invalid)
    check("failed failover answers unreachable and records cooldown timestamp", r2.result <> invalid and r2.result.error.code = "unreachable" and m.lastFailoverFailedAt = 1000)

    ' 5s later (still inside 30s cooldown): 3 consecutive failures must NOT trigger another probe!
    m.nowMs = 6000
    beforeSent = m.sent.count()
    for i = 0 to 2
        rk = {result: invalid}
        send({method: "GET", path: "/v1/home", reply: rk, public: false}, false)
        reply(beforeSent + i, 0, invalid)
    end for
    check("within 30s cooldown, consecutive failures do not trigger a failover storm", m.sent.count() = beforeSent + 3 and not m.failingOver)

    ' Anti-loop guard: a replayed request (failoverRetried=true) failing with status=0 never loops failover
    fresh("srv_home", "https://a.example", ["https://a.example", "https://b.example"])
    m.consecutiveFailures = 2
    rLoop = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: rLoop, public: false, failoverRetried: true}, false)
    reply(0, 0, invalid)
    check("already-replayed request does not trigger an infinite failover loop", not m.failingOver and rLoop.result <> invalid and rLoop.result.error.code = "unreachable" and m.sent.count() = 1)

    ' Services Retry-After during Phase 2 blocks subsequent Services refreshes for Retry-After seconds
    fresh("srv_home", "https://only.example", ["https://only.example"])
    m.nowMs = 1000
    m.store["porticorefresh"] = "ref"
    m.store["porticoaccountid"] = "acc_1"
    rA = {result: invalid}
    rB = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: rA, public: false}, false)
    reply(0, 0, invalid)
    send({method: "GET", path: "/v1/home", reply: rB, public: false}, false)
    reply(1, 0, invalid)
    check("Phase 2 calls Services refresh when no alternates exist", m.sent.count() = 3 and m.sent[2].url = "https://web.getportico.tv/v1/sessions/refresh")
    replyWithHeaders(2, 503, {}, {"Retry-After": "120"})
    check("Services 503 Retry-After sets servicesBlockedUntil 120s out", m.servicesBlockedUntil = 121000 and rB.result <> invalid and rB.result.error.code = "unreachable")

    ' Even after 30s failover cooldown (at t=40000), Services is still blocked until t=121000!
    m.nowMs = 40000
    rC = {result: invalid}
    rD = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: rC, public: false}, false)
    reply(3, 0, invalid)
    send({method: "GET", path: "/v1/home", reply: rD, public: false}, false)
    reply(4, 0, invalid)
    check("Services Retry-After floor prevents hitting Services early", m.sent.count() = 5 and rD.result <> invalid and rD.result.error.code = "unreachable")

    ' Session switch mid-failover aborts stale failover and cancels in-flight probe
    fresh("srv_home", "https://a.example", ["https://a.example", "https://b.example"])
    rOld1 = {result: invalid}
    rOld2 = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: rOld1, public: false}, false)
    reply(0, 0, invalid)
    send({method: "GET", path: "/v1/home", reply: rOld2, public: false}, false)
    reply(1, 0, invalid)
    check("failover probe in flight for srv_home", m.failingOver = true and m.sent.count() = 3)
    onSessionUpdated({origin: "https://other.example", addresses: ["https://other.example"], serverId: "srv_other", refreshToken: "r2", installationId: "i"})
    check("switching to another server aborts stale failover and cancels probe transfer", not m.failingOver and m.sent[2].cancelled = true and m.session.origin = "https://other.example" and rOld2.result <> invalid and rOld2.result.error.code = "unreachable")
end sub

sub testProbeHttpsPreferenceOverCleartextHttp()
    ' Case 1: demo.getportico.tv style candidates — HTTPS head-start prevents cleartext HTTP from even firing when HTTPS answers promptly
    fresh("", "", [])
    r1 = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: r1,
        probeAddresses: ["https://demo.getportico.tv", "https://demo.getportico.tv:32500", "http://demo.getportico.tv:32500"],
        timeoutMs: 3500
    }, false)
    check("HTTPS candidates start at t=0 while lower-priority cleartext HTTP waits", m.sent.count() = 2 and m.sent[0].url = "https://demo.getportico.tv/v1/system" and m.sent[1].url = "https://demo.getportico.tv:32500/v1/system")
    m.nowMs = 60
    reply(1, 0, invalid)
    check("HTTP still waits while primary HTTPS is within head-start window", m.sent.count() = 2 and r1.result = invalid)
    m.nowMs = 114
    reply(0, 200, {id: "srv_demo", name: "Portico Demo", apiMajor: 1})
    check("HTTPS wins and cleartext HTTP was never sent on the wire", r1.result <> invalid and r1.result.ok = true and r1.result.origin = "https://demo.getportico.tv" and m.sent.count() = 2)

    ' Case 2: Slow HTTPS (450ms) vs fast cleartext HTTP (350ms, started after 300ms head-start) — HTTPS STILL wins!
    fresh("", "", [])
    r2 = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: r2,
        probeAddresses: ["https://slow.example", "http://slow.example:32500"],
        timeoutMs: 3500
    }, false)
    check("slow HTTPS starts alone at t=0", m.sent.count() = 1)
    m.nowMs = 200
    check("nextTimeoutMs wakes at 300ms HTTPS head-start", nextTimeoutMs() = 100)
    m.nowMs = 300
    giveUpOnSilent()
    check("at t=300ms cleartext HTTP fallback launches in parallel", m.sent.count() = 2 and m.sent[1].url = "http://slow.example:32500/v1/system")
    m.nowMs = 350
    reply(1, 200, {id: "srv_slow", name: "Slow", apiMajor: 1})
    check("fast cleartext HTTP match is held as fallback while earlier HTTPS is still in flight", r2.result = invalid and not m.sent[0].cancelled)
    m.nowMs = 450
    reply(0, 200, {id: "srv_slow", name: "Slow", apiMajor: 1})
    check("slower HTTPS reply beats held cleartext HTTP fallback (no downgrade)", r2.result <> invalid and r2.result.ok = true and r2.result.origin = "https://slow.example")

    ' Case 3: Blackholed HTTPS times out at 3500ms -> held HTTP fallback promotes IMMEDIATELY at 3500ms!
    fresh("", "", [])
    r3 = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: r3,
        probeAddresses: ["https://dead.example", "http://dead.example:32500"],
        timeoutMs: 3500
    }, false)
    m.nowMs = 300
    giveUpOnSilent()
    m.nowMs = 360
    reply(1, 200, {id: "srv_http_only", name: "HTTP Only", apiMajor: 1})
    check("HTTP fallback held until blackholed HTTPS times out", r3.result = invalid)
    m.nowMs = 3500
    giveUpOnSilent()
    check("when blackholed HTTPS times out at 3500ms, held HTTP fallback promotes immediately", r3.result <> invalid and r3.result.ok = true and r3.result.origin = "http://dead.example:32500")

    ' Case 4: Fast-failing HTTPS promotes HTTP immediately with zero 300ms wait
    fresh("", "", [])
    r4 = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: r4,
        probeAddresses: ["https://refused.example", "http://refused.example:32500"],
        timeoutMs: 3500
    }, false)
    m.nowMs = 20
    reply(0, 0, invalid)
    check("fast-failing HTTPS starts HTTP fallback immediately at t=20ms", m.sent.count() = 2 and m.sent[1].url = "http://refused.example:32500/v1/system")
    reply(1, 200, {id: "srv_ref", name: "Ref", apiMajor: 1})
    check("HTTP fallback resolves cleanly once HTTPS failed", r4.result <> invalid and r4.result.ok = true and r4.result.origin = "http://refused.example:32500")
end sub

sub testProbeNoHeadOfLineStallBehindDeferredHttp()
    ' [https://a, http://b, https://c] must launch https://c immediately at t=0
    ' instead of stalling behind deferred cleartext http://b for 300ms.
    fresh("", "", [])
    r1 = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: r1,
        probeAddresses: ["https://a.example", "http://b.local:32500", "https://c.example"],
        timeoutMs: 3500
    }, false)
    check("https://c launches immediately at t=0 without stalling behind deferred http://b", m.sent.count() = 2 and m.sent[0].url = "https://a.example/v1/system" and m.sent[1].url = "https://c.example/v1/system")
    m.nowMs = 20
    reply(1, 200, {id: "srv_c", name: "C", apiMajor: 1})
    check("https://c wins at t=20ms, cancels https://a, and never touches http://b", r1.result <> invalid and r1.result.ok = true and r1.result.origin = "https://c.example" and m.sent[0].cancelled = true and m.sent.count() = 2)

    ' When both HTTPS candidates remain silent past the 300ms head-start, deferred http://b launches at t=300ms
    fresh("", "", [])
    r2 = {result: invalid}
    send({
        method: "GET",
        path: "/v1/system",
        public: true,
        reply: r2,
        probeAddresses: ["https://slow-a.example", "http://fallback-b.local:32500", "https://slow-c.example"],
        timeoutMs: 3500
    }, false)
    check("both HTTPS candidates start at t=0 and http://b is deferred", m.sent.count() = 2 and hasDeferredProbes() = true)
    m.nowMs = 200
    check("nextTimeoutMs still wakes at 300ms for deferred http://b", nextTimeoutMs() = 100)
    m.nowMs = 300
    giveUpOnSilent()
    check("deferred http://b launches at t=300ms while HTTPS candidates stay active", m.sent.count() = 3 and m.sent[2].url = "http://fallback-b.local:32500/v1/system")
end sub

sub testColdLaunchImmediateFailover()
    fresh("srv_home", "http://old-lan.local:32500", ["http://old-lan.local:32500", "https://wan.example"])
    rMe = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: rMe, public: false, timeoutMs: 8000, failoverImmediate: true}, false)
    reply(0, 0, invalid)
    check("failoverImmediate triggers saved-alternate probe on first failure", m.failingOver = true and m.sent.count() = 2 and m.sent[1].url = "https://wan.example/v1/system")
    reply(1, 200, {id: "srv_home", name: "Home", apiMajor: 1})
    check("cold-launch failover adopts healthy alternate and replays /v1/me", m.session.origin = "https://wan.example" and m.sent.count() = 3 and m.sent[2].url = "https://wan.example/v1/me")
    reply(2, 200, {profile: {id: "p1", name: "Living Room"}})
    check("replayed /v1/me delivers 200 without reaching unreachable screen", rMe.result <> invalid and rMe.result.ok = true)
end sub

' The address changes while the sign-in is being renewed: the renewal is asked for again at the new one,
' and the requests waiting for it are answered with the new token.
sub testFailoverDuringRenewal()
    fresh("srv_home", "http://lan.local:32500", ["http://lan.local:32500", "https://wan.example"])
    rHome = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: rHome, public: false}, false)
    reply(0, 401, {})
    check("an expired token begins the renewal at the old address", m.renewing = true and m.sent.count() = 2 and m.sent[1].url = "http://lan.local:32500/v1/system")
    m.failoverServerId = "srv_home"
    m.failingOver = true
    adoptFailoverRoute("https://wan.example", ["https://wan.example", "http://lan.local:32500"])
    check("the renewal at the old address is let go and begun again at the new one", m.sent[1].cancelled = true and m.renewing = true and m.sent.count() = 3 and m.sent[2].url = "https://wan.example/v1/system")
    check("the request goes on waiting for the new token", rHome.result = invalid and m.waiting.count() = 1)
    reply(2, 200, {id: "srv_home", name: "Home", apiMajor: 1})
    reply(3, 200, {accessToken: "tok2", refreshToken: "kept2"})
    last = m.sent[m.sent.count() - 1]
    check("and is sent with it, at the new address", m.renewing = false and m.waiting.count() = 0 and last.url = "https://wan.example/v1/home" and last.headers["Authorization"] = "Bearer tok2")
    reply(m.sent.count() - 1, 200, {rows: []})
    check("so the page is answered", rHome.result <> invalid and rHome.result.ok = true)
end sub

' A proxy or a tunnel in front of the server answers in its own shape; the screens read words.
sub testErrorsThatAreNotPorticos()
    for each body in [{error: "Bad gateway"}, {error: ["bad"]}, {error: {code: 502, message: invalid}}, ["bad"], {message: "no"}]
        fresh("srv_home", "https://wan.example", [])
        r = {result: invalid}
        send({method: "GET", path: "/v1/home", reply: r, public: false}, false)
        reply(0, 502, body)
        check("a 502 of " + formatJson(body) + " still gives a code and a sentence", r.result <> invalid and r.result.ok = false and isText(r.result.error.code) and isText(r.result.error.message) and r.result.error.message <> "")
    end for
    fresh("srv_home", "https://wan.example", [])
    r = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: r, public: false}, false)
    reply(0, 409, {error: {code: "conflict", message: "Changed elsewhere."}})
    check("Portico's own error keeps its code and its sentence", r.result.error.code = "conflict" and r.result.error.message = "Changed elsewhere.")
end sub

' Portico Services gives a new refresh token at each renewal; it is kept before any page hears of it.
sub testAccountSignInKept()
    fresh("srv_home", "https://wan.example", [])
    m.store.porticorefresh = "acct1"
    r = {result: invalid}
    ask = {method: "POST", path: "/v1/sessions/refresh", origin: services(), body: {refreshToken: "acct1"}, reply: r, public: true}
    send(ask, false)
    reply(0, 200, {accessToken: "a", refreshToken: "acct2"})
    check("the renewed account sign-in is kept", m.store.porticorefresh = "acct2" and r.result.ok = true)
    m.store.porticorefresh = "someone_else"
    send(ask, false)
    reply(1, 200, {accessToken: "a", refreshToken: "acct3"})
    check("not over an account signed in since", m.store.porticorefresh = "someone_else")
end sub

' --- test harness & stand-ins ---

sub fresh(serverId as string, origin as string, addresses as object)
    m.sent = []
    m.store = {refreshtoken: "kept-token"}
    m.pending = {}
    m.waiting = []
    m.renewing = false
    m.consecutiveFailures = 0
    m.failingOver = false
    m.failoverWaiting = []
    m.failoverOrigin = ""
    m.failoverServerId = ""
    m.failoverTried = {}
    m.failoverProbe = invalid
    m.failoverTransferKey = ""
    m.lastFailoverFailedAt = -1000000
    m.servicesBlockedUntil = 0&
    m.activeProbes = []
    m.nextProbeId = 0
    m.rsaOk = false
    m.nowMs = 0
    m.clock = {totalMilliseconds: function() as integer : return m.parent.nowMs : end function, parent: m}
    m.sessionSynced = true
    m.session = {origin: origin, addresses: addresses, serverId: serverId, accessToken: "tok", refreshToken: "kept-token", installationId: "i"}
    m.top = {serverChanged: "", signInEnded: false, logEntry: invalid, routeChanged: invalid, session: m.session}
end sub

sub reply(n as integer, status as integer, data as dynamic)
    replyWithHeaders(n, status, data, {})
end sub

sub replyWithHeaders(n as integer, status as integer, data as dynamic, headers as object)
    body = ""
    if data <> invalid then body = formatJson(data)
    finish({
        id: n,
        status: status,
        body: body,
        headers: headers,
        getSourceIdentity: function() as integer : return m.id : end function,
        getResponseCode: function() as integer : return m.status : end function,
        getString: function() as string : return m.body : end function,
        getResponseHeaders: function() as object : return m.headers : end function
    })
end sub

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

function newTransfer(url as string) as object
    request = {url: url, body: "", n: m.sent.count(), headers: {}, cancelled: false,
        addHeader: function(k as string, v as string) as boolean : m.headers[k] = v : return true : end function,
        asyncGetToString: function() as boolean : return true : end function,
        asyncPostFromString: function(body as string) as boolean : m.body = body : return true : end function,
        asyncCancel: function() as boolean : m.cancelled = true : return true : end function,
        getIdentity: function() as integer : return m.n : end function}
    m.sent.push(request)
    return request
end function

function sha256Bytes(bytes as object) as object
    out = createObject("roByteArray")
    out.fromHexString("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
    return out
end function

function rsaVerifyDigest(keyId as string, digest as object, sigBytes as object) as boolean
    return m.rsaOk = true
end function

function storeRead(key as string) as string
    if m.store[lcase(key)] = invalid then return ""
    return m.store[lcase(key)]
end function

sub storeWrite(values as object)
    for each key in values
        m.store[lcase(key)] = values[key]
    end for
end sub

sub logApp(level as string, area as string, message as string)
end sub
