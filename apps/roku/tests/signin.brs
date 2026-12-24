' The sign-in screen's own code (components/screens/SignInScreen.brs) run in the brs interpreter
' with stand-ins for the screen's nodes and for api(): what it does with a server's answer that
' arrives after the viewer has moved on. Run with tools/test.sh; nothing here runs on a Roku.

sub main()
    m.failed = 0
    m.passed = 0
    a = "https://a.example"
    b = "https://b.example"

    ' Direct QR sign-in: SignInScreen opens directly on the account QR code screen (no bare front-door stage)
    fresh()
    check("SignInScreen opens directly on account QR stage and calls start()", m.stage = "account" and m.nodes.account.visible = true and m.nodes.account.started = 1)
    check("Back on root account QR stage bubbles false to exit app / cancel switch", onKeyEvent("back", true) = false)
    m.top.notice = "You were signed out of Home."
    onNotice()
    check("sign-out notice forwards directly to AccountPages", m.nodes.account.notice = "You were signed out of Home.")
    onAccountLeft({getData: function() as string : return "local" : end function})
    check("leaving AccountPages with local opens the direct sign-in page and cleans up account", m.stage = "local" and m.nodes.account.cleanup = true)
    check("Back from local returns straight to account QR stage (never a bare front door)", onKeyEvent("back", true) = true and m.stage = "account" and m.nodes.account.started = 2)

    directSignIn(a, b)

    ' a password answer in time signs in, under the address the password was sent to
    fresh()
    choose(a)
    submit()
    check("the password goes to the server being signed in to", lastSent().origin = a and lastSent().path = "/v1/auth/sign-in")
    answer(lastSent(), {ok: true, status: 200, data: {session: {accessToken: "from-a"}}})
    check("an answer in time signs in under its own server", m.top.signedIn <> invalid and m.top.signedIn.origin = a and m.top.signedIn.session.accessToken = "from-a")
    check("the sign-in names the server's id, from the same server", m.top.signedIn.serverId = "srv")

    ' the viewer goes back and chooses another server before the first one answers
    fresh()
    choose(a)
    submit()
    fromA = lastSent()
    onKeyEvent("back", true)
    choose(b)
    submit()
    answer(fromA, {ok: true, status: 200, data: {session: {accessToken: "from-a"}}})
    check("a late password answer from another server is dropped", m.top.signedIn = invalid)
    check("and the page stays on the new server", m.stage = "local" and m.origin = b and m.address = b)

    ' the same for the two-step code
    fresh()
    choose(a)
    submit()
    answer(lastSent(), {ok: true, status: 200, data: {challenge: {token: "challenge-a"}}})
    check("a two-step challenge opens the pad", m.stage = "factor")
    onFactor({getData: function() as string : return "123456" : end function})
    fromA = lastSent()
    check("the password is forgotten once the pad is up", m.password = "")
    check("the two-step code goes to the server that asked for it", fromA.origin = a and fromA.body.challenge = "challenge-a")
    check("Back from the pad returns to the password, the address and username kept", onKeyEvent("back", true) and m.stage = "local" and m.localAt = "password" and m.address = a and m.username = "sam" and m.password = "")
    onKeyEvent("back", true)
    choose(b)
    submit()
    answer(fromA, {ok: true, status: 200, data: {session: {accessToken: "from-a"}}})
    check("a late two-step answer from another server is dropped", m.top.signedIn = invalid)

    ' a late code from the first server is not shown, or polled, at the second
    fresh()
    askCode(a)
    codeFromA = lastSent()
    onKeyEvent("back", true)
    askCode(b)
    answer(codeFromA, {ok: true, status: 200, data: {code: "AAAA-AAAA", deviceSecret: "secret-a"}})
    check("a late code from another server is not shown", m.pending = invalid and m.nodes.card.code = "")

    ' a two-step sign-in that ran out is not a wrong code: back to the password with the server's reason
    fresh()
    choose(a)
    submit()
    answer(lastSent(), {ok: true, status: 200, data: {challenge: {token: "challenge-a"}}})
    onFactor({getData: function() as string : return "123456" : end function})
    answer(lastSent(), {ok: false, status: 403, error: {code: "two_factor_invalid", message: "That code is not right."}})
    check("a wrong two-step code keeps the pad up", m.stage = "factor" and m.nodes.factorPad.wrong = true)
    onFactor({getData: function() as string : return "123456" : end function})
    answer(lastSent(), {ok: false, status: 401, error: {code: "unauthorized", message: "This sign-in took too long. Sign in again."}})
    check("a two-step sign-in that ran out goes back with the reason", m.stage = "local" and m.localAt = "password" and m.nodes.localNote.text = "This sign-in took too long. Sign in again.")

    ' an account that must still set up two-step sign-in is told so, and is not let through
    fresh()
    choose(a)
    submit()
    answer(lastSent(), {ok: true, status: 200, data: {session: {accessToken: "t", twoStepSetupRequired: true}}})
    check("a sign-in that still needs two-step set-up is not let through", m.top.signedIn = invalid and m.stage = "local" and instr(1, m.nodes.localNote.text, "Set up two-step sign-in") = 1)

    ' servers found on this network: listed under their own name only when they answer as the server
    ' that announced itself, and opened held to that id
    fresh()
    go("local")
    m.discovery = {isSameNode: function(other as object) as boolean : return true : end function}
    found = {data: [{id: "srv_home", fp: "f", ip: "192.168.1.20", port: 32500}, {id: "srv_fake", fp: "f", ip: "192.168.1.30", port: 32500}],
        getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function, node: m.discovery}
    onFound(found)
    checks = []
    for each request in m.sent
        if request.callback = "onNearbySystem" then checks.push(request)
    end for
    check("each found server is asked at its own address", checks.count() = 2 and checks[0].origin = "http://192.168.1.20:32500" and checks[1].origin = "http://192.168.1.30:32500")
    answer(checks[0], {ok: true, status: 200, data: {id: "srv_home", name: "Home"}})
    answer(checks[1], {ok: true, status: 200, data: {id: "srv_other", name: "Impostor"}})
    check("only the one that answers as itself is listed", m.listed.count() = 1 and m.listed[0].name = "Home")
    m.localAt = "nearby"
    asked = m.sent.count()
    pressLocal()
    check("picking it fills in its address and moves on to the username, sending nothing", m.nodes.addressField.text = "192.168.1.20:32500" and m.address = "192.168.1.20:32500" and m.localAt = "username" and m.nodes.usernameField.on = true and m.sent.count() = asked)
    m.username = "sam"
    m.password = "pw"
    askServer("password")
    opening = lastSent()
    check("signing in there asks it who it is first, at the address it answered on", opening.callback = "onSystem" and opening.origin = "http://192.168.1.20:32500" and opening.ctx.expectedServerId = "srv_home")
    answer(opening, {ok: true, status: 200, data: {id: "srv_changed", name: "Home", signIn: "local", signInMethods: ["password"]}})
    check("and stops, sending no password, if it then answers as another server", m.stage = "local" and lastSent().path = "/v1/system" and instr(1, m.nodes.localNote.text, "No Portico server answered") = 1)
    typeField("address", "192.168.1.99")
    askServer("password")
    check("a typed address is not held to the server picked before it", lastSent().ctx.expectedServerId = "" and lastSent().origin = "http://192.168.1.99:32500")

    ' a found server nobody has set up yet is not filled in
    cancelAttempt()
    asked = m.sent.count()
    openNearby({id: "srv_new", name: "Den", origin: "http://192.168.1.40:32500", setupRequired: true})
    check("a found server not set up yet says where to set it up", instr(1, m.nodes.localNote.text, "Nobody has set up Den yet.") = 1 and m.address = "192.168.1.99" and m.sent.count() = asked)

    ' a late check of a found server after Back is dropped
    fresh()
    go("local")
    m.discovery = {isSameNode: function(other as object) as boolean : return true : end function}
    onFound({data: [{id: "srv_home", fp: "f", ip: "192.168.1.20", port: 32500}], getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return {isSameNode: function(o as object) as boolean : return true : end function} : end function})
    pending = lastSent()
    onKeyEvent("back", true)
    answer(pending, {ok: true, status: 200, data: {id: "srv_home", name: "Home"}})
    check("a found server's late answer after Back lists nothing", m.listed = invalid or m.listed.count() = 0)

    ' Sign in directly to a server: the server last used is asked first, held to its id; an answer already being
    ' asked about is not asked again; a server found stays listed when Back comes to the page again
    fresh()
    m.kept = {origin: "https://192.168.1.30:32500", serverId: "srv_last"}
    showLocal()
    check("the server last used is asked first", lastSent().origin = "https://192.168.1.30:32500" and lastSent().path = "/v1/system")
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_last", name: "Last"}})
    check("and is listed as last used", m.listed.count() = 1 and m.listed[0].name = "Last" and m.nodes.nearbyRows.children[0].model.help = "Last used on this TV")
    m.discovery = {isSameNode: function(other as object) as boolean : return true : end function}
    found = {data: [{id: "srv_home", fp: "f", ip: "192.168.1.20", port: 32500}], getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return {isSameNode: function(o as object) as boolean : return true : end function} : end function}
    onFound(found)
    asked = m.sent.count()
    onFound(found)
    check("a server already being asked is not asked again", m.sent.count() = asked)
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_home", name: "Home"}})
    showAccount()
    showLocal()
    check("found servers stay listed when the page is shown again", m.listed.count() = 2)
    pickedAt = m.listed[1].id
    m.nearbyAt = 1
    m.nearby.unshift({id: "srv_first", ip: "192.168.1.5", origin: "http://192.168.1.5:32500", name: "First"})
    drawNearby()
    check("a server listed above the one in focus does not move focus to another", m.listed[m.nearbyAt].id = pickedAt)
    ' Search again starts the list over; an answer to the search before it is taken only for a server still asked about
    m.nearby.push({id: "srv_slow", ip: "192.168.1.60", candidates: ["http://192.168.1.60:32500"], origin: ""})
    checkNearby(m.nearby.count() - 1)
    slow = lastSent()
    onSearchAgain()
    check("Search again asks the network and the last server again", m.listed.count() = 0 and lastSent().origin = "https://192.168.1.30:32500" and m.discovery.control = "run")
    answer(slow, {ok: true, status: 200, data: {id: "srv_slow", name: "Slow"}})
    check("an answer to the search before it lists nothing", m.listed.count() = 0)
    m.kept = invalid

    ' Leaving local stage or cleanup cancels, unobserves, stops, and releases DiscoveryTask
    fresh()
    go("local")
    unobserved = []
    task = {
        cancel: false, control: "run", unobserved: unobserved,
        isSameNode: function(other as object) as boolean : return true : end function,
        unobserveField: sub(f as string)
            m.unobserved.push(f)
        end sub
    }
    m.discovery = task
    showAccount()
    check("leaving local cancels, stops, unobserves, and releases DiscoveryTask", task.cancel = true and task.control = "stop" and task.unobserved.join(",") = "found,done" and m.discovery = invalid)

    go("local")
    task2 = {cancel: false, control: "run", unobserved: [], isSameNode: function(other as object) as boolean : return true : end function, unobserveField: sub(f as string) : m.unobserved.push(f) : end sub}
    m.discovery = task2
    onCleanup()
    check("onCleanup cancels and releases DiscoveryTask on screen unmount", task2.cancel = true and task2.control = "stop" and m.discovery = invalid)

    ' Local discovery card shows spinner status when empty and hides it when servers arrive
    fresh()
    check("all SignInScreen wordmarks share exact [markX, markY] anchor", m.nodes.localMark.translation[0] = 120 and m.nodes.localMark.translation[1] = 72 and m.nodes.codeMark.translation[0] = 120 and m.nodes.codeMark.translation[1] = 72 and m.nodes.factorMark.translation[0] = 120 and m.nodes.factorMark.translation[1] = 72)
    showLocal()
    check("local screen shows On this network label and discovery status card while empty", m.nodes.nearbyLabel.text = "On this network" and m.nodes.nearbyEmpty.visible = true and m.nodes.nearbyStatus.text = "Looking on this network…" and m.nodes.nearbySpin.control = "start")
    m.discovery = {isSameNode: function(other as object) as boolean : return true : end function}
    onDiscoveryDone({getRoSGNode: function() as object : return m.node : end function, node: m.discovery})
    check("discovery timeout updates status text while keeping On this network heading", m.nodes.nearbyLabel.text = "On this network" and instr(1, m.nodes.nearbyStatus.text, "Still looking") > 0)
    m.discovery = {isSameNode: function(other as object) as boolean : return true : end function}
    onFound({data: [{id: "srv_lan", fp: "f", ip: "192.168.1.50", port: 32500}], getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function, node: m.discovery})
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv_lan", name: "LAN"}})
    check("listing a server hides empty discovery card and stops spinner", m.nodes.nearbyEmpty.visible = false and m.nodes.nearbySpin.control = "stop")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

