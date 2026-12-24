sub init()
    c = colours()
    f = frames().signIn
    ' the wordmark stays locked at [markX, markY] across every sign-in page
    for each id in ["codeMark", "factorMark"]
        m.top.findNode(id).translation = [f.markX, f.markY]
    end for
    lines = {eyebrow: f.eyebrowY, how: f.bodyY, codeButtons: f.buttonsY, codeNote: f.noteY, press: f.pressY, factorTitle: f.factorTitleY, factorBody: f.factorBodyY}
    for each id in lines
        m.top.findNode(id).translation = [f.pageX, lines[id]]
    end for
    m.top.findNode("server").translation = [f.pageX - 3, f.titleY]     ' 3 left: the capital's own margin
    ' Sign in directly to a server: the fields from pageX, the servers found on this network from cardX
    m.top.findNode("localMark").translation = [f.markX, f.markY]
    lines = {localTitle: [f.pageX, f.localTitleY, "authTitle", c.text], localBody: [f.pageX, f.localBodyY, "authBody", c.textSecondary],
        nearbyLabel: [f.cardX, f.nearbyLabelY, "groupLabel", c.textTertiary], localNote: [f.pageX, f.localNoteY, "body", c.danger]}
    for each id in lines
        label = m.top.findNode(id)
        label.translation = [lines[id][0], lines[id][1]]
        setType(label, lines[id][2], lines[id][3])
    end for
    fields = localFields()
    for i = 0 to fields.count() - 1
        field = m.top.findNode(fields[i] + "Field")
        field.translation = [f.pageX, f.localFieldsY + i * f.localFieldPitch]
        field.fieldWidth = f.fieldWidth
    end for
    m.nearbyWidth = frames().rightEdge - f.cardX
    m.top.findNode("nearbyRows").translation = [f.cardX, f.nearbyRowsY]
    nearbyCard = m.top.findNode("nearbyCard")
    if c.raised <> invalid then nearbyCard.blendColor = c.raised
    nearbyCard.width = m.nearbyWidth
    nearbyCard.height = 88
    nearbyCard.translation = [f.cardX, f.nearbyRowsY]
    m.top.findNode("nearbyEmpty").translation = [f.cardX, f.nearbyRowsY]
    nearbySpinner = m.top.findNode("nearbySpinner")
    nearbySpinner.translation = [28, 30]
    if c.accent <> invalid then nearbySpinner.blendColor = c.accent else nearbySpinner.blendColor = c.accentStrong
    nearbyStatus = m.top.findNode("nearbyStatus")
    nearbyStatus.translation = [72, 0]
    nearbyStatus.width = m.nearbyWidth - 100
    setType(nearbyStatus, "body", c.textSecondary)
    m.localButtons = m.top.findNode("localButtons")
    m.localButtons.translation = [f.pageX, f.localButtonsY]
    m.localButtons.observeField("pressed", "onLocalButton")
    m.nearbyButtons = m.top.findNode("nearbyButtons")
    m.nearbyButtons.buttons = [{id: "search", text: "Search again", icon: "refresh"}]
    m.nearbyButtons.observeField("pressed", "onSearchAgain")
    localPress = m.top.findNode("localPress")
    localPress.translation = [f.pageX, f.pressY]
    localPress.hints = [{before: "Press", keys: ["Back"], text: "to go back."}]
    m.top.findNode("press").hints = [{before: "Press", keys: ["Back"], text: "to change the server address."}]
    m.code = m.top.findNode("code")
    m.factor = m.top.findNode("factor")
    m.localNote = m.top.findNode("localNote")
    m.local = m.top.findNode("local")
    m.nearbyRows = m.top.findNode("nearbyRows")
    m.codeButtons = m.top.findNode("codeButtons")
    m.codeNote = m.top.findNode("codeNote")
    m.factorPad = m.top.findNode("factorPad")
    m.poll = m.top.findNode("poll")
    m.card = m.top.findNode("card")
    m.card.translation = [f.cardX, f.cardY]
    m.factorPad.translation = [f.keysX, f.keysY]
    m.factorPad.boxesAt = [f.pageX - f.keysX, f.factorBoxesY - f.keysY]
    setType(m.top.findNode("eyebrow"), "eyebrow", c.accentStrong)
    setType(m.top.findNode("server"), "authTitle", c.text)
    setType(m.codeNote, "body", c.danger)
    setType(m.top.findNode("factorTitle"), "pageTitle", c.text)
    setType(m.top.findNode("factorBody"), "lede", c.textSecondary)
    ' the steps (tvl.lede): 26 px, the names to look for in bold and brighter
    how = m.top.findNode("how")
    body = typeRoles().authBody
    how.lineSpacing = body[2] - body[1] * 1.25
    how.drawingStyles = {
        "default": {fontUri: "pkg:/fonts/manrope-400.ttf", fontSize: body[1], color: "#" + mid(c.textSecondary, 3)},
        "b": {fontUri: "pkg:/fonts/manrope-700.ttf", fontSize: body[1], color: "#" + mid(c.text, 3)}
    }
    m.account = m.top.findNode("account")
    m.account.observeField("signedIn", "onAccountSignedIn")
    m.account.observeField("leave", "onAccountLeft")
    m.codeButtons.observeField("pressed", "onCodeButton")
    m.factorPad.observeField("entered", "onFactor")
    m.poll.observeField("fire", "onPoll")
    ' what the direct sign-in page's fields hold; the password is dropped whenever that page is left
    m.address = ""
    m.username = ""
    m.password = ""
    m.picked = invalid     ' the found server the address came from: {id, origin, shown}
    m.localAt = "address"  ' what has focus there: a field, "buttons", "nearby" (a found server) or "search"
    m.nearby = []
    m.listed = []          ' the found servers drawn, in their order
    m.nearbyAt = 0         ' the found server in focus
    m.step = 0
    m.attempt = 0
    m.busy = ""            ' what the page is asking a server for now: "password", "code", or "" for nothing
    ' Open directly on the QR code sign-in screen (no bare front-door screen)
    showAccount()
