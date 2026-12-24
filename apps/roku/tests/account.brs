' The Portico Account pages' own code (components/screens/AccountPages.brs) run in the brs
' interpreter with stand-ins for their nodes and for api(): which service or server each request
' goes to, and what happens to an answer that arrives after the viewer has moved on. Nothing here
' calls Portico Services or a server. Run with tools/test.sh.

sub main()
    m.failed = 0
    m.passed = 0
    s = "https://web.getportico.tv"
    home = "https://home.example"
    away = "https://away.example"

    ' the code comes from Services, with a digest of a secret only this TV keeps
    fresh()
    start()
    first = lastSent()
    check("a code is asked of Portico Services", first.origin = s and first.method = "POST" and first.path = "/v1/tv-codes")
    check("default verification URL is web.getportico.tv/tv", m.nodes.card.address = "web.getportico.tv/tv" and instr(1, m.nodes.codeHow.text, "web.getportico.tv/tv") > 0)
    check("with the digest of the TV's secret, never the secret", len(first.body.secretHash) = 43 and first.body.secretHash <> m.secret and len(m.secret) = 43)
    answer(first, {ok: true, status: 200, data: {id: "tv1", code: "ABCD-EFGH", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "https://web.getportico.tv/tv?code=ABCD-EFGH", pollAfterMs: 5000}})
    check("the code and its QR address show", m.nodes.card.code = "ABCD-EFGH" and m.nodes.card.link = "https://web.getportico.tv/tv?code=ABCD-EFGH" and m.nodes.card.address = "web.getportico.tv/tv")
    onPoll()
    redeem = lastSent()
    check("the code is collected from Services with the secret", redeem.origin = s and redeem.path = "/v1/tv-codes/tv1/redeem" and redeem.body.secret = m.secret)

    ' a late answer for a code that was replaced is dropped
    newCode()
    answer(redeem, {ok: true, status: 200, data: {state: "approved", tokens: {accessToken: "old"}}})
    check("an approval for a replaced code is not taken", m.tokens = invalid)

    ' Sign in on this TV: the account typed with the remote, then its two-step code, at Services
    fresh()
    start()
    m.codeNote.text = ""
    onButton(joinEvent("onTV"))
    m.dialog.text = "nana_r"
    onAnswered()
    m.dialog.text = "words"
    onAnswered()
    check("the account is signed in at Services", lastSent().origin = s and lastSent().path = "/v1/sessions" and lastSent().body.login = "nana_r" and lastSent().body.password = "words")
    answer(lastSent(), {ok: true, status: 200, data: {twoStep: {challengeId: "ch1"}}})
    m.dialog.text = "123456"
    onAnswered()
    check("then its two-step code", lastSent().path = "/v1/sessions/two-step" and lastSent().body.challengeId = "ch1" and lastSent().body.code = "123456")
    answer(lastSent(), {ok: true, status: 200, data: {tokens: {accessToken: "typed"}}})
    check("and the account is read with the new sign-in", lastSent().path = "/v1/account" and lastSent().token = "typed")

    ' approved: the account, then its servers, both from Services with its own token
    signedInToServices()
    check("the servers are asked of Services with the account's token", lastSent().origin = s and lastSent().path = "/v1/servers?signature=rsa" and lastSent().token = "acct")

    ' each server is checked at its own addresses; online first
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}, {serverId: "srv_away", name: "Away", addresses: [away]}])
    checks = sentTo("/v1/system")
    check("each server is checked at its own address", checks.count() = 2 and checks[0].origin = home and checks[1].origin = away)
    answer(checks[1], {ok: true, status: 200, data: {id: "srv_away"}})
    answer(checks[0], {ok: true, status: 200, data: {id: "someone_else"}})
    check("a server answering as another is not online, and online comes first", m.servers[0].id = "srv_away" and m.servers[1].state = "offline")

    ' opening: the challenge and the exchange go to the address that answered as that server
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_away"}})
    check("the challenge goes to the chosen server", lastSent().origin = away and lastSent().path = "/v1/auth/portico/challenge")
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_away", challenge: "c1"}})
    check("the note is asked of Services for that server", lastSent().origin = s and lastSent().path = "/v1/servers/srv_away/identity" and lastSent().body.challenge = "c1")
    answer(lastSent(), {ok: true, status: 200, data: {identity: {payload: "x"}}})
    exchange = lastSent()
    check("the note goes back to the same server", exchange.origin = away and exchange.path = "/v1/auth/portico/exchange" and exchange.body.challenge = "c1")
    answer(exchange, {ok: true, status: 200, data: {session: {accessToken: "from-away"}, profiles: []}})
    check("the sign-in is kept under that server's address", m.top.signedIn <> invalid and m.top.signedIn.origin = away and m.top.signedIn.session.accessToken = "from-away")
    check("it names the server and carries the account's sign-in for Switch server", m.top.signedIn.serverId = "srv_away" and m.top.signedIn.account.username = "sam")

    ' Switch server: the kept account sign-in is renewed at Services, and the wanted server opens
    fresh()
    m.store = {porticorefresh: "kept-refresh", porticouser: "sam"}
    resume("srv_away")
    check("the kept sign-in is renewed at Services", lastSent().origin = s and lastSent().path = "/v1/sessions/refresh" and lastSent().body.refreshToken = "kept-refresh")
    answer(lastSent(), {ok: true, status: 200, data: {accessToken: "acct2", refreshToken: "new-refresh"}})
    check("the page leaves keeping the renewed token to the network task, which may outlive it", m.store.porticorefresh = "kept-refresh")
    check("then the account's servers are read with the new token", lastSent().path = "/v1/servers?signature=rsa" and lastSent().token = "acct2")
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}, {serverId: "srv_away", name: "Away", addresses: [away]}])
    checks = sentTo("/v1/system")
    answer(checks[0], {ok: true, status: 200, data: {id: "srv_home"}})
    answer(checks[1], {ok: true, status: 200, data: {id: "srv_away"}})
    check("the wanted server opens by itself", m.stage = "opening" and m.server.id = "srv_away")

    ' a challenge from a server that answers as another is refused before anything goes to Services
    fresh()
    signedInToServices()
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}])
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_other", challenge: "c2"}})
    check("a challenge from another server sends nothing to Services", sentTo("/v1/servers/srv_home/identity").count() = 0 and m.stage = "cant")

    ' the viewer chooses another server while the exchange is out: its answer is dropped
    fresh()
    signedInToServices()
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}])
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_home", challenge: "c3"}})
    answer(lastSent(), {ok: true, status: 200, data: {identity: {payload: "x"}}})
    pending = lastSent()
    onKeyEvent("back", true)
    answer(pending, {ok: true, status: 200, data: {session: {accessToken: "late"}, profiles: []}})
    check("a late exchange answer after Back signs nothing in", m.top.signedIn = invalid)

    ' a server that no longer has this account says so
    fresh()
    signedInToServices()
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}])
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_home", challenge: "c4"}})
    answer(lastSent(), {ok: true, status: 200, data: {identity: {payload: "x"}}})
    answer(lastSent(), {ok: false, status: 403, error: {code: "left_server", message: "You left this server."}})
    check("removed from its only server, the account gets the start page with what happened", m.stage = "start" and m.nodes.joinPages.notice.title = "You no longer have access to Home.")

    ' with other servers on the account, the no-longer-allowed page instead
    fresh()
    signedInToServices()
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}, {serverId: "srv_away", name: "Away", addresses: [away]}])
    checks = sentTo("/v1/system")
    answer(checks[0], {ok: true, status: 200, data: {id: "srv_home"}})
    answer(checks[1], {ok: true, status: 200, data: {id: "srv_away"}})
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, data: {id: m.server.id}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: m.server.id, challenge: "c6"}})
    answer(lastSent(), {ok: true, status: 200, data: {identity: {payload: "x"}}})
    answer(lastSent(), {ok: false, status: 403, error: {code: "left_server", message: "You left this server."}})
    check("with other servers, a removed account gets the no-longer-allowed page", m.stage = "refused")

    ' an account with no server: the start page; joining with a code at a Portico Account server
    fresh()
    signedInToServices()
    listOf([])
    check("an account with no server gets the start page", m.stage = "start")
    onJoinSubmitted(joinEvent({address: "home.example", code: "K7QP-2MXD-9HRT-4WNC"}))
    check("the typed address is asked who it is", lastSent().path = "/v1/system" and instr(1, lastSent().origin, "home.example") > 0)
    first = lastSent()
    answer(first, {ok: true, status: 200, data: {id: "srv_new", name: "New", signIn: "portico"}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_new", challenge: "c7"}})
    answer(lastSent(), {ok: true, status: 200, data: {identity: {payload: "x"}}})
    check("the exchange carries the invitation, at the address that answered", lastSent().path = "/v1/auth/portico/exchange" and lastSent().body.invitation = "K7QP-2MXD-9HRT-4WNC" and lastSent().origin = first.origin)
    answer(lastSent(), {ok: false, status: 404, error: {code: "invitation_not_found", message: "This invitation is no longer valid."}})
    check("a refused code goes back to the invitation's page with the reason", m.stage = "join" and m.nodes.joinPages.note = "This invitation is no longer valid.")

    ' joining a local server: the code is looked at, then a new username and password are accepted there
    fresh()
    signedInToServices()
    listOf([])
    onJoinSubmitted(joinEvent({address: "https://nas.example", code: "K7QP-2MXD-9HRT-4WNC"}))
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_nas", name: "NAS", signIn: "local"}})
    check("a local server's invitation is looked at first", lastSent().path = "/v1/auth/invitations/K7QP-2MXD-9HRT-4WNC" and lastSent().origin = "https://nas.example")
    answer(lastSent(), {ok: true, status: 200, data: {serverName: "NAS", role: "member"}})
    m.dialog.text = "sam"
    onAnswered()
    m.dialog.text = "secret-words"
    onAnswered()
    accepted = lastSent()
    check("then accepted with the new username and password", accepted.path = "/v1/auth/invitations/K7QP-2MXD-9HRT-4WNC/accept" and accepted.body.username = "sam" and accepted.body.password = "secret-words")
    onKeyEvent("back", true)
    answer(accepted, {ok: true, status: 200, data: {session: {accessToken: "late"}, profiles: []}})
    check("an acceptance after Back signs nothing in", m.top.signedIn = invalid)

    ' Services out of reach while asking for the note: the Portico Accounts page, not a failure
    fresh()
    signedInToServices()
    listOf([{serverId: "srv_home", name: "Home", addresses: [home]}])
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    m.focus = 0
    openServer()
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home"}})
    answer(lastSent(), {ok: true, status: 200, data: {serverId: "srv_home", challenge: "c5"}})
    answer(lastSent(), {ok: false, status: 0, error: {code: "unreachable", message: ""}})
    check("Services away while opening shows Waiting for Portico Accounts", m.stage = "accounts")

    ' Unknown server-list signing key (key rotation before app update) shows update prompt instead of generic error
    fresh()
    signedInToServices()
    answer(lastSent(), {ok: false, status: 200, error: {code: "list_key_unknown", message: "Update Portico on this TV to sign in with your Portico Account."}})
    check("unknown signing key shows update stage", m.stage = "update")

    ' Wordmarks stay locked at [markX, markY] ([120, 72]) across code, list, and state,
    ' and chooser + PageState align cleanly with pageX (120) with generous headroom below wordmark
    fresh()
    check("codeMark, listMark, stateMark share exact [120, 72] anchor", m.nodes.codeMark.translation[0] = 120 and m.nodes.codeMark.translation[1] = 72 and m.nodes.listMark.translation[0] = 120 and m.nodes.listMark.translation[1] = 72 and m.nodes.stateMark.translation[0] = 120 and m.nodes.stateMark.translation[1] = 72)
    check("PageState aligns with pageX (120) by offsetting from gutter (200)", m.nodes.page.translation[0] = -80 and m.nodes.page.translation[1] = 0)
    check("chooser header sits at pageX (120) well clear of wordmark bottom (112)", m.nodes.signedInAs.translation[0] = 120 and m.nodes.signedInAs.translation[1] = 200 and m.nodes.listTitle.translation[1] = 236 and m.nodes.listBody.translation[1] = 336 and m.nodes.window.translation[1] = 412)
    check("loading state sits vertically balanced at pageX (120)", m.nodes.listWaitEyebrow.translation[0] = 120 and m.nodes.listWaitEyebrow.translation[1] = 396 and m.nodes.listWaitTitle.translation[1] = 432 and m.nodes.listWaitRow.translation[1] = 552)

    ' Loading state shows animated spinner + copy while fetching/probing, stops & hides when list renders
    signedInToServices()
    check("Looking for your servers shows centered loading group and starts spinner", m.nodes.listLoading.visible = true and m.nodes.listContent.visible = false and m.nodes.listWaitText.text = "Looking for your servers…" and m.nodes.listWaitEyebrow.text = "Signed in as sam" and m.nodes.listSpin.control = "start")
    listOf([{serverId: "srv_1", name: "One", addresses: [home]}])
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_1"}})
    check("loaded server list stops spinner, hides loading group, and positions buttons cleanly below 1 row", m.nodes.listLoading.visible = false and m.nodes.listContent.visible = true and m.nodes.listSpin.control = "stop" and m.nodes.listButtons.translation[0] = 120 and m.nodes.listButtons.translation[1] = 412 + 84 + 40)

    ' 5+ servers cap button position at chooserButtonsY (828) so nothing clips at 1080p
    fresh()
    signedInToServices()
    listOf([
        {serverId: "s1", name: "S1", addresses: [home]},
        {serverId: "s2", name: "S2", addresses: [home]},
        {serverId: "s3", name: "S3", addresses: [home]},
        {serverId: "s4", name: "S4", addresses: [home]},
        {serverId: "s5", name: "S5", addresses: [home]}
    ])
    probes = sentTo("/v1/system")
    for i = 0 to probes.count() - 1
        answer(probes[i], {ok: true, status: 200, data: {id: "s" + (i + 1).toStr()}})
    end for
    check("5+ servers clamp chooser buttons at 828 with help ending inside 1080p", m.nodes.listButtons.translation[1] = 828 and m.nodes.listHelp.translation[1] = 960)

    ' Opening interstitial uses spinner icon; waiting/accounts use PageState status spinner; cleanup stops spinners
    m.focus = 0
    openServer()
    check("opening stage shows spinner icon on PageState", m.stage = "opening" and m.nodes.page.icon = "spinner" and m.nodes.page.status = "")
    answer(lastSent(), {ok: false, status: 0, error: {code: "unreachable", message: ""}})
    check("waiting stage shows warning icon and animated countdown status line", m.stage = "waiting" and m.nodes.page.icon = "warning" and instr(1, m.nodes.page.status, "Checking again in ") = 1)
    onCleanup()
    check("onCleanup stops list spinner and clears PageState spinner/status", m.nodes.listSpin.control = "stop" and m.nodes.page.status = "" and m.nodes.page.icon = "")

    ' Activation code decline auto-refreshes a fresh code and preserves status note after onCode succeeds
    fresh()
    start()
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv_dec1", code: "1111-2222", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "https://web.getportico.tv/tv?code=1111-2222", pollAfterMs: 5000}})
    onPoll()
    answer(lastSent(), {ok: false, status: 410, error: {code: "tv_code_denied", message: "Denied"}})
    check("tv_code_denied immediately fetches a fresh tv-code and sets decline note", lastSent().path = "/v1/tv-codes" and m.nodes.codeNote.text = "That sign-in was not approved. Here is a new code.")
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv_dec2", code: "3333-4444", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "https://web.getportico.tv/tv?code=3333-4444", pollAfterMs: 5000}})
    check("decline note survives fresh code arrival while showing the new code", m.nodes.card.code = "3333-4444" and m.nodes.codeNote.text = "That sign-in was not approved. Here is a new code.")
    ' 200 {state: "denied"} also auto-refreshes with decline note; subsequent expiry clears it
    onPoll()
    answer(lastSent(), {ok: true, status: 200, data: {state: "denied"}})
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv_dec3", code: "5555-6666", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "https://web.getportico.tv/tv?code=5555-6666", pollAfterMs: 5000}})
    check("200 state=denied also fetches fresh code and keeps decline note", m.nodes.card.code = "5555-6666" and m.nodes.codeNote.text = "That sign-in was not approved. Here is a new code.")
    onPoll()
    answer(lastSent(), {ok: false, status: 410, error: {code: "tv_code_gone", message: "Expired"}})
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv_dec4", code: "7777-8888", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "https://web.getportico.tv/tv?code=7777-8888", pollAfterMs: 5000}})
    check("expired code fetches fresh code and clears previous decline note", m.nodes.card.code = "7777-8888" and m.nodes.codeNote.text = "")

    ' Direct QR sign-in parity: secondary action is "Sign in directly to a server", inline loading/error+retry inside QrCard, Back at root bubbles false
    fresh()
    start()
    check("QR code screen exposes Sign in on this TV and Sign in directly to a server (no Back button)", m.nodes.codeButtons.buttons.count() = 2 and m.nodes.codeButtons.buttons[0].id = "onTV" and m.nodes.codeButtons.buttons[0].text = "Sign in on this TV" and m.nodes.codeButtons.buttons[1].id = "local" and m.nodes.codeButtons.buttons[1].text = "Sign in directly to a server")
    check("while requesting a TV code, QrCard shows inline loading state", m.nodes.card.loading = true and m.nodes.card.errorTitle = "" and instr(1, m.nodes.card.status, "Preparing") > 0)
    check("Back on root QR code screen returns false (never bounces to bare front door)", onKeyEvent("back", true) = false and m.stage = "code" and m.top.leave = "")
    answer(lastSent(), {ok: false, status: 503, error: {code: "unavailable", message: "Unavailable"}})
    check("failed TV code creation stays on QR screen with inline card error and Try again button", m.stage = "code" and m.nodes.card.loading = false and m.nodes.card.errorTitle <> "" and m.nodes.card.errorBody <> "" and m.nodes.codeButtons.buttons[0].id = "retry" and m.nodes.codeButtons.buttons[2].id = "local")
    onButton(joinEvent("retry"))
    check("pressing Try again immediately requests a new TV code and returns card to loading", lastSent().path = "/v1/tv-codes" and m.nodes.card.loading = true and m.nodes.card.errorTitle = "")
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv_ok", code: "WXYZ-1234", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "https://web.getportico.tv/tv?code=WXYZ-1234", pollAfterMs: 5000}})
    check("successful retry clears card error/loading, shows QR code, and restores 2 standard buttons", m.nodes.card.loading = false and m.nodes.card.errorTitle = "" and m.nodes.card.code = "WXYZ-1234" and m.nodes.codeButtons.buttons.count() = 2 and m.nodes.codeButtons.buttons[1].id = "local")
    onButton(joinEvent("local"))
    check("pressing Sign in directly to a server leaves AccountPages with local", m.top.leave = "local")

    check("the code page is titled Activate Portico on this TV", instr(1, readAsciiFile("pkg:/components/screens/AccountPages.xml"), "text=""Activate Portico on this TV""") > 0)

    ' why the code page shows (a sign-out, or a server that turned out to use Portico Accounts) is a banner; what goes wrong is not
    fresh()
    start()
    check("with nothing to say there is no banner", m.nodes.codeNoticePlate.visible = false and m.nodes.codeNote.text = "")
    fresh()
    m.top.notice = "Cabin uses Portico Accounts. Sign in with yours to continue."
    start()
    check("a reason given before the page opens shows as a banner", m.stage = "code" and m.nodes.codeNoticePlate.visible = true and m.nodes.codeNoticeIcon.visible = true and m.nodes.codeNote.text = m.top.notice)
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv_n", code: "AAAA-BBBB", verifyUrl: "https://web.getportico.tv/tv", verifyUrlWithCode: "q", pollAfterMs: 5000}})
    check("and stays once the code is there", m.nodes.codeNoticePlate.visible = true and m.nodes.codeNote.text = m.top.notice)
    onSignedInHere({getData: function() as object : return {ok: false, status: 401} : end function, getRoSGNode: function() as object : return {ctx: m.ctx} : end function, ctx: {step: m.step}})
    check("a sign-in that failed takes its place without the banner", m.nodes.codeNoticePlate.visible = false and instr(1, m.nodes.codeNote.text, "That didn’t work.") = 1)

    ' Back from server chooser returns directly to QR code screen (never bare front door)
    fresh()
    signedInToServices()
    listOf([{serverId: "srv_1", name: "One", addresses: [home]}])
    check("Back from server chooser returns straight to QR code screen", onKeyEvent("back", true) = true and m.stage = "code" and m.top.leave = "")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub signedInToServices()
    start()
    answer(lastSent(), {ok: true, status: 200, data: {id: "tv9", code: "C", verifyUrl: "https://web.getportico.tv/device", verifyUrlWithCode: "q", pollAfterMs: 5000}})
    onPoll()
    answer(lastSent(), {ok: true, status: 200, data: {state: "approved", tokens: {accessToken: "acct"}}})
    answer(lastSent(), {ok: true, status: 200, data: {username: "sam"}})
end sub

' Services answers the server list: its payload is base64url JSON.
sub listOf(servers as object)
    bytes = createObject("roByteArray")
    bytes.fromAsciiString(formatJson({kind: "portico.server-list", servers: servers}))
    answer(lastSent(), {ok: true, status: 200, data: {list: {payload: urlSafe(bytes.toBase64String())}}})
end sub

' A new set of pages, as the sign-in screen makes one.
sub fresh()
    m.sent = []
    m.nodes = {}
    m.top = {signedIn: invalid, leave: "", notice: "", active: false, nodes: m.nodes, setFocus: function(on as boolean) as boolean : return true : end function,
        getScene: function() as object : return {dialog: invalid} : end function,
        findNode: function(id as string) as object
            if m.nodes[id] = invalid then m.nodes[id] = standIn(id)
            return m.nodes[id]
        end function}
    m.tokens = invalid
    init()
end sub

function standIn(id as string) as object
    return {id: id, text: "", control: "", translation: [0, 0], visible: true, children: [], rowHeight: 84,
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
    if request.callback = "onSignedInHere" then onSignedInHere(event)
    if request.callback = "onJoinSystem" then onJoinSystem(event)
    if request.callback = "onInvitation" then onInvitation(event)
    if request.callback = "onAccepted" then onAccepted(event)
    if request.callback = "onRedeem" then onRedeem(event)
    if request.callback = "onAccount" then onAccount(event)
    if request.callback = "onServers" then onServers(event)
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

' --- stand-ins for what the pages' other scripts give them ------------------------------------

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string, token = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, origin: origin, token: token})
    return {}
end function

function colours() as object
    return {accent: "0x409FD4FF", raised: "", text: "0xEDF5FAFF", accentStrong: "", danger: "", textTertiary: "", textSecondary: "0xBDCCD6FF"}
end function

function frames() as object
    return {gutter: 200, signIn: {markX: 120, markY: 72, pageX: 120, noteY: 760, codeNoticeY: 744, cardX: 1060, cardY: 212, activateTitleBottom: 452, activateBodyY: 470, activateButtonsY: 628, termsY: 937,
        chooserEyebrowY: 200, chooserTitleY: 236, chooserBodyY: 336, rowsY: 412, rowsHeight: 376, chooserButtonsY: 828,
        chooserWaitEyebrowY: 396, chooserWaitTitleY: 432, chooserWaitRowY: 552, chooserCountY: 924, chooserHelpY: 960}}
end function

function typeRoles() as object
    return {authBody: [400, 26, 38]}
end function

sub setType(node as object, role as string, colour as string)
end sub

' Roku's digest is not in the interpreter: a stand-in secret and a stand-in digest of it
function secretText() as string
    return "S0123456789abcdefghijklmnopqrstuvwxyzABCDEF"
end function

function digestText(text as string) as string
    return "D0123456789abcdefghijklmnopqrstuvwxyzABCDEF"
end function

function urlSafe(base64 as string) as string
    return base64.replace("+", "-").replace("/", "_").replace("=", "")
end function

function joinEvent(data as object) as object
    return {data: data, getData: function() as object : return m.data : end function}
end function

' Roku's keyboard dialog: a stand-in the test answers by setting its text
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