' The direct sign-in page: address, username and password on one page, the server always asked how it
' signs people in before anything is sent to it.
sub directSignIn(a as string, b as string)
    direct = {id: "srv", name: "Server", signIn: "local", signInMethods: ["password", "code"]}
    hosted = {id: "srv_p", name: "Cabin", signIn: "portico", signInMethods: ["portico", "code"]}

    layout = readAsciiFile("pkg:/components/screens/SignInScreen.xml")
    check("the page is titled Sign in directly to a server, beside the servers on this network", instr(1, layout, "text=""Sign in directly to a server""") > 0 and instr(1, layout, "text=""On this network""") > 0)
    fresh()
    showLocal()
    check("the page starts on the server's address, with a code disabled until there is one", m.localAt = "address" and m.nodes.addressField.on = true and codeButton().disabled = true)
    check("its buttons are Sign in, Use a code from another device and Back", m.nodes.localButtons.buttons[0].text = "Sign in" and codeButton().text = "Use a code from another device" and m.nodes.localButtons.buttons[2].text = "Back")
    pressLocal()
    check("OK on a field opens Roku's keyboard, the password's hidden", m.dialog.title = "Server address" and m.dialog.secret = false)
    m.dialog.text = " " + a + " "
    onAnswered()
    m.dialog = invalid
    check("the address is kept, focus goes on to the username, and a code can be used", m.address = a and m.nodes.addressField.text = a and m.localAt = "username" and codeButton().disabled = false)
    typeField("username", "sam")
    pressLocal()
    check("the password is typed hidden", m.localAt = "password" and m.dialog.title = "Password" and m.dialog.secret = true)
    m.dialog.text = "secret"
    onAnswered()
    m.dialog = invalid
    check("and shows only as dots", m.password = "secret" and m.nodes.passwordField.text = "••••••" and m.localAt = "buttons")

    ' one press: who the server is, then the sign-in, at the address that answered
    count = m.sent.count()
    pressButton("signIn")
    check("Sign in asks the server who it is before sending anything", m.sent.count() = count + 1 and lastSent().method = "GET" and lastSent().path = "/v1/system" and lastSent().body = invalid)
    pressButton("signIn")
    check("a second press while it asks sends nothing more", m.sent.count() = count + 1)
    answer(lastSent(), {ok: true, status: 200, data: direct})
    check("a server with its own sign-in gets the username and password at once", m.sent.count() = count + 2 and lastSent().path = "/v1/auth/sign-in" and lastSent().origin = a and lastSent().body.username = "sam" and lastSent().body.password = "secret" and m.stage = "local")
    answer(lastSent(), {ok: false, status: 401, error: {code: "sign_in_failed", message: "That username or password is not right."}})
    check("wrong words stay on the page with the reason, the address and the username", m.stage = "local" and m.nodes.localNote.text = "That username or password is not right." and m.address = a and m.nodes.addressField.text = a and m.username = "sam" and m.password = "" and m.localAt = "password")
    typeField("password", "right")
    pressButton("signIn")
    answer(lastSent(), {ok: true, status: 200, data: direct})
    answer(lastSent(), {ok: true, status: 200, data: {session: {accessToken: "t"}}})
    check("the right ones sign in", m.top.signedIn <> invalid and m.top.signedIn.origin = a and m.password = "")

    ' a server of Portico Accounts never gets the password
    for each system in [hosted, {id: "srv_p", name: "Cabin", signInMethods: ["portico", "code"]}, {id: "srv_p", name: "Cabin", signIn: "portico", signInMethods: ["password"]}]
        fresh()
        fillIn(b)
        askServer("password")
        answer(lastSent(), {ok: true, status: 200, data: system})
        posts = 0
        for each request in m.sent
            if request.method <> "GET" then posts = posts + 1
        end for
        check("a Portico Accounts server is sent no password", posts = 0 and m.password = "" and m.nodes.passwordField.text = "")
        check("and the Portico Account's code shows with the reason", m.stage = "account" and m.nodes.account.started = 2 and m.nodes.account.notice = "Cabin uses Portico Accounts. Sign in with yours to continue.")
        showLocal()
        showAccount()
        check("the reason is gone the next time that page is opened", m.nodes.account.notice = "")
    end for

    fresh()
    fillIn(b)
    askServer("password")
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv", name: "Odd", signInMethods: ["code"]}})
    check("a server that names no known sign-in is sent no password", m.stage = "local" and lastSent().path = "/v1/system" and instr(1, m.nodes.localNote.text, "Odd did not say how to sign in.") = 1)
    askServer("password")
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv", name: "New", setupRequired: true, signIn: "local", signInMethods: ["password"]}})
    check("nor is one that nobody has set up", m.stage = "local" and lastSent().path = "/v1/system" and instr(1, m.nodes.localNote.text, "New has not been set up yet.") = 1)
    askServer("password")
    answer(lastSent(), {ok: false, status: 0, error: {code: "unreachable", message: "x"}})
    check("an address nothing answers at says so and keeps what was typed", instr(1, m.nodes.localNote.text, "No Portico server answered") = 1 and m.address = b and m.username = "sam" and m.password = "pw")

    ' changing the page while a server is being asked drops the answer
    askServer("password")
    asking = lastSent()
    m.localAt = "address"
    pressLocal()
    m.dialog = invalid
    answer(asking, {ok: true, status: 200, data: direct})
    check("opening a field drops the answer to what was asked before", lastSent().path = "/v1/system" and m.stage = "local")

    ' a missing word is asked for where it goes
    fresh()
    showLocal()
    pressButton("signIn")
    check("Sign in with no address goes to the address", m.localAt = "address" and m.nodes.localNote.text = "Enter a server address." and m.sent.count() = 0)
    m.address = a
    pressButton("signIn")
    check("with no username, to the username", m.localAt = "username" and m.nodes.localNote.text = "Enter your username.")
    m.username = "sam"
    pressButton("signIn")
    check("with no password, to the password", m.localAt = "password" and m.nodes.localNote.text = "Enter your password.")

    ' a code from another device needs only the address, and works for either kind of server
    for each system in [direct, hosted]
        fresh()
        m.address = a
        showLocal()
        pressButton("code")
        check("a code asks the server who it is first", lastSent().path = "/v1/system" and lastSent().origin = a)
        answer(lastSent(), {ok: true, status: 200, data: system})
        check("then shows that server's code page", m.stage = "code" and lastSent().path = "/v1/auth/codes" and lastSent().origin = a and m.nodes.server.text = system.name and m.nodes.codeButtons.buttons.count() = 1)
        onCodeButton()
        check("whose button goes back to the page, the address kept", m.stage = "local" and m.address = a)
    end for

    ' every part is reached with the arrows, and each column can be left again
    fresh()
    showLocal()
    path = ""
    for each key in ["down", "down", "down", "down", "right", "left", "up", "up", "up", "up", "right", "down", "up", "left"]
        check("the page takes every arrow", onKeyEvent(key, true))
        path = path + m.localAt + " "
    end for
    check("with no server found, Right reaches Search again and Left comes back", path = "username password buttons buttons search buttons password username address address search search search address ")
    m.nearby = [{id: "s1", ip: "192.168.1.2", origin: "http://192.168.1.2:32500", name: "One"}, {id: "s2", ip: "192.168.1.3", origin: "http://192.168.1.3:32500", name: "Two", portico: true}]
    drawNearby()
    check("a found server that uses Portico Accounts says so", m.nodes.nearbyRows.children[1].model.help = "Uses Portico Accounts")
    path = ""
    for each key in ["right", "up", "down", "down", "down", "up", "left"]
        onKeyEvent(key, true)
        path = path + m.localAt + m.nearbyAt.toStr() + " "
    end for
    check("the found servers are walked one by one, then Search again", path = "nearby0 nearby0 nearby1 search1 search1 nearby1 address1 ")
    pressButton("back")
    check("Back goes to the Portico Account's code", m.stage = "account" and m.nodes.account.started = 2)

    ' a server that turns up while Roku's keyboard is open leaves focus with the keyboard
    fresh()
    showLocal()
    pressLocal()
    m.nodes.localStop.focused = false
    drawNearby()
    check("a server found while typing does not take focus from the keyboard", m.nodes.localStop.focused = false)
    onAskClosed({getRoSGNode: function() as object : return {isSameNode: function(o as object) as boolean : return true : end function} : end function})
    m.top.active = true
    onActive()
    check("and focus comes back to the page when it closes", m.dialog = invalid and m.nodes.localStop.focused = true)

    ' Switch server adds another server: the one in use is not offered again
    fresh()
    m.top.address = "home.example"
    onNotice()
    showLocal()
    check("the server last used is filled in after a sign-out", m.nodes.addressField.text = "home.example" and m.localAt = "username")
    askAddress()
    check("but not when adding another server", m.address = "" and m.nodes.addressField.text = "" and m.localAt = "address")