end sub

sub onNotice()
    if m.account <> invalid and m.top.notice <> invalid
        m.account.notice = m.top.notice
    end if
    if m.top.address <> "" and m.address = "" then m.address = m.top.address
end sub

sub onActive()
    if not m.top.active then return
    if m.stage = "code"
        m.codeButtons.active = true
    else if m.stage = "factor"
        m.factorPad.active = true
    else if m.stage = "local"
        paintLocal()
    else
        m.account.active = true
    end if
end sub

sub cleanupAccount()
    if m.account = invalid then return
    if (type(m.account) = "roSGNode" or type(m.account) = "Node") and m.account.hasField("cleanup")
        m.account.cleanup = true
    else if type(m.account) = "roAssociativeArray"
        m.account.cleanup = true
    end if
end sub

sub go(stage as string)
    m.stage = stage
    m.step = m.step + 1
    m.local.visible = (stage = "local")
    m.code.visible = (stage = "code")
    m.factor.visible = (stage = "factor")
    m.account.visible = (stage = "account")
    if stage <> "code"
        m.poll.control = "stop"
        if m.card <> invalid then m.card.loading = false
    end if
    if stage <> "account" then cleanupAccount()
    if stage <> "local"
        forgetPassword()
        stopDiscovery()
        spin = m.top.findNode("nearbySpin")
        if spin <> invalid then spin.control = "stop"
    end if
    onActive()
end sub

sub onCleanup()
    forgetPassword()
    stopDiscovery()
    spin = m.top.findNode("nearbySpin")
    if spin <> invalid then spin.control = "stop"
    if m.poll <> invalid then m.poll.control = "stop"
    if m.card <> invalid
        m.card.loading = false
        if (type(m.card) = "roSGNode" or type(m.card) = "Node") and m.card.hasField("cleanup")
            m.card.cleanup = true
        else if type(m.card) = "roAssociativeArray"
            m.card.cleanup = true
        end if
    end if
    if m.factorPad <> invalid
        if (type(m.factorPad) = "roSGNode" or type(m.factorPad) = "Node") and m.factorPad.hasField("cleanup") then m.factorPad.cleanup = true
    end if
    cleanupAccount()
