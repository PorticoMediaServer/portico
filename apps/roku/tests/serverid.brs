' The renewal's server check (security finding F9) on the task's own code (components/tasks/ApiTask.brs)
' with stand-ins for the network and the store: the refresh token goes only to the server whose id
' was kept at sign-in. Run with tools/test.sh; nothing here touches a network.

sub main()
    m.failed = 0
    m.passed = 0
    here = {id: "srv_home", name: "Home", apiMajor: 1}

    fresh("srv_home")
    renew()
    check("a renewal first asks the address who it is, and sends no token", m.sent.count() = 1 and m.sent[0].url = "http://home.example/v1/system" and not tokenSent())
    reply(0, 200, here)
    check("the same server: the token is sent to it", m.sent.count() = 2 and m.sent[1].url = "http://home.example/v1/auth/refresh" and tokenSent())

    fresh("srv_home")
    renew()
    reply(0, 200, {id: "srv_other", name: "Someone else", apiMajor: 1})
    check("another server: no token sent", not tokenSent() and m.top.serverChanged = "other")
    check("and the sign-in is kept", m.store.refreshtoken = "kept-token" and m.top.signInEnded <> true)
    check("and a waiting request gets the reason", m.held.result <> invalid and m.held.result.error.code = "server_changed")

    for each odd in [[200, {name: "Home", apiMajor: 1}], [200, invalid], [404, invalid], [200, {id: "srv_home"}]]
        fresh("srv_home")
        renew()
        reply(0, odd[0], odd[1])
        check("an answer that is not Portico's (" + odd[0].toStr() + "): no token sent", not tokenSent() and m.top.serverChanged = "notPortico")
    end for

    fresh("srv_home")
    renew()
    reply(0, 0, invalid)
    check("no answer: no token sent, and the address is not called another server", not tokenSent() and m.top.serverChanged = "" and m.held.result.error.code = "unreachable")

    ' Negative Roku cURL transport error codes (-7, -28, -56) normalize to status 0 / unreachable
    for each curlErr in [-7, -28, -56]
        fresh("srv_home")
        renew()
        reply(0, curlErr, invalid)
        check("cURL transport error " + curlErr.toStr() + " during renewal is unreachable, not notPortico", not tokenSent() and m.top.serverChanged = "" and m.held.result.status = 0 and m.held.result.error.code = "unreachable")
        check("serverAnswer treats " + curlErr.toStr() + " as unreachable", serverAnswer(curlErr, invalid, "srv_home") = "unreachable")
    end for

    fresh("srv_home")
    m.waiting = []
    homeReply = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: homeReply, public: false}, false)
    reply(0, -56, invalid)
    check("normal request cURL error normalizes status to 0 and code unreachable", homeReply.result <> invalid and not homeReply.result.ok and homeReply.result.status = 0 and homeReply.result.error.code = "unreachable")

    fresh("")
    renew()
    check("a sign-in kept with no server id: signed out, nothing sent", m.sent.count() = 0 and m.top.signInEnded = true)

    ' P1 #6b: POST preserves its Idempotency-Key across a 401 token renewal retry
    fresh("srv_home")
    m.waiting = []
    postReply = {result: invalid}
    send({method: "POST", path: "/v1/lists", body: {name: "Watchlist"}, reply: postReply, public: false}, false)
    firstKey = m.sent[0].headers["Idempotency-Key"]
    check("POST attaches an Idempotency-Key", firstKey <> invalid and firstKey <> "")
    reply(0, 401, {})
    reply(1, 200, here)
    reply(2, 200, {accessToken: "fresh-access", refreshToken: "fresh-refresh"})
    check("401 renewal retry reuses the exact same Idempotency-Key", m.sent.count() = 4 and m.sent[3].headers["Idempotency-Key"] = firstKey)

    ' P0 #6: RSA server list check classifies rotated unknown keyId separately from invalid payload
    fresh("srv_home")
    m.waiting = []
    listReply = {result: invalid, ctx: {accountId: "acc_1"}}
    send({method: "GET", path: "/v1/servers?signature=rsa", reply: listReply, public: true, origin: "https://web.getportico.tv"}, false)
    reply(0, 200, {list: {payload: "eyJraW5kIjoicG9ydGljby5zZXJ2ZXItbGlzdCJ9"}, listRsa: {keyId: "rotatedNewKey", signature: "AAAA"}})
    check("unknown RSA keyId returns list_key_unknown error", listReply.result <> invalid and not listReply.result.ok and listReply.result.error.code = "list_key_unknown")

    listReply2 = {result: invalid, ctx: {accountId: "acc_1"}}
    send({method: "GET", path: "/v1/servers?signature=rsa", reply: listReply2, public: true, origin: "https://web.getportico.tv"}, false)
    reply(1, 200, {list: {payload: "not+valid+b64="}, listRsa: {keyId: "eSciPMCuwQAE", signature: "AAAA"}})
    check("malformed payload returns list_unchecked error", listReply2.result <> invalid and not listReply2.result.ok and listReply2.result.error.code = "list_unchecked")

    ' P3a: Task-thread rendezvous elimination: synced m.session is used instead of m.top.session,
    ' failed requests emit m.top.logEntry asynchronously, and listAccount reads req.accountId directly.
    fresh("srv_wrong")
    m.sessionSynced = true
    m.session = {origin: "http://cached.example", serverId: "srv_cached", accessToken: "tok_cached", refreshToken: "ref_cached", installationId: "inst_1"}
    m.waiting = []
    cachedReply = {result: invalid}
    send({method: "GET", path: "/v1/home", reply: cachedReply, public: false}, false)
    check("synced task session avoids reading m.top.session on send()", m.sent.count() = 1 and m.sent[0].url = "http://cached.example/v1/home" and m.sent[0].headers["Authorization"] = "Bearer tok_cached")
    reply(0, 503, {})
    check("failed request emits async logEntry instead of touching m.global.appLog", m.top.logEntry <> invalid and m.top.logEntry.level = "warn" and m.top.logEntry.area = "network")

    ' Synced renewal updates m.session and m.top.session without ever reading stale m.top.session
    fresh("srv_wrong")
    m.sessionSynced = true
    m.session = {origin: "http://cached.example", serverId: "srv_cached", accessToken: "old", refreshToken: "ref_cached", installationId: "inst_1"}
    m.waiting = [{method: "GET", path: "/v1/me", reply: m.held, public: false}]
    renew()
    check("renew() uses cached m.session instead of m.top.session", m.sent.count() = 1 and m.sent[0].url = "http://cached.example/v1/system")
    reply(0, 200, {id: "srv_cached", name: "Cached", apiMajor: 1})
    check("checked() verifies serverId from cached m.session", m.sent.count() = 2 and m.sent[1].url = "http://cached.example/v1/auth/refresh")
    reply(1, 200, {accessToken: "new_acc", refreshToken: "new_ref"})
    check("renewed() updates both m.session and m.top.session", m.session.accessToken = "new_acc" and m.top.session.accessToken = "new_acc" and m.sent.count() = 3 and m.sent[2].headers["Authorization"] = "Bearer new_acc")

    check("listAccount prefers req.accountId without reading reply.ctx", listAccount({accountId: "acc_fast", reply: invalid}) = "acc_fast")

    ' A3 P1-1 Trace A: Switching servers mid-renewal cancels Server A refresh, never overwrites Server B tokens,
    ' and never replays Server A waiting requests onto Server B.
    fresh("srv_a")
    m.sessionSynced = true
    m.session = {origin: "https://a.example", serverId: "srv_a", accessToken: "a_old", refreshToken: "ref_a", installationId: "inst_1"}
    m.top.session = m.session
    m.store = {serverid: "srv_a", refreshtoken: "ref_a"}
    reqA = {result: invalid}
    m.waiting = [{method: "GET", path: "/v1/home", reply: reqA, public: false}]
    renew()
    reply(0, 200, {id: "srv_a", name: "Server A", apiMajor: 1})
    check("Server A refresh is in flight", m.sent.count() = 2 and m.sent[1].url = "https://a.example/v1/auth/refresh" and m.renewing = true)
    ' Switch to Server B while Server A /v1/auth/refresh is in flight
    m.store = {serverid: "srv_b", refreshtoken: "ref_b"}
    serverB = {origin: "https://b.example", serverId: "srv_b", accessToken: "b_tok", refreshToken: "ref_b", installationId: "inst_1"}
    m.top.session = serverB
    onSessionUpdated(serverB)
    check("switching to Server B cancels Server A refresh and clears renewing", m.sent[1].cancelled = true and m.renewing = false and m.waiting.count() = 0)
    check("Server A waiting request fails with session_changed instead of replaying to Server B", reqA.result <> invalid and not reqA.result.ok and reqA.result.error.code = "session_changed")
    ' Late Server A refresh response arrives after switch
    reply(1, 200, {accessToken: "a_fresh", refreshToken: "ref_a2"})
    check("late Server A refresh leaves Server B session and store untouched and sends nothing to Server B", m.session.serverId = "srv_b" and m.session.accessToken = "b_tok" and m.session.refreshToken = "ref_b" and m.store.refreshtoken = "ref_b" and m.sent.count() = 2)

    ' A3 P1-1 Cross-thread race: MainScene writes Server B to registry before ApiTask dequeues onSessionUpdated
    fresh("srv_a")
    m.sessionSynced = true
    m.session = {origin: "https://a.example", serverId: "srv_a", accessToken: "a_old", refreshToken: "ref_a", installationId: "inst_1"}
    m.top.session = m.session
    m.store = {serverid: "srv_a", refreshtoken: "ref_a"}
    reqACross = {result: invalid}
    m.waiting = [{method: "GET", path: "/v1/home", reply: reqACross, public: false}]
    renew()
    reply(0, 200, {id: "srv_a", name: "Server A", apiMajor: 1})
    ' MainScene switches registry to Server B before roSGNodeEvent("session") runs
    m.store = {serverid: "srv_b", refreshtoken: "ref_b"}
    reply(1, 200, {accessToken: "a_fresh", refreshToken: "ref_a2"})
    check("registry serverId fence prevents late Server A refresh from overwriting Server B refreshToken", m.store.refreshtoken = "ref_b" and m.sent.count() = 2)

    ' A3 P1-1 Trace B: Switching servers mid-/v1/system check never triggers false serverChanged lock
    fresh("srv_a")
    m.sessionSynced = true
    m.session = {origin: "https://a.example", serverId: "srv_a", accessToken: "a_old", refreshToken: "ref_a", installationId: "inst_1"}
    m.top.session = m.session
    m.store = {serverid: "srv_a", refreshtoken: "ref_a"}
    renew()
    m.store = {serverid: "srv_b", refreshtoken: "ref_b"}
    serverB2 = {origin: "https://b.example", serverId: "srv_b", accessToken: "b_tok", refreshToken: "ref_b", installationId: "inst_1"}
    m.top.session = serverB2
    onSessionUpdated(serverB2)
    reply(0, 200, {id: "srv_a", name: "Server A", apiMajor: 1})
    check("late Server A /v1/system check never triggers false serverChanged on Server B", m.top.serverChanged = "" and m.sent.count() = 1)

    ' A3 P1-1 Refresh storm: N parallel 401s with expired token T0 trigger exactly one renewal
    fresh("srv_home")
    m.sessionSynced = true
    m.session = {origin: "http://home.example", serverId: "srv_home", accessToken: "T0", refreshToken: "ref_0", installationId: "inst_1"}
    m.top.session = m.session
    m.store = {serverid: "srv_home", refreshtoken: "ref_0"}
    m.waiting = []
    p1 = {result: invalid}
    p2 = {result: invalid}
    p3 = {result: invalid}
    p4 = {result: invalid}
    send({method: "GET", path: "/v1/me", reply: p1, public: false}, false)
    send({method: "GET", path: "/v1/home", reply: p2, public: false}, false)
    send({method: "GET", path: "/v1/libraries", reply: p3, public: false}, false)
    send({method: "GET", path: "/v1/live/channels", reply: p4, public: false}, false)
    ' First request gets 401 -> triggers renewal (sent[4]=/v1/system, sent[5]=/v1/auth/refresh)
    reply(0, 401, {})
    reply(1, 401, {})
    reply(4, 200, here)
    reply(5, 200, {accessToken: "T1", refreshToken: "ref_1"})
    ' Now p3 and p4 return 401 AFTER renewal already rotated accessToken to T1
    reply(2, 401, {})
    reply(3, 401, {})
    refreshCount = 0
    for each reqSent in m.sent
        if instr(1, reqSent.url, "/v1/auth/refresh") > 0 then refreshCount = refreshCount + 1
    end for
    check("4 parallel 401s with stale T0 trigger exactly 1 /v1/auth/refresh", refreshCount = 1)
    check("late 401s immediately retry with rotated T1 bearer token", m.sent.count() = 10 and m.sent[8].headers["Authorization"] = "Bearer T1" and m.sent[9].headers["Authorization"] = "Bearer T1")

    ' Authenticated binary file download (trickplay sprite sheet): Bearer auth + Accept: image/jpeg + 401 retry
    fresh("srv_home")
    m.sessionSynced = true
    m.session = {origin: "https://home.example", serverId: "srv_home", accessToken: "old_tok", refreshToken: "kept-token", installationId: "inst_1"}
    m.top.session = m.session
    m.waiting = []
    fileReply = {result: invalid}
    send({method: "GET", path: "/v1/items/mv_1/scrub-previews?version=v1&sheet=0", reply: fileReply, public: false, destFile: "tmp:/tp_test_0.jpg", accept: "image/jpeg"}, false)
    check("destFile request uses asyncGetToFile with Bearer auth and image/jpeg Accept", m.sent.count() = 1 and m.sent[0].fileDest = "tmp:/tp_test_0.jpg" and m.sent[0].headers["Authorization"] = "Bearer old_tok" and m.sent[0].headers["Accept"] = "image/jpeg")
    ' 401 triggers silent renewal and retries file download with rotated token
    reply(0, 401, invalid)
    reply(1, 200, here)
    reply(2, 200, {accessToken: "fresh_tok", refreshToken: "kept-token-2"})
    check("401 on trickplay sheet download renews and retries asyncGetToFile with fresh bearer token", m.sent.count() = 4 and m.sent[3].fileDest = "tmp:/tp_test_0.jpg" and m.sent[3].headers["Authorization"] = "Bearer fresh_tok")
    reply(3, 200, invalid)
    check("200 on destFile download returns {ok: true, data: {file: destFile}}", fileReply.result <> invalid and fileReply.result.ok = true and fileReply.result.data.file = "tmp:/tp_test_0.jpg")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