end sub

function codeButton() as object
    return m.nodes.localButtons.buttons[1]
end function

sub pressButton(id as string)
    onLocalButton({id: id, getData: function() as string : return m.id : end function})
end sub

' OK on a field, words typed with Roku's keyboard, and OK there.
sub typeField(id as string, text as string)
    m.localAt = id
    pressLocal()
    m.dialog.text = text
    onAnswered()
    m.dialog = invalid
end sub

' A new sign-in screen, as the app makes one.
sub fresh()
    m.sent = []
    m.nodes = {}
    m.dialog = invalid
    m.localFrom = invalid
    m.top = {signedIn: invalid, active: false, getScene: function() as object : return {dialog: invalid} : end function, notice: "", address: "", nodes: m.nodes, setFocus: function(on as boolean) as boolean : return true : end function, findNode: function(id as string) as object
        if m.nodes[id] = invalid then m.nodes[id] = {id: id, text: "", control: "", notice: "", started: 0, resumed: "", visible: false, cleanup: false, children: [], focused: false, on: false, buttons: [], active: false,
            setFocus: function(on as boolean) as boolean : m.focused = on : return true : end function,
            callFunc: function(name as string, arg = "" as dynamic) as dynamic
                if name = "start" then m.started = m.started + 1
                if name = "resume" then m.resumed = arg
                return invalid
            end function,
            observeField: function(field as string, callback as string) as boolean : return true : end function,
            removeChildrenIndex: function(count as integer, at as integer) as boolean : m.children = [] : return true : end function,
            createChild: function(kind as string) as object
                child = {translation: [0, 0], rowHeight: 84, model: invalid, on: false, separator: false}
                m.children.push(child)
                return child
            end function,
            getChildCount: function() as integer : return m.children.count() : end function,
            getChild: function(i as integer) as object : return m.children[i] : end function}
        return m.nodes[id]
    end function}
    init()
    m.pending = invalid
end sub

' The direct sign-in page filled in for a server.
sub fillIn(origin as string)
    m.address = origin
    m.username = "sam"
    m.password = "pw"
    m.picked = invalid
    if m.stage <> "local"
        showLocal()
        m.password = "pw"
    end if
end sub

' Sign in there, up to its answer that it is a server with a sign-in of its own: the password is then sent.
sub choose(origin as string)
    fillIn(origin)
    askServer("password")
end sub

sub submit()
    answer(lastSent(), {ok: true, status: 200, data: {id: "srv", name: "Server", signIn: "local", signInMethods: ["password"]}})
end sub

' Use a code from another device with that server: its code page is then showing.
sub askCode(origin as string)
    fillIn(origin)
    askServer("code")
    submit()
end sub

function lastSent() as object
    return m.sent[m.sent.count() - 1]
end function

sub answer(request as object, result as object)
    event = {result: result, ctx: request.ctx, getData: function() as object : return m.result : end function, getRoSGNode: function() as object : return m : end function}
    if request.callback = "onSystem" then onSystem(event)
    if request.callback = "onNearbySystem" then onNearbySystem(event)
    if request.callback = "onCode" then onCode(event)
    if request.callback = "onPasswordAnswer" then onPasswordAnswer(event)
    if request.callback = "onFactorAnswer" then onFactorAnswer(event)
end sub

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

' --- stand-ins for what the screen's other scripts give it -------------------------------------

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, origin: origin})
    return {}
end function

function colours() as object
    return {text: "", accentStrong: "", danger: "", textTertiary: "", textSecondary: ""}
end function

function frames() as object
    return {gutter: 200, rightEdge: 1824, signIn: {markX: 120, markY: 72, localTitleY: 0, localBodyY: 0, localFieldsY: 0, localFieldPitch: 0, fieldWidth: 860, nearbyLabelY: 0, nearbyRowsY: 0, localButtonsY: 0, localNoteY: 0, pageX: 120, eyebrowY: 0, titleY: 0, bodyY: 0,
        buttonsY: 0, noteY: 0, pressY: 0, factorTitleY: 0, factorBodyY: 0, factorBoxesY: 0, cardX: 0, cardY: 0, keysX: 0, keysY: 0}}
end function

function typeRoles() as object
    return {authBody: [400, 26, 38]}
end function

sub setType(node as object, role as string, colour as string)
end sub

function installationId() as string
    return "installation"
end function

' the store: nothing kept from an earlier sign-in, unless a check puts it there
function storeRead(key as string) as string
    if m.kept = invalid or m.kept[key] = invalid then return ""
    return m.kept[key]
end function

' Roku's keyboard dialog: a stand-in the test answers by setting its text
function keyboardDialog(title as string, message as string, text as string, secret as boolean) as object
    return {title: title, text: text, secret: secret, buttonSelected: 0, close: false, observeField: function(field as string, callback as string) as boolean : return true : end function}
end function