end sub

' --- one sign-in, one server ----------------------------------------------------------------
' m.step counts every move of this screen: to another address, or to another page. A request is
' sent to the server being signed in to at that moment and carries the step, and its reply is
' taken only while the step is still the same. So an answer that arrives after the viewer has
' gone back or chosen another server is dropped: a sign-in one server gave is never kept under
' another server's address.

sub ask(method as string, path as string, body as dynamic, callback as string, code = "" as string, origin = "" as string, more = {} as object)
    if origin = "" then origin = m.origin
    ctx = {step: m.step, origin: origin, code: code}
    ctx.append(more)
    api(method, path, body, callback, ctx, true, "", origin)
end sub

function late(event as object) as boolean
    return event.getRoSGNode().ctx.step <> m.step
end function

' The direct sign-in page stays up while it asks a server, so its own requests are also counted by
' attempt: changing a field, or pressing the other button, drops the answer to what was asked
' before without dropping the checks of the servers found on this network.
function outdated(event as object) as boolean
    return late(event) or event.getRoSGNode().ctx.attempt <> m.attempt
end function

sub cancelAttempt()
    m.attempt = m.attempt + 1
    m.busy = ""
end sub

' --- Roku's keyboard, for the direct sign-in page's fields ----------------------------------

sub editField(id as string)
    cancelAttempt()        ' what is being asked would no longer match the page
    localSays("")
    if id = "address"
        typeIn("Server address", "The address of your Portico server, such as 192.168.1.20 or media.example.com.", m.address, false, id)
    else if id = "username"
        typeIn("Username", "Your username on this server.", m.username, false, id)
    else
        typeIn("Password", "Your password on this server.", m.password, true, id)
    end if
end sub

sub typeIn(title as string, message as string, text as string, secret as boolean, after as string)
    dialog = keyboardDialog(title, message, text, secret)
    dialog.observeField("buttonSelected", "onAnswered")
    dialog.observeField("wasClosed", "onAskClosed")
    m.after = after
    m.dialog = dialog
    m.top.getScene().dialog = dialog
end sub

' What was typed goes into its field, and focus on to the next thing to fill in or press.
sub onAnswered()
    dialog = m.dialog
    if dialog = invalid then return
    after = m.after
    m.after = ""
    if dialog.buttonSelected = 0
        if after = "address"
            m.address = dialog.text.trim()
            if m.address <> "" then m.localAt = "username"
        else if after = "username"
            m.username = dialog.text.trim()
            if m.username <> "" then m.localAt = "password"
        else if after = "password"
            m.password = dialog.text
            if m.password <> "" then m.localAt = "buttons"
        end if
        drawFields()
    end if
    dialog.close = true
end sub

sub onAskClosed(event as object)
    ' the dialog that closed may be an earlier one (the username's, with the password's already open)
    if m.dialog <> invalid and not event.getRoSGNode().isSameNode(m.dialog) then return
    m.dialog = invalid
    onActive()
end sub

' --- direct QR sign-in (AccountPages) and Sign in directly to a server ----------------------

' `notice` is why the Portico Account page shows now; without one it keeps why sign-in is showing at all.
sub showAccount(notice = "" as string)
    go("account")
    if m.account <> invalid
        if notice = "" and m.top.notice <> invalid then notice = m.top.notice
        m.account.notice = notice
        if type(m.account) = "roSGNode" or type(m.account) = "Node"
            m.account.callFunc("start")
        else if m.account.callFunc <> invalid
            m.account.callFunc("start")
        end if
    end if
end sub

' "Sign in directly to a server" leaves AccountPages for the direct sign-in page.
sub onAccountLeft(event as object)
    if event.getData() = "local"
        showLocal()
    else
        showAccount()
    end if
end sub

' From Switch server, to add another server: the one in use is not offered as the address again.
sub askAddress()
    m.address = ""
    m.picked = invalid
    showLocal()
end sub

