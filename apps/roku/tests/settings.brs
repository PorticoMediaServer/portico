' Offline Settings still offers Switch server so the viewer is never stranded
' when the active server is unreachable.

sub main()
    m._passed = 0
    m._failed = 0
    m.sent = []
    m.store = {
        origin: "http://dead.local:32500",
        servername: "Down Server",
        servers: formatJson([
            {origin: "http://dead.local:32500", name: "Down Server", serverId: "srv_dead", kind: "local", refreshToken: "r1"},
            {origin: "http://backup.local:32500", name: "Backup Server", serverId: "srv_backup", kind: "local", refreshToken: "r2"}
        ]),
        accountservers: formatJson([
            {serverId: "srv_cloud", name: "Cloud Server", owner: true}
        ])
    }
    m.global = {origin: "http://dead.local:32500", looks: {}, appLog: []}
    m.nodes = {}
    m.top = {
        active: false, toTop: false, initialPage: "", menu: invalid, menuChosen: "", menuClosed: false, account: "",
        nodes: m.nodes,
        findNode: function(id as string) as object
            k = "n_" + id
            if m.nodes[k] = invalid then m.nodes[k] = mkNode(id)
            return m.nodes[k]
        end function,
        observeField: sub(f as string, cb as string) : end sub,
        isInFocusChain: function() as boolean : return true : end function,
        setFocus: sub(v as boolean) : end sub,
        hasFocus: function() as boolean : return true : end function
    }
    init()

    ' 1. Server unreachable -> PageState offers BOTH Try again now AND Switch server
    onPreferences(ev({ok: false, status: 0, error: {code: "unreachable"}}))
    check("offline Settings shows PageState with Try again now and Switch server buttons", m.state.visible = true and m.state.buttons.count() = 2 and m.state.buttons[0].id = "retry" and m.state.buttons[1].id = "servers" and m.state.buttons[1].text = "Switch server")

    ' 2. Pressing Switch server opens the Switch server page with current unreachable server, account servers, local servers, and Sign in directly to a server
    onStatePressed(ev("servers"))
    check("pressing Switch server hides PageState and opens servers page in rows region", m.state.visible = false and m.spec[m.page].id = "servers" and m.region = "rows" and m.stops.count() >= 4)

    ' Check the drawn Switch server rows include Down Server (unreachable), Cloud Server, Backup Server, and Sign in directly to a server
    hasDown = false
    hasCloud = false
    hasBackup = false
    hasAdd = false
    for each st in m.stops
        lbl = st.node.model.label
        if lbl = "Down Server" and st.node.model.help = "Server unreachable" then hasDown = true
        if lbl = "Cloud Server" then hasCloud = true
        if lbl = "Backup Server" then hasBackup = true
        if lbl = "Sign in directly to a server" then hasAdd = true
    end for
    check("offline Switch server lists unreachable current server, account servers, remembered local servers, and Sign in directly to a server", hasDown and hasCloud and hasBackup and hasAdd)

    headings = ""
    for each section in m.spec[m.page].sections
        headings = headings + section.title + "|"
    end for
    check("servers signed in to directly are listed as Direct servers", instr(1, headings, "|Direct servers|") > 0 and instr(1, headings, "Local servers") = 0)

    ' 3. Selecting a remembered local server emits server|<origin> to MainScene
    for each st in m.stops
        if st.node.model.label = "Backup Server" then act(st.act)
    end for
    check("activating Backup Server emits server|http://backup.local:32500", m.top.account = "server|http://backup.local:32500")

    ' 4. Late failed /v1/preferences while already viewing Switch server does not clobber Switch server back to PageState
    onPreferences(ev({ok: false, status: 0, error: {code: "unreachable"}}))
    check("failed preferences while on Switch server keeps Switch server visible", m.state.visible = false and m.spec[m.page].id = "servers")

    ' 5. This device page exposes Play from other devices switch and remembered Allowed devices with Forget action
    m.global.playFromOtherDevices = true
    m.store["serverid"] = "srv_dead"
    m.store[lcase(receiverAllowedKey("srv_dead"))] = formatJson([{signInId: "si_phone", deviceId: "d_phone", name: "Phone"}])
    onPreferences(ev({ok: true, data: {
        effective: {"devices.playFromOtherDevices": false, "appearance.showBackdrops": true, "appearance.motion": "follow"},
        effectiveSource: {},
        registry: {fields: [{key: "devices.playFromOtherDevices", scopes: ["profile-device"]}]}
    }}))
    check("onPreferences syncs devices.playFromOtherDevices to m.global.playFromOtherDevices", m.global.playFromOtherDevices = false)

    devIdx = pageIndex("device")
    m.page = devIdx
    m.region = "rows"
    redraw()
    hasPlayFromOther = false
    forgetAct = invalid
    for each st in m.stops
        if st.node.model.label = "Play from other devices" then hasPlayFromOther = true
        if st.node.model.label = "Phone" and st.node.model.value = "Forget" then forgetAct = st.act
    end for
    check("This device page shows Play from other devices toggle and remembered Allowed device row", hasPlayFromOther and forgetAct <> invalid)

    act(forgetAct)
    m.confirm.chosen = "confirm"
    onConfirmed()
    check("confirming Forget on allowed device removes it from registry and emits forgetReceiver", m.top.account = "forgetReceiver|si_phone" and loadAllowedSenders(storeRead(receiverAllowedKey("srv_dead"))).count() = 0)

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

function mkNode(id as string) as object
    return {
        id: id, visible: true, text: "", width: 0, height: 0, color: "", blendColor: "",
        translation: [0, 0], uri: "", vertAlign: "", horizAlign: "", wrap: false, maxLines: 1,
        font: invalid, lineSpacing: 0, clippingRect: [0, 0, 0, 0], active: false,
        icon: "", title: "", body: "", buttons: [], hints: [], model: invalid, rowWidth: 0, rowHeight: 84,
        on: false, separator: false, chosen: "", children: [],
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: sub(v as boolean) : end sub,
        hasFocus: function() as boolean : return false : end function,
        createChild: function(k as string) as object
            c = mkNode(k)
            m.children.push(c)
            return c
        end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        removeChildrenIndex: sub(count as integer, start as integer) : m.children = [] : end sub,
        boundingRect: function() as object : return {width: 100, height: 32} : end function
    }
end function

function ev(data as dynamic) as object
    return {data: data, getData: function() as dynamic : return m.data : end function}
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string, token = "" as string) as object
    m.sent.push({method: method, path: path, callback: callback})
    return {}
end function

sub storeWrite(values as object)
    for each k in values
        m.store[lcase(k)] = values[k]
    end for
end sub

function storeRead(key as string) as string
    v = m.store[lcase(key)]
    if v = invalid then return ""
    return v
end function

sub holdKey(key as string, on as boolean)
end sub

sub stopHold()
end sub

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub
