' AccountPages networking tests:
'   - Free GET /v1/server-list/{token}?have={version} check (204 skips /v1/servers?signature=rsa;
'     200 changed version & 404 unknown token trigger full fetch; start-stage polling uses free check).
'   - Retry-After floor honored on 429/503 responses + ±20% jittered backoff progression.
'   - Concurrent probe request carries probeAddresses, expectedServerId, timeoutMs=3500, adopts
'     winning result.origin, prioritizes winner on openServer(), and persists addresses in signedIn.
' Run via tools/test.sh; nothing here touches a network.

sub main()
    m.failed = 0
    m.passed = 0
    s = "https://web.getportico.tv"
    lan = "http://192.168.1.20:32500"
    wan = "https://home.example"
    relay = "https://relay.example/r/1"

    ' 1. Initial load fetches /v1/servers?signature=rsa, caches listToken + listVersion + compact list,
    '    and sends a single concurrent probe request carrying all addresses + expectedServerId + 3500ms timeout.
    fresh()
    signedInToServices("acc_1")
    check("initial load with no cache calls GET /v1/servers?signature=rsa", lastSent().path = "/v1/servers?signature=rsa" and lastSent().token = "acct")
    listWithMeta([{serverId: "srv_home", name: "Home", owner: true, addresses: [lan, wan, relay]}], "d2F0Y2g.mac", 7)
    check("listToken, listVersion, and compact cache persisted per account", m.store["porticolisttoken:acc_1"] = "d2F0Y2g.mac" and m.store["porticolistversion:acc_1"] = "7" and m.store["porticolistcache:acc_1"] <> "")

    probeReq = lastSent()
    check("server probe sends single concurrent probe request with all 3 addresses and 3500ms timeout", probeReq.path = "/v1/system" and probeReq.ctx.timeoutMs = 3500 and probeReq.ctx.expectedServerId = "srv_home" and probeReq.ctx.probeAddresses.count() = 3)
    ' WAN wins even though LAN was index 0
    answer(probeReq, {ok: true, status: 200, origin: wan, data: {id: "srv_home", apiMajor: 1}})
    check("winning result.origin is adopted for the server", m.servers[0].state = "online" and m.servers[0].origin = wan)

    ' openServer() prioritizes the already-verified winning origin first, and signedIn persists full addresses!
    m.focus = 0
    openServer()
    openProbe = lastSent()
    check("openServer prioritizes winning origin first in probeAddresses", openProbe.ctx.probeAddresses[0] = wan and openProbe.ctx.probeAddresses.count() = 3)
    answer(openProbe, {ok: true, status: 200, origin: wan, data: {id: "srv_home", apiMajor: 1}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_home", challenge: "c1"}})
    answer(lastSent(), {ok: true, status: 200, data: {identity: {payload: "x"}}})
    answer(lastSent(), {ok: true, status: 200, data: {session: {accessToken: "tok"}, profiles: []}})
    check("signedIn carries full candidate address list alongside winning origin", m.top.signedIn <> invalid and m.top.signedIn.origin = wan and m.top.signedIn.addresses.count() = 3 and m.top.signedIn.addresses[0] = wan)

    ' 2. Reload with cached list calls free GET /v1/server-list/{token}?have=7 (no auth token);
    '    204 skips /v1/servers?signature=rsa completely and probes cached servers!
    beforeFull = sentTo("/v1/servers?signature=rsa").count()
    loadServers()
    chkReq = lastSent()
    check("subsequent load polls free /v1/server-list/{token}?have=7 without auth token", chkReq.origin = s and chkReq.path = "/v1/server-list/d2F0Y2g.mac?have=7" and chkReq.token = "")
    answer(chkReq, {ok: true, status: 204, data: invalid})
    check("204 unchanged skips /v1/servers?signature=rsa and immediately probes cached servers", sentTo("/v1/servers?signature=rsa").count() = beforeFull and lastSent().path = "/v1/system" and lastSent().ctx.expectedServerId = "srv_home")

    ' 3. 200 changed version on /v1/server-list/{token} triggers full /v1/servers?signature=rsa fetch
    loadServers()
    chkReq2 = lastSent()
    answer(chkReq2, {ok: true, status: 200, data: {version: 8}})
    check("changed version triggers full /v1/servers?signature=rsa fetch", lastSent().path = "/v1/servers?signature=rsa" and lastSent().token = "acct")
    listWithMeta([{serverId: "srv_home", name: "Home", owner: true, addresses: [wan]}], "d2F0Y2g2.mac", 8)
    check("updated watch token and version saved", m.store["porticolisttoken:acc_1"] = "d2F0Y2g2.mac" and m.store["porticolistversion:acc_1"] = "8")

    ' 4. 404 unknown token clears stale token and fetches full /v1/servers?signature=rsa
    loadServers()
    chkReq404 = lastSent()
    answer(chkReq404, {ok: false, status: 404, error: {code: "not_found", message: ""}})
    check("404 unknown watch token clears token and falls back to /v1/servers?signature=rsa", m.store["porticolisttoken:acc_1"] = "" and lastSent().path = "/v1/servers?signature=rsa")

    ' 5. Start stage (0 servers): auto-poll checks /v1/server-list/{token} first; 204 skips full fetch and jitters timer
    fresh()
    signedInToServices("acc_empty")
    listWithMeta([], "empty.mac", 1)
    check("0 servers opens start stage with ±20% jittered poll duration [48..72]", m.stage = "start" and m.nodes.again.duration >= 48 and m.nodes.again.duration <= 72)
    fullCountBefore = sentTo("/v1/servers?signature=rsa").count()
    onAgain()
    startChk = lastSent()
    check("start-stage poll calls free /v1/server-list/empty.mac?have=1", startChk.path = "/v1/server-list/empty.mac?have=1" and startChk.token = "")
    answer(startChk, {ok: true, status: 204, data: invalid})
    check("start-stage 204 skips /v1/servers?signature=rsa and reschedules jittered poll", sentTo("/v1/servers?signature=rsa").count() = fullCountBefore and m.stage = "start" and m.nodes.again.duration >= 48 and m.nodes.again.duration <= 72)

    ' Start-stage 429 with Retry-After: 180 honors Retry-After floor (>= 180)
    onAgain()
    answer(lastSent(), {ok: false, status: 429, retryAfterSeconds: 180, error: {code: "rate_limited", message: ""}})
    check("start-stage 429 honors Retry-After floor (>= 180s)", m.nodes.again.duration >= 180 and m.nodes.again.duration <= 216)

    ' Start-stage 200 changed version -> fetches /v1/servers?signature=rsa -> finds new server -> switches to list!
    onAgain()
    answer(lastSent(), {ok: true, status: 200, data: {version: 2}})
    check("start-stage 200 triggers full /v1/servers?signature=rsa", lastSent().path = "/v1/servers?signature=rsa")
    listWithMeta([{serverId: "srv_joined", name: "Joined", owner: false, addresses: [wan]}], "joined.mac", 2)
    check("newly joined server transitions directly to list and probes it", m.stage = "list" and m.servers.count() = 1 and lastSent().path = "/v1/system")

    ' 6. Retry-After on 429/503 in onIdentity & onServers + ±20% jittered countDown() progression
    fresh()
    signedInToServices("acc_2")
    listWithMeta([{serverId: "srv_home", name: "Home", owner: true, addresses: [wan]}], "tok2.mac", 1)
    answer(lastSent(), {ok: true, status: 200, origin: wan, data: {id: "srv_home", apiMajor: 1}})
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, origin: wan, data: {id: "srv_home", apiMajor: 1}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_home", challenge: "c1"}})
    answer(lastSent(), {ok: false, status: 429, retryAfterSeconds: 90, error: {code: "rate_limited", message: ""}})
    check("429 on /identity goes to accounts stage and honors Retry-After floor (>= 90s)", m.stage = "accounts" and m.nodes.again.duration >= 90 and m.nodes.again.duration <= 108)

    ' Verify exponential countDown() progression stays within ±20% of 20 -> 40 -> 80 -> 160 -> 300
    m.wait = 0
    expected = [20, 40, 80, 160, 300, 300]
    allOk = true
    for each base in expected
        countDown()
        lo = int(base * 0.8 + 0.5)
        hi = int(base * 1.2 + 0.5)
        if m.nodes.again.duration < lo or m.nodes.again.duration > hi then allOk = false
    end for
    check("countDown() exponential steps 20->40->80->160->300 stay within ±20% jitter bounds", allOk)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub signedInToServices(accountId as string)
    start()
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv9", code: "C", verifyUrl: "https://web.getportico.tv/device", verifyUrlWithCode: "q", pollAfterMs: 5000}})
    onPoll()
    answer(lastSent(), {ok: true, status: 200, data: {state: "approved", tokens: {accessToken: "acct"}}})
    answer(lastSent(), {ok: true, status: 200, data: {id: accountId, username: "sam"}})
end sub

sub listWithMeta(servers as object, listToken as string, version as integer)
    bytes = createObject("roByteArray")
    bytes.fromAsciiString(formatJson({kind: "portico.server-list", version: version, servers: servers}))
    answer(lastSent(), {ok: true, status: 200, data: {list: {payload: urlSafe(bytes.toBase64String())}, listToken: listToken, listVersion: version}})
end sub

sub fresh()
    m.sent = []
    m.store = {}
    m.nodes = {}
    m.top = {signedIn: invalid, leave: "", active: false, nodes: m.nodes, setFocus: function(on as boolean) as boolean : return true : end function,
        getScene: function() as object : return {dialog: invalid} : end function,
        findNode: function(id as string) as object
            if m.nodes[id] = invalid then m.nodes[id] = standIn(id)
            return m.nodes[id]
        end function}
    m.tokens = invalid
    init()
end sub

function standIn(id as string) as object
    return {id: id, text: "", control: "", duration: 0, translation: [0, 0], visible: true, children: [], rowHeight: 84,
        observeField: function(field as string, callback as string) as boolean : return true : end function,
        setFocus: function(on as boolean) as boolean : return true : end function,
        removeChildrenIndex: function(count as integer, at as integer) as boolean : m.children = [] : return true : end function,
        createChild: function(kind as string) as object
            child = {translation: [0, 0], rowHeight: 84, model: invalid, on: false, separator: false}
            m.children.push(child)
            return child
        end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function}
end function

function lastSent() as object
    return m.sent[m.sent.count() - 1]
end function

function sentTo(path as string) as object
    found = []
    for each request in m.sent
        if request.path = path then found.push(request)
    end for
    return found
end function

sub answer(request as object, result as object)
    event = {result: result, ctx: request.ctx, getData: function() as object : return m.result : end function, getRoSGNode: function() as object : return m : end function}
    if request.callback = "onCode" then onCode(event)
    if request.callback = "onRenewed" then onRenewed(event)
    if request.callback = "onRedeem" then onRedeem(event)
    if request.callback = "onAccount" then onAccount(event)
    if request.callback = "onServerListCheck" then onServerListCheck(event)
    if request.callback = "onServers" then onServers(event)
    if request.callback = "onStartCheck" then onStartCheck(event)
    if request.callback = "onStartServers" then onStartServers(event)
    if request.callback = "onSystem" then onSystem(event)
    if request.callback = "onChallenge" then onChallenge(event)
    if request.callback = "onIdentity" then onIdentity(event)
    if request.callback = "onExchange" then onExchange(event)
end sub

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string, token = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, origin: origin, token: token})
    return {}
end function

function colours() as object
    return {accent: "0x409FD4FF", text: "0xEDF5FAFF", accentStrong: "", danger: "", textTertiary: "", textSecondary: "0xBDCCD6FF"}
end function

function frames() as object
    return {gutter: 200, signIn: {markX: 120, markY: 72, pageX: 120, noteY: 760, codeNoticeY: 0, cardX: 1060, cardY: 212, activateTitleBottom: 452, activateBodyY: 470, activateButtonsY: 628, termsY: 937,
        chooserEyebrowY: 200, chooserTitleY: 236, chooserBodyY: 336, rowsY: 412, rowsHeight: 376, chooserButtonsY: 828,
        chooserWaitEyebrowY: 396, chooserWaitTitleY: 432, chooserWaitRowY: 552, chooserCountY: 924, chooserHelpY: 960}}
end function

function typeRoles() as object
    return {authBody: [400, 26, 38]}
end function

sub setType(node as object, role as string, colour as string)
end sub

function secretText() as string
    return "S0123456789abcdefghijklmnopqrstuvwxyzABCDEF"
end function

function digestText(text as string) as string
    return "D0123456789abcdefghijklmnopqrstuvwxyzABCDEF"
end function

function urlSafe(base64 as string) as string
    return base64.replace("+", "-").replace("/", "_").replace("=", "")
end function

function keyboardDialog(title as string, message as string, text as string, secret as boolean) as object
    return {title: title, text: text, buttonSelected: 0, close: false, observeField: function(field as string, callback as string) as boolean : return true : end function}
end function

function addressCandidates(typed as string) as object
    if left(typed, 8) = "https://" then return [typed]
    return ["https://" + typed]
end function

function storeRead(key as string) as string
    if m.store = invalid or m.store[lcase(key)] = invalid then return ""
    return m.store[lcase(key)]
end function

sub storeWrite(values as object)
    if m.store = invalid then m.store = {}
    for each key in values
        m.store[lcase(key)] = values[key]
    end for
end sub

function installationId() as string
    return "installation"
end function