sub openAccount(serverId as string)
    go("account")
    if m.account <> invalid
        if type(m.account) = "roSGNode" or type(m.account) = "Node"
            m.account.callFunc("resume", serverId)
        else if m.account.callFunc <> invalid
            m.account.callFunc("resume", serverId)
        end if
    end if
end sub

sub onAccountSignedIn(event as object)
    onCleanup()
    m.top.signedIn = event.getData()
end sub

' --- Sign in directly to a server: address, username and password, and the servers on this network ---

function localFields() as object
    return ["address", "username", "password"]
end function

' `why` says what went wrong on a page after this one, and `at` is where focus starts.
sub showLocal(why = "" as string, at = "" as string)
    if at = "" and m.address = "" then at = "address"
    if at = "" then at = "username"
    m.localAt = at
    m.nearbyAt = 0
    cancelAttempt()
    drawFields()
    localSays(why, true)
    go("local")
    ' servers found earlier stay listed while this page is open (Back to it asks again)
    if m.nearby = invalid then m.nearby = []
    kept = []
    for each entry in m.nearby
        if entry.origin <> "" then kept.push(entry)
    end for
    m.nearby = kept
    searchNearby()
end sub

sub drawFields()
    m.top.findNode("addressField").text = m.address
    m.top.findNode("usernameField").text = m.username
    m.top.findNode("passwordField").text = string(len(m.password), "•")
    ' a code needs only the server's address; emptied first so that the row starts on Sign in again
    m.localButtons.buttons = []
    m.localButtons.buttons = [{id: "signIn", text: "Sign in", icon: ""}, {id: "code", text: "Use a code from another device", icon: "", disabled: (m.address = "")}, {id: "back", text: "Back", icon: ""}]
end sub

sub localSays(text as string, isError = false as boolean)
    c = colours()
    if isError then m.localNote.color = c.danger else m.localNote.color = c.textSecondary
    m.localNote.text = text
end sub

sub forgetPassword()
    m.password = ""
    m.top.findNode("passwordField").text = ""
end sub

' Focus goes where m.localAt says, unless Roku's keyboard is up: it closes back to here.
sub paintLocal()
    if m.localAt = "nearby" and m.listed.count() = 0 then m.localAt = "search"
    for each id in localFields()
        m.top.findNode(id + "Field").on = (m.localAt = id)
    end for
    for i = 0 to m.nearbyRows.getChildCount() - 1
        m.nearbyRows.getChild(i).on = (m.localAt = "nearby" and i = m.nearbyAt)
    end for
    if m.stage <> "local" or m.dialog <> invalid then return
    if m.localAt = "buttons"
        m.localButtons.active = true
    else if m.localAt = "search"
        m.nearbyButtons.active = true
    else
        m.top.findNode("localStop").setFocus(true)
    end if
end sub

sub focusLocal(at as string)
    m.localAt = at
    paintLocal()
end sub

' Up and Down stay in their column; Right and Left cross between the fields and the found servers.
sub moveLocal(key as string)
    column = ["address", "username", "password", "buttons"]
    row = -1
    for i = 0 to column.count() - 1
        if column[i] = m.localAt then row = i
    end for
    if row >= 0
        if key = "up" and row > 0 then focusLocal(column[row - 1])
        if key = "down" and row < column.count() - 1 then focusLocal(column[row + 1])
        if key = "right"
            m.localFrom = m.localAt
            m.nearbyAt = 0
            focusLocal("nearby")      ' or Search again while nothing is listed
        end if
        return
    end if
    if key = "left"
        if m.localFrom = invalid then m.localFrom = "address"
        focusLocal(m.localFrom)
    else if key = "up" and m.localAt = "search"
        if m.listed.count() = 0 then return
        m.nearbyAt = m.listed.count() - 1
        focusLocal("nearby")
    else if key = "up" and m.localAt = "nearby" and m.nearbyAt > 0
        m.nearbyAt = m.nearbyAt - 1
        paintLocal()
    else if key = "down" and m.localAt = "nearby"
        if m.nearbyAt < m.listed.count() - 1 then m.nearbyAt = m.nearbyAt + 1 else m.localAt = "search"
        paintLocal()
    end if
end sub