' A task with a kept sign-in and one request waiting for the renewal.
sub fresh(serverId as string)
    m.sent = []
    m.store = {refreshtoken: "kept-token"}
    m.pending = {}
    m.held = {result: invalid}
    m.waiting = [{method: "GET", path: "/v1/me", reply: m.held, public: false}]
    m.renewing = false
    m.sessionSynced = false
    m.session = invalid
    m.clock = {totalMilliseconds: function() as integer : return 0 : end function}
    m.top = {serverChanged: "", signInEnded: false, logEntry: invalid, session: {origin: "http://home.example", serverId: serverId, refreshToken: "kept-token", installationId: "i"}}
end sub

' The network's answer to the n-th request.
sub reply(n as integer, status as integer, data as dynamic)
    body = ""
    if data <> invalid then body = formatJson(data)
    finish({id: n, status: status, body: body, getSourceIdentity: function() as integer : return m.id : end function,
        getResponseCode: function() as integer : return m.status : end function, getString: function() as string : return m.body : end function})
end sub

function tokenSent() as boolean
    for each request in m.sent
        if instr(1, request.body, "kept-token") > 0 then return true
    end for
    return false
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

' --- stand-ins: the network (components/tasks/Transfer.brs), the store, a request's reply -------------

function newTransfer(url as string) as object
    request = {url: url, body: "", n: m.sent.count(), headers: {}, cancelled: false, fileDest: "",
        addHeader: function(k as string, v as string) as boolean : m.headers[k] = v : return true : end function,
        asyncGetToString: function() as boolean : return true : end function,
        asyncGetToFile: function(dest as string) as boolean : m.fileDest = dest : return true : end function,
        asyncPostFromString: function(body as string) as boolean : m.body = body : return true : end function,
        asyncCancel: function() as boolean : m.cancelled = true : return true : end function,
        getIdentity: function() as integer : return m.n : end function}
    m.sent.push(request)
    return request
end function

function newFileTransfer(url as string, accept = "image/jpeg" as string) as object
    req = newTransfer(url)
    if accept <> "" then req.addHeader("Accept", accept)
    return req
end function

function sha256Bytes(bytes as object) as object
    out = createObject("roByteArray")
    out.fromHexString("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
    return out
end function

function rsaVerifyDigest(keyId as string, digest as object, sigBytes as object) as boolean
    return false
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

' The app's log (source/AppLog.brs): a failed answer is written to it; here the line goes nowhere.
sub logApp(level as string, area as string, message as string)
end sub
