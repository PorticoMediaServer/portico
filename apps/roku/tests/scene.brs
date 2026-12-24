' The scene's own sign-in code (components/MainScene.brs onSignedIn) with stand-ins: the server's id
' is kept beside its address, in the store and in the task's session.

sub main()
    m.failed = 0
    m.passed = 0
    m.logStarts = 0
    m.store = {}
    m.global = {origin: ""}
    m.task = {session: invalid}
    onSignedIn({data: {origin: "http://home.example", serverName: "Home", serverId: "srv_home",
        session: {accessToken: "a", refreshToken: "r", viewer: {profileId: "p1"}}, profiles: []},
        getData: function() as object : return m.data : end function})
    check("the server's id is stored beside its address", m.store.serverid = "srv_home" and m.store.origin = "http://home.example")
    check("and the task's session carries it", m.task.session.serverId = "srv_home")
    check("a new sign-in remembers no PIN from an earlier one", m.store.pintoken = "")

    ' the app starts on a sign-in whose PIN profile this TV did not remember (Remember was off): Who's watching again
    m.sent = []
    m.starting = true
    onMe({data: {ok: true, data: {profile: {id: "p2", name: "Kid", pinRequired: true}}}, getData: function() as object : return m.data : end function})
    check("a PIN profile not remembered here is asked for again at start", m.sent.count() = 1 and m.sent[0].path = "/v1/profiles")

    ' a PIN profile this TV remembers: its token is sent in place of the PIN, and Who's watching is skipped
    m.sent = []
    m.store.pinprofile = "p2"
    m.store.pintoken = "tok"
    onProfiles({data: {ok: true, data: {items: [{id: "p1"}, {id: "p2", pinRequired: true}]}}, getData: function() as object : return m.data : end function})
    check("the remembered PIN profile is chosen with its token", m.sent.count() = 1 and m.sent[0].path = "/v1/profiles/p2/select" and m.sent[0].body.pinToken = "tok")

    ' Migration retains stored serverId instead of clearing it, and switchServer() persists serverId
    m.store = {origin: "http://first.example", serverid: "srv_first", servername: "First", refreshtoken: "r1", profileid: "p1", servers: ""}
    m.global = {origin: "http://first.example", together: {ask: invalid}, libraryNames: {}, looks: {showBackdrops: true, reduceMotion: false}, pageShownAgain: 0}
    m.rail = {profileName: "", profileColour: "", visible: true, open: false, current: "home", entries: [],
        hasField: function(f as string) as boolean : return false : end function,
        isInFocusChain: function() as boolean : return false : end function}
    m.railSlide = {control: ""}
    m.railSlideKey = {keyValue: []}
    m.screens = makeScreens()
    m.sheet = {visible: false, menu: invalid, hasField: function(f as string) as boolean : return false : end function}
    m.backdrop = {art: "", poster: "", tint: "", quiet: false}
    m.top = makeSceneTop()
    m.confirm = {model: invalid, chosen: "", visible: false}
    m.entered = true
    m.starting = false
    onMe({data: {ok: true, data: {profile: {id: "p1", name: "Sam", color: "blue"}}}, getData: function() as object : return m.data : end function})
    migrated = serverAt(rememberedServers(storeRead("servers")), "http://first.example")
    check("migration keeps stored serverId in remembered servers", migrated <> invalid and migrated.serverId = "srv_first")
    rememberServer({origin: "http://second.example", name: "Second", serverId: "srv_second", kind: "local", refreshToken: "r2", profileId: "p2"})
    m.sent = []
    switchServer("http://second.example")
    check("switchServer stores target serverId and passes it to task session", storeRead("serverId") = "srv_second" and m.task.session.serverId = "srv_second")
    keptFirst = serverAt(rememberedServers(storeRead("servers")), "http://first.example")
    check("setAsideCurrent keeps previous server's serverId and refreshToken", keptFirst <> invalid and keptFirst.serverId = "srv_first" and keptFirst.refreshToken = "r1")

    ' Opening an episode with play = false opens ShowScreen at its season and episode
    m.screens = makeScreens()
    m.screen = m.screens.createChild("HomeScreen")
    m.rail.entries = [{id: "lib_tv", icon: "tv", label: "TV"}]
    m.rail.current = "home"
    onOpenAsk({item: {id: "ep_9", kind: "episode", title: "Pilot", rootId: "sh_1", rootTitle: "The Show", parentId: "sea_1", libraryId: "lib_tv"}, play: false})
    check("episode open (play=false) pushes ShowScreen with seasonId and episodeId", m.screen.subtype() = "ShowScreen" and m.screen.item.id = "sh_1" and m.screen.item.seasonId = "sea_1" and m.screen.item.episodeId = "ep_9" and m.rail.current = "lib_tv")

    ' AppLaunchComplete fires once
    m.launchSignalled = false
    m.top.beacons = []
    signalLaunchComplete()
    signalLaunchComplete()
    check("AppLaunchComplete fires exactly once", m.top.beacons.count() = 1 and m.top.beacons[0] = "AppLaunchComplete")

    ' roInput deep link works during active playback and supports series deep links
    m.entered = true
    m.screens = makeScreens()
    homeSc = m.screens.createChild("HomeScreen")
    playerSc = m.screens.createChild("PlayerScreen")
    m.screen = playerSc
    m.rail.visible = false
    m.sent = []
    m.top.deepLink = {contentId: "sh_42", mediaType: "series"}
    onDeepLink()
    check("roInput deep link runs while PlayerScreen is active (rail hidden)", m.sent.count() = 1 and m.sent[0].path = "/v1/items/sh_42")
    onLinked({data: {ok: true, data: {id: "sh_42", kind: "show", title: "Series", nextEpisode: {id: "ep_42", kind: "episode", title: "Ep 1"}}},
        node: {ctx: {mediaType: "series"}},
        getData: function() as object : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function})
    check("series deep link stops prior player and plays nextEpisode directly", playerSc.closeNow = true and m.screen.subtype() = "PlayerScreen" and m.screen.item.id = "ep_42")

    ' Back at Home asks Exit confirmation and sets exitApp on confirm
    m.screens = makeScreens()
    m.screen = m.screens.createChild("HomeScreen")
    m.rail.visible = true
    m.rail.current = "home"
    m.entered = true
    m.top.exitApp = false
    m.confirm.model = invalid
    handled = onKeyEvent("back", true)
    check("Back on Home opens Exit confirmation dialog", handled = true and m.confirmKind = "exit" and m.confirm.model.verb = "Exit")
    m.confirm.chosen = "cancel"
    onConfirmAnswer()
    check("Cancelling Exit keeps app running", m.top.exitApp = false)
    onKeyEvent("back", true)
    m.confirm.chosen = "confirm"
    onConfirmAnswer()
    check("Confirming Exit sets exitApp true", m.top.exitApp = true)

    ' Settled Left Rail order and onLibrariesAgain preserves current and never duplicates Live TV
    m.hasLive = false
    m.rail.current = "lib_movies"
    onLibraries({data: {ok: true, data: {items: [{id: "lib_movies", name: "Movies", kind: "movies"}, {id: "lib_books", name: "Books", kind: "books"}, {id: "lib_tv", name: "Shows", kind: "shows"}]}},
        getData: function() as object : return m.data : end function})
    ids = []
    for each e in m.rail.entries
        ids.push(e.id)
    end for
    check("Left Rail order is Search, Home, Saved, then non-reading libraries", ids.join(",") = "search,home,saved,lib_movies,lib_tv")
    check("onLibraries does not clobber active rail current", m.rail.current = "lib_movies")
    m.hasLive = true
    onLibrariesAgain()
    onLibrariesAgain()
    ids2 = []
    for each e in m.rail.entries
        ids2.push(e.id)
    end for
    check("onLibrariesAgain appends Live TV once as peer library without resetting current", ids2.join(",") = "search,home,saved,lib_movies,lib_tv,live" and m.rail.current = "lib_movies")

    ' Poster-only titles set both rounded poster and blurred ambient backdrop wash; square covers set posterSquare=true
    m.global.looks = {showBackdrops: true, reduceMotion: false}
    setArt("poster|/v1/images/p1")
    check("poster-only art drives both ambient backdrop wash and poster", m.backdrop.art = "ambient:/v1/images/p1" and m.backdrop.poster = "img:/v1/images/p1:240x360" and m.backdrop.posterSquare = false)
    setArt("square|/v1/images/ab1")
    check("square cover art sets posterSquare=true with 280x280 imageUrl", m.backdrop.art = "ambient:/v1/images/ab1" and m.backdrop.poster = "img:/v1/images/ab1:280x280" and m.backdrop.posterSquare = true)

    ' Navigation soak — push/pop x 20 triggers cleanup + unobserveField on every popped screen,
    ' show() cleans up buried stack screens too, and PlayerScreen clears/restores Backdrop art.
    m.screens = makeScreens()
    rootHome = m.screens.createChild("HomeScreen")
    rootHome.art = "/v1/images/home_bg"
    m.screen = rootHome
    setArt(rootHome.art)
    soakCleaned = 0
    soakUnobserved = 0
    for n = 1 to 20
        pushed = push("TitleScreen")
        pushed.art = "/v1/images/t_" + n.toStr()
        pop()
        if pushed.cleanup = true then soakCleaned = soakCleaned + 1
        if pushed.unobserved.count() > 0 then soakUnobserved = soakUnobserved + 1
    end for
    check("20x push/pop soak triggers cleanup and unobserveField on every popped screen", soakCleaned = 20 and soakUnobserved = 20 and m.screens.getChildCount() = 1)

    ' show() over a 3-deep stack cleans ALL screens in the stack (not only the top one) and drops stale refs
    m.screens = makeScreens()
    s1 = m.screens.createChild("HomeScreen")
    m.screen = s1
    s2 = push("TitleScreen")
    s3 = push("GroupScreen")
    m.cardFrom = s3
    m.sheetFor = s3
    show("SearchScreen")
    check("show() cleans every buried screen in the stack and clears cardFrom/sheetFor", s1.cleanup = true and s2.cleanup = true and s3.cleanup = true and m.cardFrom = invalid and m.sheetFor = invalid)

    ' push("PlayerScreen") releases backdrop textures during playback and pop() restores underlying art
    m.screens = makeScreens()
    homeBg = m.screens.createChild("HomeScreen")
    homeBg.art = "/v1/images/movie_bg"
    m.screen = homeBg
    setArt(homeBg.art)
    onOpenAsk({item: {id: "mv_1", kind: "movie", title: "Film"}, play: true})
    check("opening PlayerScreen clears backdrop art/poster/tint during video playback", m.backdrop.art = "" and m.backdrop.poster = "" and m.backdrop.tint = "")
    pop()
    check("popping PlayerScreen restores underlying screen backdrop art", m.backdrop.art = "img:/v1/images/movie_bg:1344x756")

    ' onTaskLog forwards ApiTask async log entries to logApp on render thread
    m.logged = []
    onTaskLog({getData: function() as object : return {level: "warn", area: "network", message: "GET /v1/home answered 503"} : end function})
    check("onTaskLog delivers async task log entry to render-thread logApp", m.logged.count() = 1 and m.logged[0].level = "warn" and m.logged[0].area = "network")

    ' releaseSubtree stops real roSGNode timers/animations, clears Poster URIs, and drops RowList/MarkupGrid content
    tree = createObject("roSGNode", "Group")
    tNode = tree.createChild("Timer")
    tNode.control = "start"
    pNode = tree.createChild("Poster")
    pNode.uri = "http://home.example/v1/images/abc?w=200&h=300"
    gNode = tree.createChild("MarkupGrid")
    gNode.content = createObject("roSGNode", "ContentNode")
    releaseSubtree(tree)
    check("releaseSubtree stops Timer, clears Poster URI, and detaches MarkupGrid content", tNode.control = "stop" and pNode.uri = "" and gNode.content = invalid)

    ' Candidate addresses persisted on sign-in / switchServer and updated on mid-session routeChanged
    m.store = {}
    m.global = {origin: ""}
    m.task = {session: invalid}
    m.logged = []
    onSignedIn({data: {origin: "http://lan.local:32500", addresses: ["http://lan.local:32500", "https://wan.example", "https://relay.example/r/1"],
        serverName: "Home", serverId: "srv_home",
        session: {accessToken: "a", refreshToken: "r", viewer: {profileId: "p1"}}, profiles: []},
        getData: function() as object : return m.data : end function})
    savedAddrs = parseAddresses(storeRead("addresses"))
    check("onSignedIn persists candidate addresses in store and task session", savedAddrs.count() = 3 and savedAddrs[0] = "http://lan.local:32500" and m.task.session.addresses.count() = 3)
    onRouteChanged({getData: function() as object : return {origin: "https://wan.example", addresses: ["https://wan.example", "http://lan.local:32500", "https://relay.example/r/1"], serverId: "srv_home"} : end function})
    updatedAddrs = parseAddresses(storeRead("addresses"))
    updatedEntry = serverAt(rememberedServers(storeRead("servers")), "https://wan.example")
    check("onRouteChanged updates m.global.origin, store origin/addresses, and remembered servers", m.global.origin = "https://wan.example" and storeRead("origin") = "https://wan.example" and updatedAddrs[0] = "https://wan.example" and updatedEntry <> invalid and updatedEntry.serverId = "srv_home" and updatedEntry.addresses[0] = "https://wan.example")

    ' Unreachable /v1/me on cold launch opens Home in startUnreachable mode without double 20s stall
    m.entered = false
    m.screens = makeScreens()
    m.sent = []
    onMe({data: {ok: false, status: 0, error: {code: "unreachable"}}, getData: function() as object : return m.data : end function})
    check("unreachable /v1/me opens HomeScreen with startUnreachable=true and skips doomed startup requests", m.screen.subtype() = "HomeScreen" and m.screen.startUnreachable = true and m.entered = false and m.sent.count() = 0)
    onHomeRecovered()
    check("Home recovery triggers enter() to load profile and libraries once server returns", m.sent.count() = 1 and m.sent[0].path = "/v1/me")

    ' switchServer clears server-scoped state and drops late epoch-fenced callbacks from Server A
    m.store = {origin: "http://first.example", serverid: "srv_first", servername: "First", refreshtoken: "r1", profileid: "p1", servers: ""}
    m.global = {origin: "http://first.example", together: {ask: invalid}, libraryNames: {libA: "Server A Movies"}, looks: {showBackdrops: false, reduceMotion: true}, pageShownAgain: 0, appLog: []}
    m.task = {session: {origin: "http://first.example", serverId: "srv_first", refreshToken: "r1"}}
    rememberServer({origin: "http://first.example", name: "First", serverId: "srv_first", kind: "local", refreshToken: "r1", profileId: "p1"})
    rememberServer({origin: "http://second.example", name: "Second", serverId: "srv_second", kind: "local", refreshToken: "r2", profileId: "p2"})
    m.role = "owner"
    m.hasLive = true
    m.libraries = {ok: true, data: {items: [{id: "libA", name: "Server A Movies", kind: "movies"}]}}
    m.rail.entries = buildRailEntries()
    staleEpoch = currentServerEpoch()
    m.sent = []
    switchServer("http://second.example")
    check("switchServer clears Server A libraries, hasLive, role, libraryNames, and looks", m.libraries = invalid and m.hasLive = false and m.role = "" and m.global.libraryNames.count() = 0 and m.global.looks.count() = 0)
    staleNode = {ctx: {epoch: staleEpoch}}
    onLibraries({data: {ok: true, data: {items: [{id: "libA", name: "Server A Movies", kind: "movies"}]}}, node: staleNode, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    onLive({data: {ok: true, data: {items: [{id: "ch1"}]}}, node: staleNode, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    onRole({data: {ok: true, data: {role: "owner"}}, node: staleNode, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    onLooks({data: {ok: true, data: {effective: {"appearance.showBackdrops": false}}}, node: staleNode, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("late Server A callbacks are dropped after switchServer", m.libraries = invalid and m.hasLive = false and m.role = "" and m.global.libraryNames.count() = 0 and m.global.looks.count() = 0)
    ' Stale routeChanged from Server A cannot clobber Server B origin
    onRouteChanged({getData: function() as object : return {origin: "http://first-alt.example", addresses: ["http://first-alt.example"], serverId: "srv_first"} : end function})
    check("stale routeChanged for Server A does not overwrite Server B origin", m.global.origin = "http://second.example" and storeRead("origin") = "http://second.example")

    ' AppDialogInitiate / AppDialogComplete bracket pre-home interactive ProfilesScreen before AppLaunchComplete
    m.launchSignalled = false
    m.launchDialogOpen = false
    m.top.beacons = []
    m.screens = makeScreens()
    m.rememberProfiles = false
    showProfiles([{id: "p1", name: "Alice", pinRequired: false}, {id: "p2", name: "Bob", pinRequired: true}])
    check("interactive pre-home ProfilesScreen fires AppDialogInitiate (not AppLaunchComplete)", m.top.beacons.count() = 1 and m.top.beacons[0] = "AppDialogInitiate" and m.launchDialogOpen = true and m.launchSignalled = false)
    m.sent = []
    onProfileChosen({getData: function() as object : return {profile: {id: "p1", name: "Alice"}, session: {accessToken: "at1", refreshToken: "rt1"}} : end function})
    check("selecting profile fires AppDialogComplete before Home finishes loading", m.top.beacons.count() = 2 and m.top.beacons[1] = "AppDialogComplete" and m.launchDialogOpen = false and m.launchSignalled = false)
    signalLaunchComplete()
    signalDialogInitiate()
    check("AppLaunchComplete fires after dialog completes and later AppDialogInitiate is ignored", m.top.beacons.count() = 3 and m.top.beacons[2] = "AppLaunchComplete")

    ' Single non-PIN profile auto-selects without premature AppLaunchComplete, and fires on error
    m.launchSignalled = false
    m.launchDialogOpen = false
    m.top.beacons = []
    m.screens = makeScreens()
    showProfiles([{id: "p1", name: "Solo", pinRequired: false}])
    check("single non-PIN profile invokes chooseOnly without premature AppLaunchComplete or dialog beacon", m.top.beacons.count() = 0 and m.screen.calledFuncs.count() = 1 and m.screen.calledFuncs[0] = "chooseOnly")
    onProfilesReady()
    check("chooseOnly failure fallback (onProfilesReady) fires AppLaunchComplete", m.top.beacons.count() = 1 and m.top.beacons[0] = "AppLaunchComplete")

    ' Empty profile list falls back to SignInScreen and fires AppLaunchComplete
    m.launchSignalled = false
    m.launchDialogOpen = false
    m.top.beacons = []
    m.screens = makeScreens()
    onProfiles({data: {ok: true, data: {items: []}}, getData: function() as object : return m.data : end function})
    check("empty /v1/profiles falls back to SignInScreen and signals AppLaunchComplete", m.screen.subtype() = "SignInScreen" and m.top.beacons.count() = 1 and m.top.beacons[0] = "AppLaunchComplete")

    ' Deep link queued while signed out or while server starts unreachable, and URL-encodes contentId
    m.launchSignalled = false
    m.launchDialogOpen = false
    m.top.beacons = []
    m.entered = false
    m.screens = makeScreens()
    m.screen = m.screens.createChild("SignInScreen")
    m.sent = []
    m.top.deepLink = {contentId: "mv/special?x=1", mediaType: "movie"}
    onDeepLink()
    check("deep link arriving while signed out waits in m.linked without firing API", m.linked <> invalid and m.sent.count() = 0)
    showHome(true)
    check("startUnreachable preserves pending deep link instead of dropping it", m.linked <> invalid and m.sent.count() = 0)
    showHome(false)
    foundEncoded = false
    for each req in m.sent
        if req.path = "/v1/items/mv%2Fspecial%3Fx%3D1" then foundEncoded = true
    end for
    check("signed-in Home opens queued deep link with URL-encoded contentId", m.linked = invalid and foundEncoded = true)

    ' mediaType=live deep link fetches /v1/live/channels and opens matching channel in PlayerScreen
    m.entered = true
    m.screens = makeScreens()
    m.screen = m.screens.createChild("HomeScreen")
    m.sent = []
    m.top.deepLink = {contentId: "ch_7", mediaType: "live"}
    onDeepLink()
    check("live deep link queries /v1/live/channels", m.sent.count() = 1 and m.sent[0].path = "/v1/live/channels?limit=200")
    onLinkedLive({data: {ok: true, data: {items: [{id: "ch_7", name: "News 7", number: "7.1"}]}},
        node: {ctx: {channelId: "ch_7"}},
        getData: function() as object : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function})
    check("live deep link tunes matching channel in PlayerScreen", m.screen.subtype() = "PlayerScreen" and m.screen.item.kind = "channel" and m.screen.item.id = "ch_7")

    ' Release package excluding KitScreen never crashes show("KitScreen")
    m.screens = makeScreens()
    m.screens.missingKind = "KitScreen"
    show("KitScreen")
    check("show(""KitScreen"") leaves m.screen invalid without crashing when KitScreen is excluded", m.screen = invalid)

    ' Server capabilities: cached on onSystemCaps, cleared on switchServer, and epoch-fenced against late Server A replies
    m.global.serverCaps = {loaded: false, list: []}
    curEpoch = currentServerEpoch()
    onSystemCaps({data: {ok: true, data: {capabilities: ["queue-transitions", "scrub-previews"]}}, node: {ctx: {epoch: curEpoch}}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("onSystemCaps stores server capabilities in m.global.serverCaps", m.global.serverCaps.loaded = true and m.global.serverCaps.list.count() = 2 and m.global.serverCaps.list[1] = "scrub-previews")
    resetServerState()
    check("resetServerState clears cached serverCaps", m.global.serverCaps.loaded = false and m.global.serverCaps.list.count() = 0)
    onSystemCaps({data: {ok: true, data: {capabilities: ["scrub-previews"]}}, node: {ctx: {epoch: curEpoch}}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("stale onSystemCaps from prior server epoch is ignored", m.global.serverCaps.loaded = false and m.global.serverCaps.list.count() = 0)

    ' Switching from an Owner primary profile to a Kids non-primary profile clears m.role and re-enters Home
    m.entered = true
    m.role = "owner"
    m.screens = makeScreens()
    m.sent = []
    useProfile({profile: {id: "p_kids", name: "Kids", isPrimary: false}, session: {accessToken: "at_kids"}})
    check("useProfile clears stale owner role and m.entered before re-entering", m.role = "" and m.entered = false and m.sent.count() = 1 and m.sent[0].path = "/v1/me")
    m.sent = []
    onMe({data: {ok: true, data: {role: "member", account: {role: "owner"}, profile: {id: "p_kids", name: "Kids", color: "mint", isPrimary: false}, rememberProfiles: true}}, getData: function() as object : return m.data : end function})
    check("onMe adopts Kids session role (member) rather than account.role (owner) and re-enters Home", m.role = "member" and m.entered = true)
    ' Switching back to the primary Owner profile restores m.role = "owner"
    m.sent = []
    useProfile({profile: {id: "p_main", name: "Main", isPrimary: true}, session: {accessToken: "at_main"}})
    onMe({data: {ok: true, data: {role: "owner", account: {role: "owner"}, profile: {id: "p_main", name: "Main", color: "blue", isPrimary: true}, rememberProfiles: true}}, getData: function() as object : return m.data : end function})
    check("switching back to primary Owner profile restores owner role", m.role = "owner" and m.entered = true)

    ' Offline profile menu falls back to "Profile" title and exposes "Switch server" -> opens SettingsScreen on servers page
    m.rail.profileName = ""
    m.screens = makeScreens()
    m.sheet = {visible: false, active: false, model: invalid, hasField: function(f as string) as boolean : return false : end function}
    openProfileMenu("")
    hasSwitchServerRow = false
    for each r in m.sheet.model.rows
        if r.id = "switchServer" then hasSwitchServerRow = true
    end for
    check("offline openProfileMenu uses Profile title fallback and includes Switch server row", m.sheet.model.title = "Profile" and hasSwitchServerRow = true)
    onSheetChosen({getData: function() as string : return "switchServer" : end function})
    check("choosing Switch server from profile menu opens SettingsScreen on servers page", m.screen.subtype() = "SettingsScreen" and m.screen.initialPage = "servers" and m.rail.current = "settings")

    ' Capability publish retry with bounded backoff, digest deduplication, and dynamic refresh
    m.entered = true
    m.lastCapsHash = ""
    m.capsRetryCount = 0
    m.capsInFlight = false
    m.capsDirty = false
    m.global.capsState = {published: false, digest: ""}
    m.capsDoc = {version: 2, display: {width: 1920, height: 1080}}
    m.sent = []
    m.logged = []
    m.top.capsRetryTimer.control = "stop"
    m.top.capsRetryTimer.duration = 0
    publishCapabilities(true)
    check("publishCapabilities dispatches PUT /v1/devices/current/capabilities", m.sent.count() = 1 and m.sent[0].path = "/v1/devices/current/capabilities" and m.capsInFlight = true)
    ' Transient 503 failure logs warning and schedules retry timer with backoff 2s
    onCapabilitiesSent({data: {ok: false, status: 503}, node: {ctx: m.sent[0].ctx}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("failed capability publish schedules retry timer with backoff and logs warning", m.capsInFlight = false and m.capsRetryCount = 1 and m.top.capsRetryTimer.control = "start" and m.top.capsRetryTimer.duration = 2 and m.logged.count() = 1)
    ' Retry timer fires -> second attempt succeeds -> saves digest and resets retry count
    onCapsRetryTimer()
    check("onCapsRetryTimer dispatches retry PUT", m.sent.count() = 2 and m.sent[1].path = "/v1/devices/current/capabilities")
    onCapabilitiesSent({data: {ok: true, status: 200}, node: {ctx: m.sent[1].ctx}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("successful capability publish records lastCapsHash, updates capsState, and resets retry count", m.capsRetryCount = 0 and m.lastCapsHash <> "" and m.global.capsState.published = true and m.global.capsState.digest = m.lastCapsHash)
    ' Unchanged capabilities skip duplicate PUT
    publishCapabilities(false)
    check("unchanged capabilities skip duplicate PUT", m.sent.count() = 2)
    ' Hardware change (roDeviceInfoEvent -> onCapabilitiesChanged) republishes when profile changes
    m.capsDoc = {version: 2, display: {width: 3840, height: 2160}}
    onCapabilitiesChanged()
    check("onCapabilitiesChanged republishes when deviceProfile digest changes", m.sent.count() = 3 and m.capsInFlight = true)
    ' A second change arriving while in flight marks capsDirty and republishes once the first completes
    m.capsDoc = {version: 2, display: {width: 3840, height: 2160}, audioOutput: {maxChannels: 6}}
    onCapabilitiesChanged()
    check("capability change while PUT is in flight marks capsDirty without concurrent duplicate PUT", m.sent.count() = 3 and m.capsDirty = true)
    onCapabilitiesSent({data: {ok: true, status: 200}, node: {ctx: m.sent[2].ctx}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("in-flight completion immediately dispatches queued dirty capabilities update", m.sent.count() = 4 and m.capsDirty = false)
    ' Schema refusal (HTTP 400) does NOT schedule retry timer and caches rejected=true on capsState
    m.top.capsRetryTimer.control = "stop"
    onCapabilitiesSent({data: {ok: false, status: 400}, node: {ctx: m.sent[3].ctx}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("HTTP 400 schema rejection does not schedule retry timer and marks capsState rejected", m.top.capsRetryTimer.control = "stop" and m.capsRetryCount = 0 and m.global.capsState.rejected = true and m.global.capsState.published = false)

    ' Orphan captionRestore registry key from a Home-button exit is cleared on restoreOrphanCaptionMode()
    storeWrite({captionRestore: "Off"})
    restoreOrphanCaptionMode()
    check("restoreOrphanCaptionMode clears leftover captionRestore registry key", storeRead("captionRestore") = "")

    ' An observer's callback is given the event first, so Back to Home goes through a callback of its own
    m.entered = true
    m.screens = makeScreens()
    m.screen = m.screens.createChild("HomeScreen")
    m.rail.entries = [{id: "saved", icon: "bookmark", label: "Saved"}, {id: "lib_movies", icon: "movie", label: "Movies"}]
    m.libraries = {ok: true, data: {items: [{id: "lib_movies", name: "Movies", kind: "movies"}]}}
    onRailChosen(answered("saved"))
    fromSaved = m.screen.observed.goHome
    onRailChosen(answered("lib_movies"))
    check("Saved and a library ask for Home through a callback that takes no arguments", fromSaved = "onGoHome" and m.screen.observed.goHome = "onGoHome")
    onGoHome()
    check("onGoHome opens Home as a working page, not the one shown while the server is out of reach", m.screen.subtype() = "HomeScreen" and m.screen.startUnreachable = false)

    ' Who's watching could not be read: only an ended sign-in goes to sign-in, and nothing is forgotten
    m.store = {origin: "http://home.example", refreshtoken: "r1", pinprofile: "p2", pintoken: "tok"}
    m.entered = true
    m.screens = makeScreens()
    m.screen = m.screens.createChild("HomeScreen")
    m.confirm = {model: invalid, chosen: "", visible: false}
    m.choosingAgain = true
    m.sent = []
    onProfiles(answered({ok: false, status: 503, error: {code: "busy", message: "Starting up."}}))
    check("a failed profile read keeps the sign-in, the PIN profile and the page, and offers Try again", m.screen.subtype() = "HomeScreen" and m.store.refreshtoken = "r1" and m.store.pintoken = "tok" and m.confirmKind = "profiles" and m.confirm.model.verb = "Try again" and m.confirm.model.body = "Starting up.")
    m.confirm.chosen = "confirm"
    onConfirmAnswer()
    check("Try again reads the profiles again", m.sent.count() = 1 and m.sent[0].path = "/v1/profiles")
    m.sent = []
    onProfiles(answered({ok: true, data: {items: [{id: "p1", name: "Sam"}, {id: "p2", name: "Kid", pinRequired: true}]}}))
    check("choosing again shows Who's watching even though a PIN profile is remembered", m.sent.count() = 0 and m.screen.subtype() = "ProfilesScreen" and m.store.pintoken = "tok")
    useProfile({profile: {id: "p1", name: "Sam", pinRequired: false}, session: {accessToken: "a1", refreshToken: "r2"}})
    check("choosing a profile without a PIN forgets the remembered one", m.store.pinprofile = "" and m.store.pintoken = "")
    m.store.pinprofile = "p2"
    m.store.pintoken = "tok"
    useProfile({profile: {id: "p2", name: "Kid", pinRequired: true}, session: {accessToken: "a2", refreshToken: "r3"}, pinToken: "tok"})
    check("entering a remembered PIN profile goes on remembering it", m.store.pinprofile = "p2" and m.store.pintoken = "tok")

    ' at the start there is no page to stay on, so the whole screen says it
    m.entered = false
    m.screens = makeScreens()
    m.screen = invalid
    onProfiles(answered({ok: false, status: 0, error: {code: "unreachable", message: ""}}))
    check("at the start a failed profile read is a whole-page Try again", m.screen.subtype() = "PageState" and m.screen.active = true and m.screen.observed.pressed = "readProfiles" and m.store.refreshtoken = "r3")
    m.logStarts = 0
    onProfiles(answered({ok: false, status: 401, error: {code: "session_ended", message: ""}}))
    check("only an ended sign-in goes to the sign-in page, and the app's log starts again", m.screen.subtype() = "SignInScreen" and m.store.refreshtoken = "" and m.logStarts = 1)

    ' The player hands the next title over as it closes, and the scene opens it once the player is gone
    m.entered = true
    m.screens = makeScreens()
    home = m.screens.createChild("HomeScreen")
    m.screen = home
    player = push("PlayerScreen")
    player.opensNext = {item: {id: "mv_9", kind: "movie", title: "Film"}, play: false}
    saving = {result: invalid, watched: "", isSameNode: function(other as object) as boolean : return other.watched = m.watched : end function, observeFieldScoped: sub(f as string, cb as string) : m.watched = cb : end sub}
    player.stopReply = saving
    bumps = m.global.pageShownAgain
    onPlayerClosed({getRoSGNode: function() as object : return m.node : end function, node: player})
    check("the title picked in the player opens after the player has closed", m.screens.getChildCount() = 2 and m.screen.subtype() = "TitleScreen" and m.screen.item.id = "mv_9")
    check("Home holds its own reading while the place is being saved", home.saving = true and saving.watched = "onPlaceSaved")
    onPlaceSaved({getRoSGNode: function() as object : return m.node : end function, node: saving})
    check("Home reads again once the place is saved", home.saving = false and m.saveReply = invalid)
    pop()
    player = push("PlayerScreen")
    onPlayerClosed({getRoSGNode: function() as object : return m.node : end function, node: player})
    check("a player closed by Back opens nothing", m.screens.getChildCount() = 1 and m.screen.isSameNode(home) and home.saving = false)

    ' Companion Fling & remote playback receiver wiring on MainScene
    m.receiver = {config: invalid, eventsConnected: false, serverEvent: invalid, playerState: invalid, promptAnswer: invalid, failedRequest: "", forgetSender: ""}
    m.eventsTask = {session: invalid, enabled: false}
    m.receiverPrompt = {visible: false, request: {}}
    m.global.playFromOtherDevices = true
    m.entered = true
    m.playFromOtherDevices = true
    m.store.serverid = "srv_first"
    onLooks(answered({ok: true, data: {effective: {"appearance.showBackdrops": true, "devices.playFromOtherDevices": true}}}))
    check("onLooks enables ReceiverHost and EventsTask when playFromOtherDevices is on", m.receiver.config.active = true and m.receiver.config.enabled = true and m.eventsTask.enabled = true)

    onLooks(answered({ok: true, data: {effective: {"appearance.showBackdrops": true, "devices.playFromOtherDevices": false}}}))
    check("onLooks disables ReceiverHost and EventsTask when playFromOtherDevices is off", m.receiver.config.enabled = false and m.eventsTask.enabled = false)

    ' Re-enable via m.global.playFromOtherDevices observer
    m.global.playFromOtherDevices = true
    onPlayFromOtherDevicesChanged()
    check("playFromOtherDevices toggle re-enables ReceiverHost", m.receiver.config.active = true and m.receiver.config.enabled = true)

    ' Incoming fling playRequest fetches item and launches PlayerScreen with handoff
    m.sent = []
    onReceiverPlayRequest({data: {requestId: "rcq_s1", itemId: "mv_77", positionMs: 30000, audioTrackId: "aud_1", subtitleTrackId: "sub_2", hasSubtitlePick: true, queueId: "q_3"}, getData: function() as object : return m.data : end function})
    check("onReceiverPlayRequest fetches flung item metadata", m.sent.count() = 1 and m.sent[0].path = "/v1/items/mv_77")
    onReceiverItem({data: {ok: true, data: {id: "mv_77", kind: "movie", title: "Flung Film"}}, node: {ctx: m.sent[0].ctx}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("onReceiverItem launches PlayerScreen with handoff metadata", m.screen.subtype() = "PlayerScreen" and m.screen.item.id = "mv_77" and m.screen.handoff.requestId = "rcq_s1" and m.screen.handoff.positionMs = 30000)

    ' Remote command forwards to active PlayerScreen and never crashes when player closes
    m.screen.remoteCommand = invalid
    onReceiverCommand({data: {sessionId: "pbs_77", id: "cmd_1", state: "paused"}, getData: function() as object : return m.data : end function})
    check("onReceiverCommand forwards command to active PlayerScreen", m.screen.remoteCommand <> invalid and m.screen.remoteCommand.id = "cmd_1")
    pop()
    onReceiverCommand({data: {sessionId: "pbs_77", id: "cmd_2", state: "playing"}, getData: function() as object : return m.data : end function})
    check("onReceiverCommand safely ignores commands when PlayerScreen is closed", m.screen.subtype() <> "PlayerScreen")

    ' Failed item fetch reports failedRequest to ReceiverHost
    m.sent = []
    m.receiver.failedRequest = ""
    onReceiverPlayRequest({data: {requestId: "rcq_bad", itemId: "mv_404", positionMs: 0}, getData: function() as object : return m.data : end function})
    onReceiverItem({data: {ok: false, status: 404}, node: {ctx: m.sent[0].ctx}, getData: function() as object : return m.data : end function, getRoSGNode: function() as object : return m.node : end function})
    check("failed flung item fetch reports failedRequest to ReceiverHost", m.receiver.failedRequest = "rcq_bad")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function answered(data as dynamic) as object
    return {data: data, node: {ctx: epochCtx()}, getData: function() as dynamic : return m.data : end function, getRoSGNode: function() as object : return m.node : end function}
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub

' --- stand-ins for what the scene's other scripts give it ---------------------------------------
function makeNode(kind as string) as object
    return {
        _kind: kind, visible: true, active: false, art: "", item: invalid, closeNow: false, cleanup: false, startUnreachable: false,
        unobserved: [], calledFuncs: [], observed: {}, opensNext: invalid, stopReply: invalid, saving: false,
        uid: rnd(2000000000),
        isSameNode: function(other as object) as boolean : return other.uid = m.uid : end function,
        subtype: function() as string : return m._kind : end function,
        hasField: function(f as string) as boolean : return f = "closeNow" or f = "covered" or f = "quiet" or f = "menu" or f = "cleanup" or f = "art" or f = "open" or f = "ready" or f = "goHome" or f = "remoteCommand" or f = "playbackState" or (f = "saving" and m._kind = "HomeScreen") : end function,
        observeField: sub(f as string, cb as string) : m.observed[f] = cb : end sub,
        unobserveField: sub(f as string) : m.unobserved.push(f) : end sub,
        callFunc: sub(name as string) : m.calledFuncs.push(name) : end sub
    }
end function

function makeScreens() as object
    return {
        children: [], translation: [0, 0], missingKind: "",
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        createChild: function(kind as string) as dynamic
            if m.missingKind <> "" and kind = m.missingKind then return invalid
            n = makeNode(kind)
            m.children.push(n)
            return n
        end function,
        removeChildIndex: sub(i as integer)
            m.children.delete(i)
        end sub,
        removeChildrenIndex: sub(count as integer, start as integer)
            m.children = []
        end sub
    }
end function

function makeSceneTop() as object
    return {
        deepLink: invalid, exitApp: false, beacons: [],
        audioPlayer: {visible: false, now: invalid, command: ""},
        nowPlaying: {visible: false},
        capsRetryTimer: {control: "stop", duration: 2},
        signalBeacon: sub(name as string)
            m.beacons.push(name)
        end sub,
        findNode: function(id as string) as dynamic
            if id = "audioPlayer" then return m.audioPlayer
            if id = "nowPlaying" then return m.nowPlaying
            if id = "capsRetryTimer" then return m.capsRetryTimer
            return invalid
        end function
    }
end function

function addressShown(origin as string) as string
    return origin
end function

function appearanceLooks(values as object) as object
    return {showBackdrops: (values["appearance.showBackdrops"] <> false), reduceMotion: (values["appearance.motion"] = "reduce")}
end function

function faceColour(name as dynamic) as string
    return "0x28587AFF"
end function

function deviceProfile() as object
    if m.capsDoc <> invalid then return m.capsDoc
    return {}
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    if path = invalid or path = "" then return ""
    return "img:" + path + ":" + w.toStr() + "x" + h.toStr()
end function

function ambientUrl(path as dynamic) as string
    if path = invalid or path = "" then return ""
    return "ambient:" + path
end function

sub startAppLog()
    m.logStarts = m.logStarts + 1
end sub

sub logApp(level as string, area as string, message as string)
    if m.logged <> invalid then m.logged.push({level: level, area: area, message: message})
end sub

sub storeWrite(values as object)
    for each key in values
        m.store[lcase(key)] = values[key]
    end for
end sub

function storeRead(key as string) as string
    value = m.store[lcase(key)]
    if value = invalid then return ""
    return value
end function

function installationId() as string
    return "installation"
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string) as object
    if m.sent <> invalid then m.sent.push({path: path, body: body, callback: callback, ctx: ctx})
    return {}
end function