sub pressLocal()
    if m.localAt = "nearby"
        openNearby(m.listed[m.nearbyAt])
    else if m.localAt <> "buttons" and m.localAt <> "search"
        editField(m.localAt)
    end if
end sub

sub onLocalButton(event as object)
    which = event.getData()
    if which = "back"
        showAccount()
    else if which = "code"
        askServer("code")
    else
        askServer("password")
    end if
end sub

' Asks the network again, beginning with the server this TV last signed in to, held to the id it had then.
sub searchNearby()
    m.nearbyStatusText = "Looking on this network…"
    drawNearby()
    lastOrigin = storeRead("origin")
    lastId = storeRead("serverId")
    if lastOrigin <> "" and lastId <> "" and nearbyIndex(lastId) < 0
        m.nearby.push({id: lastId, ip: "", last: true, candidates: [lastOrigin], origin: ""})
        checkNearby(m.nearby.count() - 1)
    end if
    discover()
end sub

sub onSearchAgain()
    m.nearby = []
    searchNearby()
end sub

' One round of asking the network (DiscoveryTask); another starts when a round ends with nothing listed.
sub discover()
    stopDiscovery()
    m.discovery = createObject("roSGNode", "DiscoveryTask")
    m.discovery.observeField("found", "onFound")
    m.discovery.observeField("done", "onDiscoveryDone")
    m.discovery.control = "run"
end sub

sub stopDiscovery()
    if m.discovery = invalid then return
    if getInterface(m.discovery, "ifSGNodeField") <> invalid
        m.discovery.unobserveField("found")
        m.discovery.unobserveField("done")
    else if m.discovery.unobserveField <> invalid
        m.discovery.unobserveField("found")
        m.discovery.unobserveField("done")
    end if
    m.discovery.cancel = true
    m.discovery.control = "stop"
    m.discovery = invalid
end sub

sub onDiscoveryDone(event as object)
    if m.stage <> "local" or m.discovery = invalid or not event.getRoSGNode().isSameNode(m.discovery) then return
    if m.listed.count() = 0
        m.nearbyStatusText = "No Portico server has answered on this network yet. Still looking…"
        m.top.findNode("nearbyStatus").text = m.nearbyStatusText
        discover()
    else
        stopDiscovery()
    end if
end sub

function nearbyIndex(id as string) as integer
    for i = 0 to m.nearby.count() - 1
        if m.nearby[i].id = id then return i
    end for
    return -1
end function

' Each answer is only a hint: the server is asked at its own address, and listed under the name it
' gives there only when it names the same id.
sub onFound(event as object)
    if m.stage <> "local" or m.discovery = invalid or not event.getRoSGNode().isSameNode(m.discovery) then return
    ' each answer as it arrives; a server already listed (or being asked) is not asked again
    ' a server this TV knows from its Portico Account's signed list must announce that key's fingerprint
    prints = parseJson(storeRead("porticoPrints:" + storeRead("porticoAccountId")))
    for each record in event.getData()
        if not printHolds(prints, record)
            ' another machine announcing a known server's id with a different key: not listed
        else if nearbyIndex(record.id) < 0
            m.nearby.push({id: record.id, ip: record.ip, candidates: addressCandidates(record.ip + ":" + record.port.toStr()), origin: ""})
            checkNearby(m.nearby.count() - 1)
        end if
    end for
end sub

sub checkNearby(index as integer)
    entry = m.nearby[index]
    candidates = dedupeAddresses(entry.candidates)
    if candidates.count() = 0 then return      ' it did not answer as itself at its address: not listed
    ask("GET", "/v1/system", invalid, "onNearbySystem", "", candidates[0], {probeAddresses: candidates, expectedServerId: entry.id, timeoutMs: 3500})
end sub

sub onNearbySystem(event as object)
    if late(event) then return
    ctx = event.getRoSGNode().ctx
    result = event.getData()
    ' found by id: Search again may have started the list over since this was asked
    index = nearbyIndex(ctx.expectedServerId)
    if index < 0 then return
    entry = m.nearby[index]
    if result.ok and result.data <> invalid and result.data.id = entry.id
        winner = ctx.origin
        if result.origin <> invalid and result.origin <> "" then winner = result.origin
        entry.origin = winner
        entry.name = result.data.name
        entry.setupRequired = (result.data.setupRequired = true)
        entry.portico = (signInKind(result.data) = "portico")
        drawNearby()
    end if
end sub

sub drawNearby()
    f = frames().signIn
    ' a server listed above the one in focus must not move focus to another server
    keptId = ""
    if m.nearbyAt < m.listed.count() then keptId = m.listed[m.nearbyAt].id
    m.nearbyAt = 0
    m.nearbyRows.removeChildrenIndex(m.nearbyRows.getChildCount(), 0)
    m.listed = []
    y = 0
    for each entry in m.nearby
        if entry.origin <> "" and m.listed.count() < 4      ' four rows fit above Search again
            row = m.nearbyRows.createChild("ListRow")
            row.rowWidth = m.nearbyWidth
            help = entry.ip
            if entry.last = true then help = "Last used on this TV"
            if entry.portico = true then help = "Uses Portico Accounts"
            if entry.setupRequired then help = "Nobody has set it up yet"
            row.model = {label: entry.name, help: help, scope: "", value: "", control: "", switchOn: false, icon: "server", danger: false}
            row.translation = [0, y]
            row.separator = (y > 0)
            y = y + row.rowHeight
            if entry.id = keptId then m.nearbyAt = m.listed.count()
            m.listed.push(entry)
        end if
    end for
    m.top.findNode("nearbyLabel").text = "On this network"
    empty = (m.listed.count() = 0)
    cardH = y
    if empty then cardH = 88
    m.top.findNode("nearbyCard").height = cardH
    m.top.findNode("nearbyEmpty").visible = empty
    if empty
        if m.nearbyStatusText = invalid or m.nearbyStatusText = "" then m.nearbyStatusText = "Looking on this network…"
        m.top.findNode("nearbyStatus").text = m.nearbyStatusText
        if m.stage = "local" then m.top.findNode("nearbySpin").control = "start"
    else
        m.top.findNode("nearbySpin").control = "stop"
    end if
    m.nearbyButtons.translation = [f.cardX, f.nearbyRowsY + cardH + 32]
    paintLocal()
end sub

' A found server fills the address in, held to the id it announced until the address is changed.
sub openNearby(entry as object)
    cancelAttempt()
    if entry.setupRequired
        localSays("Nobody has set up " + entry.name + " yet. Set it up from a phone or a computer, then come back here.", true)
        return
    end if
    localSays("")
    m.address = addressShown(entry.origin)
    m.picked = {id: entry.id, origin: entry.origin, shown: m.address}
    drawFields()
    focusLocal("username")
end sub

' --- asking the server how it signs people in, always before anything is sent to it ------------------

' `what` is what follows once the server has said: "password" signs in with the username and
' password on the page, "code" shows a code to approve on another device.
sub askServer(what as string)
    if m.busy = what then return      ' already asking
    cancelAttempt()
    candidates = []
    expectedId = ""
    if m.picked <> invalid and m.picked.shown = m.address
        candidates = [m.picked.origin]
        expectedId = m.picked.id
    else
        candidates = dedupeAddresses(addressCandidates(m.address))
    end if
    missing = ""
    if candidates.count() = 0
        missing = "address"
        localSays("Enter a server address.", true)
    else if what = "password" and m.username = ""
        missing = "username"
        localSays("Enter your username.", true)
    else if what = "password" and m.password = ""
        missing = "password"
        localSays("Enter your password.", true)
    end if
    if missing <> ""
        focusLocal(missing)
        return
    end if
    m.busy = what
    localSays("Looking for the server…")
    ask("GET", "/v1/system", invalid, "onSystem", "", candidates[0], {attempt: m.attempt, probeAddresses: candidates, expectedServerId: expectedId, timeoutMs: 3500})
end sub

' "portico" for a server whose people sign in with a Portico Account, "local" for one that takes a
' username and password itself, or "" when it names no way in that this app knows. Anything that
' points to Portico Accounts wins, since a password must never go to such a server.
function signInKind(system as object) as string
    if system.signIn <> invalid and system.signIn = "portico" then return "portico"
    kind = ""
    if system.signIn <> invalid and system.signIn = "local" then kind = "local"
    if system.signInMethods <> invalid
        for each method in system.signInMethods
            if method = "portico" then return "portico"
            if method = "password" then kind = "local"
        end for
    end if
    return kind
end function

sub onSystem(event as object)
    if outdated(event) then return
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    what = m.busy
    m.busy = ""
    ' a found server must answer as the server that announced itself
    if not result.ok or result.data = invalid or result.data.id = invalid or (ctx.expectedServerId <> "" and result.data.id <> ctx.expectedServerId)
        localSays("No Portico server answered at that address. Check the address, and that this TV is on the same network as the server.", true)
        return
    end if
    m.origin = ctx.origin
    if result.origin <> invalid and result.origin <> "" then m.origin = result.origin
    m.system = result.data
    if m.system.setupRequired = true
        localSays(m.system.name + " has not been set up yet. Set it up from a phone or a computer, then come back here.", true)
        return
    end if
    if what = "code"
        showCode()
        return
    end if
    kind = signInKind(m.system)
    if kind = "portico"
        showAccount(m.system.name + " uses Portico Accounts. Sign in with yours to continue.")
    else if kind = "local"
        signInWithPassword()
    else
        localSays(m.system.name + " did not say how to sign in. Update Portico on this TV, then try again.", true)
    end if
end sub

' --- the code a phone or computer approves ---------------------------------------------------

function thisDevice() as object
    info = createObject("roDeviceInfo")
    app = createObject("roAppInfo")
    return {installationId: installationId(), name: info.getFriendlyName(), platform: "roku", app: "portico-roku", appVersion: app.getVersion()}
end function

sub showCode()
    shown = addressShown(m.origin)
    m.top.findNode("server").text = m.system.name
    m.top.findNode("how").text = "On a phone signed in to " + m.system.name + ", open <b>Portico › Settings › Link a TV</b>, or on a computer open <b>" + shown + "/device</b>."
    m.card.address = shown + "/device"
    m.card.code = ""
    m.card.link = ""
    m.codeNote.text = ""
    if signInKind(m.system) = "local"
        m.codeButtons.buttons = [{id: "password", text: "Use a password instead", icon: ""}]
    else
        m.codeButtons.buttons = [{id: "back", text: "Back", icon: ""}]
    end if
    go("code")
    newCode()
end sub

sub newCode()
    m.poll.control = "stop"
    m.card.code = ""
    m.card.link = ""
    m.card.errorTitle = ""
    m.card.errorBody = ""
    m.card.status = "Preparing your code…"
    m.card.loading = true
    ask("POST", "/v1/auth/codes", {device: thisDevice()}, "onCode")
end sub

sub onCode(event as object)
    result = event.getData()
    if late(event) then return
    if not result.ok
        m.card.loading = false
        m.card.errorTitle = "Couldn’t get a sign-in code"
        if result.error <> invalid and result.error.message <> invalid and result.error.message <> ""
            m.card.errorBody = result.error.message
            m.codeNote.text = result.error.message
        else
            m.card.errorBody = "Portico will try again shortly."
            m.codeNote.text = ""
        end if
        m.pending = invalid
        m.poll.duration = 10
        m.poll.control = "start"   ' try for a code again shortly
        return
    end if
    m.card.loading = false
    m.card.errorTitle = ""
    m.card.errorBody = ""
    m.pending = result.data
    if createObject("roAppInfo").isDev() then ? "PORTICO code "; m.pending.code
    m.card.code = m.pending.code
    m.card.link = m.origin + "/device#code=" + m.pending.code
    seconds = 3
    if m.pending.intervalMs <> invalid then seconds = m.pending.intervalMs / 1000
    if seconds < 1 then seconds = 1
    m.poll.duration = seconds
    m.poll.control = "start"
end sub

sub onPoll()
    if m.stage <> "code" then return
    if m.pending = invalid
        newCode()
    else
        ask("POST", "/v1/auth/codes/" + m.pending.code + "/redeem", {deviceSecret: m.pending.deviceSecret}, "onRedeem", m.pending.code)
    end if
end sub

sub onRedeem(event as object)
    result = event.getData()
    if late(event) or m.pending = invalid or event.getRoSGNode().ctx.code <> m.pending.code then return
    if result.ok and result.data.status = "approved" and result.data.signIn <> invalid
        finish(event, result.data.signIn)
    else if result.ok or result.status = 0
        m.poll.control = "start"   ' still waiting (or the server was out of reach for a moment)
    else
        ' The code ran out or was refused: say so, and show a new one.
        if result.error <> invalid and result.error.code = "sign_in_denied" then m.codeNote.text = "That sign-in was not approved. Here is a new code." else m.codeNote.text = ""
        newCode()
    end if
end sub

' Either button goes back to the direct sign-in page, where the password is typed.
sub onCodeButton()
    showLocal()
end sub

' --- a password, and the two-step code after it ---------------------------------------------

sub signInWithPassword()
    m.busy = "password"
    localSays("Signing in to " + m.system.name + "…")
    ask("POST", "/v1/auth/sign-in", {username: m.username, password: m.password, device: thisDevice()}, "onPasswordAnswer", "", "", {attempt: m.attempt})
end sub

sub onPasswordAnswer(event as object)
    if outdated(event) then return
    result = event.getData()
    m.busy = ""
    if not result.ok
        localSays(result.error.message, true)
        if result.status = 401      ' the username or password was wrong: the password is typed again
            forgetPassword()
            focusLocal("password")
        end if
        return
    end if
    if result.data.challenge <> invalid
        m.challenge = result.data.challenge.token
        m.factorPad.digits = 6     ' a fresh pad: digits typed for an earlier attempt are gone
        go("factor")
        return
    end if
    finish(event, result.data)
end sub

sub onFactor(event as object)
    ask("POST", "/v1/auth/two-factor", {challenge: m.challenge, code: event.getData()}, "onFactorAnswer")
end sub

sub onFactorAnswer(event as object)
    result = event.getData()
    if late(event) then return
    if result.ok and result.data.session <> invalid
        finish(event, result.data)
    else if result.error.code = "two_factor_invalid"
        m.factorPad.wrong = true
    else
        ' The waiting sign-in ran out or ended (or the server is out of reach): no code can work
        ' now, so back to the password with the reason.
        showLocal(result.error.message, "password")
    end if
end sub

' The sign-in is kept under the address its own request was sent to.
sub finish(event as object, signIn as object)
    byCode = (m.stage = "code")
    onCleanup()
    if signIn.session = invalid then return
    if signIn.session.twoStepSetupRequired = true
        ' The server refuses everything from this sign-in until two-step sign-in is set up, and a
        ' television cannot set it up: say so here rather than fail at the next screen.
        why = "Set up two-step sign-in for this account on a phone or computer, then sign in here again."
        if not byCode
            showLocal(why, "password")
            return
        end if
        go("code")
        m.codeNote.text = why
        newCode()
        return
    end if
    profiles = []
    if signIn.profiles <> invalid then profiles = signIn.profiles
    origin = event.getRoSGNode().ctx.origin
    m.top.signedIn = {origin: origin, addresses: [origin], serverName: m.system.name, serverId: m.system.id, session: signIn.session, profiles: profiles, rememberProfiles: signIn.rememberProfiles = true}
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    if key = "back"
        if m.stage = "code"
            showLocal()
            return true
        else if m.stage = "local"
            showAccount()    ' back to the root QR code sign-in screen
            return true
        else if m.stage = "factor"
            showLocal("", "password")
            return true
        end if
        return false   ' Back on the root QR screen leaves the app (or cancels Switch server in MainScene)
    end if
    if m.stage = "local"
        if key = "OK" then pressLocal() else moveLocal(key)
        return key = "OK" or key = "right" or key = "left" or key = "up" or key = "down"
    end if
    ' nothing lies to the left of these pages: the edge stops
    return key = "left" or key = "up" or key = "down"
end function
