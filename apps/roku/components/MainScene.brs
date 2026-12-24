sub init()
    m.backdrop = m.top.findNode("backdrop")
    ' the Appearance settings this TV honours (source/Settings.brs appearanceLooks)
    m.global.addFields({looks: {}, playFromOtherDevices: true})
    m.global.observeField("playFromOtherDevices", "onPlayFromOtherDevicesChanged")
    m.playFromOtherDevices = true
    m.screens = m.top.findNode("screens")
    m.rail = m.top.findNode("rail")
    m.screen = invalid
    m.task = createObject("roSGNode", "ApiTask")
    m.global.addFields({api: m.task, origin: "", pageShownAgain: 0, homeDirty: 0})
    m.task.observeField("signInEnded", "onSignInEnded")
    m.task.observeField("routeChanged", "onRouteChanged")
    m.task.observeField("logEntry", "onTaskLog")
    m.task.observeField("session", "onTaskSession")
    ' the app's own log, a ring of recent lines (source/AppLog.brs)
    startAppLog()
    info = createObject("roDeviceInfo")
    logApp("info", "app", "Portico " + createObject("roAppInfo").getVersion() + " on Roku OS " + info.getOSVersion().major + "." + info.getOSVersion().minor + ", " + info.getModel())
    m.task.control = "run"
    m.eventsTask = createObject("roSGNode", "EventsTask")
    if m.eventsTask <> invalid
        m.eventsTask.observeField("connected", "onEventsConnected")
        m.eventsTask.observeField("event", "onServerEvent")
        m.eventsTask.observeField("logEntry", "onTaskLog")
        m.eventsTask.control = "run"
    end if
    m.receiver = m.top.findNode("receiver")
    if m.receiver <> invalid
        m.receiver.observeField("asking", "onReceiverAsking")
        m.receiver.observeField("playRequest", "onReceiverPlayRequest")
        m.receiver.observeField("remoteCommand", "onReceiverCommand")
    end if
    m.receiverPrompt = m.top.findNode("receiverPrompt")
    if m.receiverPrompt <> invalid
        m.receiverPrompt.observeField("chosen", "onReceiverPromptChosen")
    end if
    m.receiverPromptFrom = invalid
    m.pendingHandoffSeq = 0
    ' the Watch Together group this profile is in, shared by the room page and the player
    m.global.addFields({together: m.top.findNode("together")})
    ' Roku's own dialogs (the keyboard) wear Portico's colours.
    palette = createObject("roSGNode", "RSGPalette")
    palette.colors = {
        DialogBackgroundColor: "0x132634FF", DialogItemColor: "0xEDF5FAFF", DialogTextColor: "0xEDF5FAFF",
        DialogFocusColor: "0xD8E6EEFF", DialogFocusItemColor: "0x03121CFF", DialogSecondaryTextColor: "0xBDCCD6FF",
        DialogSecondaryItemColor: "0x409FD4FF", DialogInputFieldColor: "0x0C1A25FF", DialogKeyboardColor: "0x1D3848FF",
        DialogFootprintColor: "0x1D3848FF"
    }
    m.top.palette = palette
    m.rail.observeField("chosen", "onRailChosen")
    m.rail.observeField("left", "onRailLeft")
    m.sheet = m.top.findNode("sheet")
    m.sheet.observeField("chosen", "onSheetChosen")
    m.confirm = m.top.findNode("confirm")
    m.confirm.observeField("chosen", "onConfirmAnswer")
    m.confirmKind = ""
    m.launchSignalled = false
    m.launchDialogOpen = false
    m.sheet.observeField("dismissed", "onSheetClosed")
    ' Restore system caption mode if an earlier playback session exited via Home while overridden.
    restoreOrphanCaptionMode()
    ' each library's name by id, for the words over a title's menu (kit/CardMenu.brs)
    m.global.addFields({libraryNames: {}, serverCaps: {loaded: false, list: []}, capsState: {published: false, rejected: false, digest: ""}})
    m.lastCapsHash = ""
    m.capsRetryCount = 0
    m.capsInFlight = false
    m.capsDirty = false
    capsRetry = m.top.findNode("capsRetryTimer")
    if capsRetry <> invalid then capsRetry.observeField("fire", "onCapsRetryTimer")
    m.rail.observeField("isOpen", "onRailOpen")
end sub

' main.brs hands over the launch parameters once the scene is up; the app starts here.
sub onLaunchArgs()
    if not m.task.ready
        m.task.observeField("ready", "onLaunchArgs")
        return
    end if
    m.task.unobserveField("ready")
    m.task.observeField("serverChanged", "onServerChanged")
    args = m.top.launchArgs
    ' A deep link: Roku started the app to open one title (contentId is the item's id on this server).
    if args <> invalid and args.contentId <> invalid and args.contentId <> "" then m.linked = args
    if createObject("roAppInfo").isDev() and args <> invalid
        ' Development builds only: scripts can hand the app a sign-in, or clear it.
        if args.devSignOut <> invalid then storeWrite({origin: "", addresses: "", serverId: "", refreshToken: "", profileId: "", renewalId: ""})
        ' the shared elements page (design decision 4), for bin/roku-kit; excluded from release packages
        if args.devKit <> invalid
            show("KitScreen")
            if m.screen <> invalid
                m.screen.active = true
                signalLaunchComplete()
                return
            end if
        end if
        if args.devOrigin <> invalid and args.devRefresh <> invalid
            storeWrite({origin: args.devOrigin, addresses: formatJson([args.devOrigin]), serverId: args.devServer, refreshToken: args.devRefresh, installationId: args.devInstallation, profileId: args.devProfile, renewalId: ""})
        end if
    end if
    origin = storeRead("origin")
    token = storeRead("refreshToken")
    if origin = "" or token = ""
        showSignIn()
        return
    end if
    addrs = normalizeCandidateAddresses(origin, parseAddresses(storeRead("addresses")))
    m.global.origin = origin
    m.task.session = {origin: origin, addresses: addrs, serverId: storeRead("serverId"), refreshToken: token, installationId: installationId()}
    m.starting = true      ' the first /v1/me of this run: a PIN profile not remembered here is asked for again
    api("GET", "/v1/me", invalid, "onMe", epochCtx({timeoutMs: 8000, failoverImmediate: true}))
end sub

function currentServerEpoch() as integer
    if m.serverEpoch = invalid then m.serverEpoch = 0
    return m.serverEpoch
end function

function epochCtx(extra = invalid as dynamic) as object
    ctx = {epoch: currentServerEpoch()}
    if extra <> invalid and type(extra) = "roAssociativeArray"
        for each k in extra
            ctx[k] = extra[k]
        end for
    end if
    return ctx
end function

function isCurrentEpoch(event as object) as boolean
    if event = invalid then return true
    node = invalid
    if type(event) = "roSGNodeEvent"
        node = event.getRoSGNode()
    else if type(event) = "roAssociativeArray" and event.getRoSGNode <> invalid
        node = event.getRoSGNode()
    end if
    if node = invalid then return true
    ctx = node.ctx
    if ctx = invalid or ctx.epoch = invalid then return true
    return ctx.epoch = currentServerEpoch()
end function

sub resetServerState(deregisterReceiver = false as boolean)
    m.serverEpoch = currentServerEpoch() + 1
    m.entered = false
    m.playFromOtherDevices = true
    if m.pendingHandoffSeq = invalid then m.pendingHandoffSeq = 0
    m.pendingHandoffSeq = m.pendingHandoffSeq + 1
    m.libraries = invalid
    m.hasLive = false
    m.role = ""
    m.listedProfiles = invalid
    m.reminders = []
    m.remindersShown = {}
    m.lastCapsHash = ""
    m.capsRetryCount = 0
    m.capsInFlight = false
    m.capsDirty = false
    if m.reminderSeq <> invalid then m.reminderSeq = m.reminderSeq + 1
    if m.receiverPrompt <> invalid then m.receiverPrompt.request = {}
    m.receiverPromptFrom = invalid
    syncReceiver(deregisterReceiver)
    if m.global <> invalid
        if type(m.global) = "roSGNode" or type(m.global) = "Node"
            if m.global.hasField("libraryNames") then m.global.libraryNames = {}
            if m.global.hasField("looks") then m.global.looks = {}
            if m.global.hasField("playFromOtherDevices") then m.global.playFromOtherDevices = true
            if m.global.hasField("serverCaps") then m.global.serverCaps = {loaded: false, list: []}
            if m.global.hasField("capsState") then m.global.capsState = {published: false, digest: ""}
            if m.global.hasField("together") and m.global.together <> invalid then m.global.together.ask = {do: "forget"}
        else
            if m.global.libraryNames <> invalid then m.global.libraryNames = {}
            if m.global.looks <> invalid then m.global.looks = {}
            if m.global.playFromOtherDevices <> invalid then m.global.playFromOtherDevices = true
            if m.global.serverCaps <> invalid then m.global.serverCaps = {loaded: false, list: []}
            if m.global.capsState <> invalid then m.global.capsState = {published: false, digest: ""}
            if m.global.together <> invalid then m.global.together.ask = {do: "forget"}
        end if
    end if
    if m.rail <> invalid
        m.rail.entries = buildRailEntries()
        m.rail.profileName = ""
        m.railHome = invalid
    end if
    if m.top <> invalid
        poll = m.top.findNode("reminderPoll")
        if poll <> invalid then poll.control = "stop"
        timer = m.top.findNode("reminderTimer")
        if timer <> invalid then timer.control = "stop"
        capsRetry = m.top.findNode("capsRetryTimer")
        if capsRetry <> invalid then capsRetry.control = "stop"
        audio = m.top.findNode("audioPlayer")
        if audio <> invalid
            if audio.now <> invalid and audio.now.title <> invalid then audio.command = "stop"
            audio.visible = false
        end if
        card = m.top.findNode("nowPlaying")
        if card <> invalid then card.visible = false
    end if
end sub

' Signal AppDialogInitiate once while a pre-home interactive screen blocks launch (Roku Channel Store cert).
sub signalDialogInitiate()
    if m.launchSignalled = true or m.launchDialogOpen = true then return
    m.launchDialogOpen = true
    if m.top <> invalid then m.top.signalBeacon("AppDialogInitiate")
end sub

' Close an open pre-home launch dialog beacon before advancing to Home or AppLaunchComplete.
sub signalDialogComplete()
    if m.launchDialogOpen <> true then return
    m.launchDialogOpen = false
    if m.top <> invalid then m.top.signalBeacon("AppDialogComplete")
end sub

' Signal AppLaunchComplete once when the first usable screen renders (Roku Channel Store cert).
sub signalLaunchComplete()
    if m.launchSignalled = true then return
    if m.launchDialogOpen = true then signalDialogComplete()
    m.launchSignalled = true
    if m.top <> invalid then m.top.signalBeacon("AppLaunchComplete")
end sub

sub onTaskLog(event as object)
    entry = event.getData()
    if entry <> invalid and entry.level <> invalid and entry.area <> invalid and entry.message <> invalid
        logApp(entry.level, entry.area, entry.message)
    end if
end sub

' Mid-session route failover switched the active server to a healthy alternate/refreshed address.
sub onRouteChanged(event as object)
    info = event.getData()
    if info = invalid or info.origin = invalid or info.origin = "" then return
    oldOrigin = storeRead("origin")
    storedServerId = storeRead("serverId")
    serverId = ""
    if info.serverId <> invalid then serverId = info.serverId
    if serverId <> "" and storedServerId <> "" and serverId <> storedServerId then return
    if serverId = "" then serverId = storedServerId
    addrs = normalizeCandidateAddresses(info.origin, info.addresses)
    m.global.origin = info.origin
    storeWrite({origin: info.origin, addresses: formatJson(addrs)})
    kept = rememberedServers(storeRead("servers"))
    updated = updateRememberedRoute(kept, oldOrigin, serverId, info.origin, addrs)
    storeWrite({servers: formatJson(updated)})
    logApp("info", "network", "switched server route")
    refreshCapabilitiesIfChanged()
end sub

' Stops timers/animations/video, clears remote Poster textures, and drops list/grid content on a
' screen being removed so GPU texture memory returns to baseline immediately instead of waiting for GC.
sub releaseSubtree(node as dynamic)
    if node = invalid or (type(node) <> "roSGNode" and type(node) <> "Node") then return
    kind = node.subtype()
    if kind = "Timer" or kind = "Animation"
        node.control = "stop"
    else if kind = "Video"
        node.control = "stop"
        node.content = invalid
    else if kind = "Poster"
        if node.uri <> "" then node.uri = ""
    else if kind = "RowList" or kind = "MarkupGrid"
        node.content = invalid
    end if
    count = node.getChildCount()
    for i = 0 to count - 1
        releaseSubtree(node.getChild(i))
    end for
end sub

sub teardownScreen(screen as dynamic)
    if screen = invalid then return
    if screen.hasField("cleanup") then screen.cleanup = true
    if screen.subtype() = "PlayerScreen" and screen.hasField("closeNow") then screen.closeNow = true
    fields = ["art", "open", "quiet", "menu", "closed", "signedIn", "pressed", "chosen", "ready", "recovered", "goHome", "account", "playbackState"]
    if type(screen) = "roSGNode" or type(screen) = "Node"
        for each field in fields
            if screen.hasField(field) then screen.unobserveField(field)
        end for
    else if screen.unobserveField <> invalid
        for each field in fields
            if screen.hasField(field) then screen.unobserveField(field)
        end for
    end if
    releaseSubtree(screen)
end sub

' One screen at a time fills the page; the rail shows only once someone is signed in with a profile.
sub show(component as string)
    logApp("info", "screen", component)
    m.sheet.visible = false     ' a menu belongs to the page that opened it, and goes with it
    m.sheetFor = invalid
    m.cardFrom = invalid
    for i = m.screens.getChildCount() - 1 to 0 step -1
        teardownScreen(m.screens.getChild(i))
    end for
    m.screens.removeChildrenIndex(m.screens.getChildCount(), 0)
    m.screen = m.screens.createChild(component)
    m.rail.visible = false
    resetRailShift()
    m.backdrop.art = ""
    m.backdrop.poster = ""
    m.backdrop.tint = ""
end sub

' Open a page over the one showing; Back returns to it exactly as it was left.
function push(component as string) as object
    logApp("info", "screen", component)
    m.screen.visible = false
    coverPage()
    m.screen = m.screens.createChild(component)
    m.screen.observeField("art", "onArt")
    if m.screen.hasField("open") then m.screen.observeField("open", "onOpen")
    if m.screen.hasField("quiet") then m.screen.observeField("quiet", "onQuiet")
    if m.screen.hasField("menu") then m.screen.observeField("menu", "onMenu")
    m.backdrop.quiet = false
    return m.screen
end function

' The page in front is about to be covered: one that reads itself again when it is come back to is told.
sub coverPage()
    if m.screen <> invalid and m.screen.hasField("covered") then m.screen.covered = true
end sub

sub pop()
    count = m.screens.getChildCount()
    if count < 2 then return
    m.sheet.visible = false
    m.sheetFor = invalid
    m.cardFrom = invalid
    teardownScreen(m.screens.getChild(count - 1))
    m.screens.removeChildIndex(count - 1)
    m.screen = m.screens.getChild(count - 2)
    m.screen.visible = true
    ' a page shown again: its cards draw their cut pictures again (kit/Card)
    m.global.pageShownAgain = m.global.pageShownAgain + 1
    if count = 2 and m.railHome <> invalid
        m.rail.current = m.railHome
        m.railHome = invalid
    end if
    setArt(m.screen.art)
    m.backdrop.quiet = (m.screen.hasField("quiet") and m.screen.quiet = true)
    m.screen.active = true
end sub

' A page asks for the side sheet by setting its `menu` field; the choice comes back in `menuChosen`.
sub onMenu(event as object)
    page = event.getRoSGNode()
    ' the audio player's menus (a song's More, a playlist to add to) open here too, over it
    m.sheetFor = invalid
    if page.isSameNode(m.top.findNode("audioPlayer"))
        m.sheetFor = page
        m.sheet.model = event.getData()
        m.sheet.visible = true
        m.sheet.active = true
        return
    end if
    if not page.isSameNode(m.screen) then return
    ' a page whose sheet no longer applies (the title ended under the player's options) closes it
    if event.getData().close = true
        if m.sheet.visible then closeSheet()
        return
    end if
    m.sheet.model = event.getData()
    m.sheet.visible = true
    m.sheet.active = true
end sub

' The profile and server menu: its rows are this scene's own. `focusOn` names the
' row focus starts on when the menu opens again for what one of its rows opened ("" for the first).
sub openProfileMenu(focusOn as string)
    m.sheetIsOwn = true
    rows = [{id: "switch", text: "Switch profile", icon: "", focus: focusOn = "switch"},
        {id: "switchServer", text: "Switch server", icon: "", focus: focusOn = "switchServer"},
        {id: "together", text: togetherRowText(), icon: "", focus: focusOn = "together"}]
    ' the owner and administrators have Server settings under a rule, View only
    if m.role = "owner" or m.role = "admin" then rows.push({id: "server", text: "Server settings", icon: "", value: "View only", gapBefore: true, focus: focusOn = "server"})
    rows.push({id: "signout", text: "Sign out", icon: "", gapBefore: true, focus: focusOn = "signout"})
    title = m.rail.profileName
    if title = invalid or title = "" then title = "Profile"
    m.sheet.model = {eyebrow: storeRead("serverName"), title: title, status: "", rows: rows}
    m.sheet.visible = true
    m.sheet.active = true
end sub

sub onSheetChosen(event as object)
    if m.sheetIsOwn = true
        m.sheetIsOwn = false
        m.sheet.visible = false
        which = event.getData()
        if which = "switch"
            ' choosing again: Who's watching shows even when this TV remembers a PIN profile, which it
            ' goes on remembering until another profile has been chosen (useProfile)
            m.choosingAgain = true
            readProfiles()
        else if which = "switchServer"
            openSettings("servers")
        else if which = "server"
            showServer()
        else if which = "together"
            showTogether()
        else if which = "signout"
            m.signOutFromMenu = true      ' Back or Cancel returns to the menu's Sign out row
            askSignOut()
        end if
        return
    end if
    ' a row marked stays keeps the sheet open: the page answers with the sheet as it is now
    stays = false
    for each row in m.sheet.model.rows
        if row.id = event.getData() and row.stays = true then stays = true
    end for
    if not stays then closeSheet()
    ' a menu the audio player opened answers to it
    if m.sheetFor <> invalid
        owner = m.sheetFor
        m.sheetFor = invalid
        owner.menuChosen = event.getData()
        return
    end if
    if m.screen <> invalid and m.screen.hasField("menuChosen") then m.screen.menuChosen = event.getData()
end sub

' The account's role on this server: the owner and administrators have Server settings (view only).
sub onRole(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    m.role = ""
    if result.ok and result.data.role <> invalid then m.role = result.data.role
end sub

sub showServer()
    show("ServerScreen")
    m.screen.role = m.role
    m.rail.visible = true
    m.rail.current = "profile"
    m.screen.active = true
end sub

sub onSheetClosed()
    own = (m.sheetIsOwn = true)
    m.sheetIsOwn = false
    if own
        ' Back from the profile menu returns to what opened it: the rail's profile item
        m.sheet.visible = false
        m.rail.enterOn = "profile"
        m.rail.active = true
        return
    end if
    ' a menu the audio player opened was not the page's: the page hears nothing
    forPlayer = (m.sheetFor <> invalid)
    closeSheet()
    m.sheetFor = invalid
    ' the page that asked for the menu hears that it closed (Settings goes back a step)
    if not own and not forPlayer and m.screen <> invalid and m.screen.hasField("menuClosed") then m.screen.menuClosed = true
end sub

' Sign out asks first: focus starts on Cancel, so a stray OK changes nothing.
sub askSignOut()
    name = storeRead("serverName")
    if name = "" then name = "the server"
    m.confirmKind = "signout"
    m.confirm.model = {title: "Sign out of " + name + " on this TV?", body: "You’ll need to sign this TV in again.", verb: "Sign out"}
end sub

' Back at the opening state of Home asks before leaving the app (Roku Channel Store cert).
sub askExit()
    m.confirmKind = "exit"
    m.confirm.model = {title: "Exit Portico?", body: "Press Exit to close Portico and return to the Roku home screen.", verb: "Exit"}
end sub

sub onConfirmAnswer()
    kind = m.confirmKind
    m.confirmKind = ""
    if kind = "exit"
        if m.confirm.chosen = "confirm"
            m.top.exitApp = true
        else if m.screen <> invalid
            m.screen.active = true
        end if
        return
    end if
    if kind = "profiles"
        if m.confirm.chosen = "confirm"
            readProfiles()
        else
            m.choosingAgain = false
            if m.screen <> invalid then m.screen.active = true
        end if
        return
    end if
    onSignOutAnswer()
end sub

sub onSignOutAnswer()
    if m.confirm.chosen = "confirm"
        m.signOutFromMenu = false
        m.entered = false
        syncReceiver(true)
        ' the server is told this sign-in is over; the TV forgets it either way
        api("DELETE", "/v1/auth/session", invalid, "onSignedOut")
    else if m.signOutFromMenu = true
        ' Back returns to the opener (DESIGN.md, TV focus): the profile menu, on Sign out
        m.signOutFromMenu = false
        openProfileMenu("signout")
    else if m.screen <> invalid
        m.screen.active = true
    end if
end sub

sub onSignedOut()
    resetServerState()
    startAppLog()     ' the app's log goes with the sign-in
    ' signed out of this server: it is no longer one of this TV's servers
    storeWrite({servers: formatJson(withoutServer(rememberedServers(storeRead("servers")), storeRead("origin")))})
    storeWrite({addresses: "", refreshToken: "", renewalId: "", profileId: "", pinProfile: "", pinToken: ""})
    m.task.session = {origin: storeRead("origin"), installationId: installationId()}
    showSignIn()
end sub

' Focus returns to what opened the sheet.
sub closeSheet()
    m.sheet.visible = false
    m.sheet.active = false
    if m.sheetFor <> invalid
        m.sheetFor.active = true
    else if m.screen <> invalid
        m.screen.active = true
    end if
end sub

' A song (or a run of them), or an audiobook, plays in the audio player, which covers the page until it is left.
sub playAudio(ask as object)
    player = m.top.findNode("audioPlayer")
    if m.audioWatched <> true
        player.observeField("closed", "onAudioClosed")
        player.observeField("now", "onNowPlaying")
        player.observeField("menu", "onMenu")
        player.observeField("open", "onAudioOpen")
        player.observeField("playbackState", "onPlayerPlaybackState")
        card = m.top.findNode("nowPlaying")
        card.observeField("command", "onCardCommand")
        card.observeField("dismissed", "onCardDismissed")
        m.audioWatched = true
    end if
    m.top.findNode("nowPlaying").visible = false
    coverPage()
    player.play = {item: ask.item, queue: ask.queue, startOver: ask.startOver, startAtMs: ask.startAtMs, requestId: ask.requestId, queueId: ask.queueId}
    player.visible = true
    m.rail.visible = false
    resetRailShift()
    player.active = true
    signalLaunchComplete()
end sub

' Go to album or artist from the song's menu: the screen goes (the music carries on) and the page opens.
sub onAudioOpen(event as object)
    onAudioClosed()
    onOpen(event)
end sub

sub bumpHomeDirty()
    if m.global = invalid then return
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("homeDirty") then m.global.homeDirty = m.global.homeDirty + 1
    else if m.global.homeDirty <> invalid
        m.global.homeDirty = m.global.homeDirty + 1
    end if
end sub

sub onAudioClosed()
    bumpHomeDirty()
    m.top.findNode("audioPlayer").visible = false
    m.rail.visible = true
    showCard()
    if m.screen <> invalid then m.screen.active = true
end sub

' The card shows on the pages while music plays and its screen is away, never over a video.
sub showCard()
    now = m.top.findNode("audioPlayer").now
    playing = (now <> invalid and now.title <> invalid)
    overVideo = (m.screen <> invalid and m.screen.subtype() = "PlayerScreen")
    m.top.findNode("nowPlaying").visible = playing and not m.top.findNode("audioPlayer").visible and not overVideo
end sub

sub onNowPlaying(event as object)
    m.top.findNode("nowPlaying").now = event.getData()
    ' a page that lists songs marks the one playing
    if m.screen <> invalid and m.screen.hasField("playingId")
        id = ""
        if event.getData().itemId <> invalid then id = event.getData().itemId
        if m.screen.playingId <> id then m.screen.playingId = id
    end if
    if m.top.findNode("nowPlaying").visible or event.getData().title = invalid then showCard()
end sub

sub onCardCommand(event as object)
    kind = event.getData()
    if kind = "open"
        m.cardFrom = invalid
        card = m.top.findNode("nowPlaying")
        card.active = false
        card.visible = false
        coverPage()
        player = m.top.findNode("audioPlayer")
        player.visible = true
        m.rail.visible = false
        player.active = true
    else
        m.top.findNode("audioPlayer").command = kind
        if kind = "stop" and m.screen <> invalid then m.screen.active = true
    end if
end sub

sub onCardDismissed()
    if m.cardFrom <> invalid
        m.cardFrom.setFocus(true)
        m.cardFrom = invalid
    else if m.screen <> invalid
        m.screen.active = true
    end if
end sub

' The node deepest in the focus chain: the one a key would reach now.
function focusedLeaf() as dynamic
    node = m.top
    while node.focusedChild <> invalid and not node.focusedChild.isSameNode(node)
        node = node.focusedChild
    end while
    if node.isSameNode(m.top) then return invalid
    return node
end function

' The player is taken down by pop(), so what it wants opened next is read from it first and opened after.
sub onPlayerClosed(event as object)
    player = event.getRoSGNode()
    following = player.opensNext
    waitForSave(player.stopReply)
    bumpHomeDirty()
    m.rail.visible = true
    pop()
    showCard()
    if following <> invalid and following.item <> invalid then onOpenAsk(following)
end sub

' The place a title was left at is on its way to the server. Home is read once it is there: read
' alongside it, Continue Watching could keep the old place.
sub waitForSave(reply as dynamic)
    if reply = invalid or reply.result <> invalid then return
    m.saveReply = reply
    setSaving(true)
    reply.observeFieldScoped("result", "onPlaceSaved")
end sub

sub onPlaceSaved(event as object)
    if m.saveReply = invalid or not event.getRoSGNode().isSameNode(m.saveReply) then return     ' a later play is being saved
    m.saveReply = invalid
    bumpHomeDirty()
    setSaving(false)
end sub

sub setSaving(saving as boolean)
    for i = 0 to m.screens.getChildCount() - 1
        page = m.screens.getChild(i)
        if page.hasField("saving") then page.saving = saving
    end for
end sub

' A page asks for a title to be opened or played.
sub onOpen(event as object)
    onOpenAsk(event.getData())
end sub

sub onOpenAsk(ask as object)
    kind = ask.item.kind
    ' a song's menu puts it into what is playing
    if ask.enqueue <> invalid
        m.top.findNode("audioPlayer").enqueue = {item: ask.item, placement: ask.enqueue}
        return
    end if
    ' Play on an album or an artist plays it in the audio player
    if ask.play = true and (kind = "album" or kind = "artist")
        if ask.queue = invalid then ask.queue = {source: {container: ask.item.id}}
        playAudio(ask)
        return
    end if
    ' a song plays in the audio player
    if kind = "track"
        playAudio(ask)
        return
    end if
    ' Resume or Play on an audiobook plays it there too; its card opens its page
    if kind = "audiobook" and ask.play = true
        playAudio(ask)
        return
    end if
    if ask.play = true and (kind = "movie" or kind = "episode" or kind = "channel" or kind = "extra")
        ' a video sets the music aside (Roku plays one stream at a time); its card comes back, paused,
        ' when the video ends, as the other apps do
        music = m.top.findNode("audioPlayer")
        if music.now <> invalid and music.now.title <> invalid then music.command = "park"
        m.top.findNode("nowPlaying").visible = false
        ' Release full-screen backdrop textures while video plays (pop() restores m.screen.art).
        m.backdrop.art = ""
        m.backdrop.poster = ""
        m.backdrop.tint = ""
        player = push("PlayerScreen")
        player.observeField("closed", "onPlayerClosed")
        player.observeField("ready", "signalLaunchComplete")
        player.observeField("playbackState", "onPlayerPlaybackState")
        if ask.queue <> invalid then player.queue = ask.queue     ' a collection's Play all or Shuffle
        if ask.handoff <> invalid then player.handoff = ask.handoff
        player.item = ask.item
        player.startOver = (ask.startOver = true)
        player.together = (ask.together = true)     ' played with the group: it follows the group's clock
        m.rail.visible = false
        resetRailShift()
        player.active = true
        return
    end if
    if kind = "savedView"
        ' a saved view opens as its library's grid, under the view's name, its kind, sort and quick filters set
        page = push("LibraryScreen")
        page.view = {id: ask.item.id, title: ask.item.title, query: ask.item.query}
        page.library = {id: ask.item.library, name: ask.item.title}
        page.active = true
        return
    end if
    if kind = "episode"
        ' Opening an episode card (play = false) navigates to its show page on that season & episode.
        if ask.item.rootId <> invalid and ask.item.rootId <> ""
            showItem = episodeShowItem(ask.item)
            page = push("ShowScreen")
            page.item = showItem
            setArt(page.art)
            page.active = true
            markLibrary(showItem)
            return
        else if ask.item.id <> invalid and ask.item.id <> ""
            api("GET", "/v1/items/" + ask.item.id, invalid, "onEpisodeOpen", epochCtx())
            return
        end if
    end if
    page = invalid
    if kind = "album" or kind = "artist" then page = push("MusicScreen")
    if kind = "audiobook" or kind = "author" or kind = "series" then page = push("BookScreen")
    if kind = "list" then page = push("LibraryScreen")     ' Search's See all, a genre's titles
    if kind = "live"
        showLive()      ' Search's Live TV chip: the guide
        return
    end if
    if kind = "movie" then page = push("TitleScreen")
    ' a profile's playlist or collection from Saved is a page of rows; a saved view, a page of what it finds
    if kind = "savedList" and (ask.item.listKind = "playlist" or ask.item.listKind = "collection") then page = push("ListScreen")
    if kind = "savedList" and ask.item.listKind = "saved_view" then page = push("GroupScreen")
    if kind = "show" then page = push("ShowScreen")
    if kind = "collection" or kind = "person" then page = push("GroupScreen")
    if kind = "recordings" then page = push("RecordingsScreen")    ' Live TV's Recordings
    if page <> invalid
        page.item = ask.item
        setArt(page.art)          ' a page with no art of its own clears the one before it
        page.active = true
        markLibrary(ask.item)
    end if
end sub

function episodeShowItem(episode as object) as object
    showTitle = ""
    if episode.rootTitle <> invalid and episode.rootTitle <> ""
        showTitle = episode.rootTitle
    else if episode.title <> invalid
        showTitle = episode.title
    end if
    showItem = {id: episode.rootId, kind: "show", title: showTitle, episodeId: episode.id}
    if episode.parentId <> invalid and episode.parentId <> "" then showItem.seasonId = episode.parentId
    if episode.libraryId <> invalid and episode.libraryId <> "" then showItem.libraryId = episode.libraryId
    return showItem
end function

sub onEpisodeOpen(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if not result.ok or result.data = invalid then return
    item = result.data
    if item.rootId <> invalid and item.rootId <> ""
        onOpenAsk({item: episodeShowItem(item), play: false})
    else
        page = push("TitleScreen")
        page.item = item
        setArt(page.art)
        page.active = true
        markLibrary(item)
    end if
end sub

' On a title's page the rail marks the title's library (and Home again once the page is left).
sub markLibrary(item as object)
    if item.libraryId = invalid then return
    for each entry in m.rail.entries
        if entry.id = item.libraryId
            if m.railHome = invalid then m.railHome = m.rail.current
            m.rail.current = item.libraryId
        end if
    end for
end sub

' The front door. `why` says so when it is not a first run (the server ended the sign-in).
sub showSignIn(why = "" as string)
    if m.screen <> invalid and m.screen.subtype() = "SignInScreen" then return
    m.entered = false
    m.role = ""
    startAppLog()     ' a sign-in that ended, or another server: the app's log starts again
    show("SignInScreen")
    m.screen.observeField("signedIn", "onSignedIn")
    m.screen.address = addressShown(storeRead("origin"))
    m.screen.notice = why
    m.screen.active = true
    signalLaunchComplete()
end sub

function signedOutText() as string
    name = storeRead("serverName")
    if name = "" then name = "the server"
    return "You were signed out of " + name + ". Sign in again to carry on."
end function

' The saved address answers as another server, or not as Portico (ApiTask.renew): one plain page.
' The sign-in is kept, unsent: Try again asks the address again; Sign in again goes to the front door.
sub onServerChanged(event as object)
    name = storeRead("serverName")
    if name = "" then name = "your server"
    body = "This address now answers as a different server. Nothing was sent to it. Try again, or sign in again if the server was reinstalled or moved."
    if event.getData() = "notPortico" then body = "This address answers, but not as a Portico server. Nothing was sent to it. Check the address, then try again, or sign in again."
    show("PageState")
    m.screen.icon = "warning"
    m.screen.title = "Portico couldn’t confirm this is " + name
    m.screen.body = body
    m.screen.buttons = [{id: "again", text: "Try again", icon: "refresh"}, {id: "signin", text: "Sign in again", icon: ""}]
    m.screen.observeField("pressed", "onServerChangedButton")
    m.screen.active = true
    signalLaunchComplete()
end sub

sub onServerChangedButton(event as object)
    if event.getData() = "again" then enter() else showSignIn()
end sub

sub onSignedIn(event as object)
    signIn = event.getData()
    session = signIn.session
    resetServerState()
    addrs = normalizeCandidateAddresses(signIn.origin, signIn.addresses)
    m.global.origin = signIn.origin
    ' the server's id and candidate addresses are kept beside its origin (ApiTask.renew & mid-session failover)
    m.task.session = {origin: signIn.origin, addresses: addrs, serverId: signIn.serverId, accessToken: session.accessToken, refreshToken: session.refreshToken, installationId: installationId()}
    storeWrite({origin: signIn.origin, addresses: formatJson(addrs), serverId: signIn.serverId, serverName: signIn.serverName, refreshToken: session.refreshToken, renewalId: ""})
    m.rememberProfiles = (signIn.rememberProfiles = true)
    storeWrite({pinProfile: "", pinToken: ""})      ' a new sign-in: nothing remembered from an earlier one
    m.switching = false
    ' one of this TV's servers from now on (Switch server); a Portico Account's sign-in is kept for its list
    kind = "local"
    if signIn.account <> invalid
        kind = "portico"
        storeWrite({porticoRefresh: signIn.account.refreshToken, porticoUser: signIn.account.username})
    end if
    serverId = ""
    if signIn.serverId <> invalid then serverId = signIn.serverId
    rememberServer({origin: signIn.origin, addresses: addrs, name: signIn.serverName, serverId: serverId, kind: kind})
    if session.viewer <> invalid and session.viewer.profileId <> invalid
        enter()
    else
        showProfiles(signIn.profiles)
    end if
end sub

' Who's watching, unless there is one profile with no PIN: then there is nothing to ask.
sub showProfiles(profiles as object)
    if profiles = invalid or profiles.count() = 0
        showSignIn()
        return
    end if
    if m.entered = true
        m.entered = false
        syncReceiver(true)
    end if
    show("ProfilesScreen")
    m.screen.serverName = storeRead("serverName")
    m.screen.last = storeRead("profileId")
    m.screen.remember = (m.rememberProfiles = true)
    m.screen.profiles = profiles
    m.screen.observeField("chosen", "onProfileChosen")
    m.screen.observeField("ready", "onProfilesReady")
    m.screen.active = true
    if profiles.count() = 1 and profiles[0].pinRequired <> true
        m.screen.callFunc("chooseOnly")
    else
        ' Pre-home interactive user selection: mark dialog duration so Roku subtracts user wait time.
        signalDialogInitiate()
    end if
end sub

sub onProfilesReady()
    signalLaunchComplete()
end sub

sub onProfileChosen(event as object)
    signalDialogComplete()
    useProfile(event.getData())
end sub

' A profile chosen (on Who's watching, or remembered): its tokens, then Home.
sub useProfile(chosen as object)
    m.entered = false
    m.role = ""
    syncReceiver(true)
    session = m.task.session
    session.accessToken = chosen.session.accessToken
    if chosen.session.refreshToken <> invalid
        session.refreshToken = chosen.session.refreshToken
        storeWrite({refreshToken: session.refreshToken})
    end if
    m.task.session = session
    storeWrite({profileId: chosen.profile.id})
    ' a PIN profile remembered on this TV: its token stands in for the PIN while the sign-in lasts
    if chosen.pinToken <> invalid and chosen.pinToken <> ""
        storeWrite({pinProfile: chosen.profile.id, pinToken: chosen.pinToken})
    else
        storeWrite({pinProfile: "", pinToken: ""})     ' no PIN, or chosen with Remember off: none remembered
    end if
    enter()
end sub

sub readProfiles()
    api("GET", "/v1/profiles", invalid, "onProfiles", epochCtx())
end sub

' Who's watching, or straight into the PIN profile this TV remembers: a remembered profile is not
' asked for again while the device stays signed in.
sub onProfiles(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if not result.ok
        if result.status = 401
            storeWrite({refreshToken: "", renewalId: ""})
            showSignIn(signedOutText())
        else
            profilesFailed(result)
        end if
        return
    end if
    if result.data = invalid or result.data.items = invalid or result.data.items.count() = 0
        showSignIn()
        return
    end if
    m.listedProfiles = result.data.items
    again = (m.choosingAgain = true)
    m.choosingAgain = false
    for each profile in result.data.items
        if not again and storeRead("pinToken") <> "" and profile.id = storeRead("pinProfile")
            api("POST", "/v1/profiles/" + profile.id + "/select", {pinToken: storeRead("pinToken")}, "onRemembered", epochCtx({profile: profile}))
            return
        end if
    end for
    showProfiles(result.data.items)
end sub

' The profiles could not be read, and the sign-in still stands: Try again. Someone already in keeps the
' page they were on; at the start there is no page, so the whole screen says it.
sub profilesFailed(result as object)
    if result.error <> invalid and result.error.code = "server_changed" then return     ' its own page comes (onServerChanged)
    title = "Can’t load profiles"
    body = "The server didn’t answer. You’re still signed in."
    if result.status <> 0 and result.error <> invalid and result.error.message <> invalid and result.error.message <> "" then body = result.error.message
    if m.entered = true and m.screen <> invalid
        m.confirmKind = "profiles"
        m.confirm.model = {title: title, body: body, verb: "Try again", danger: false}
        return
    end if
    show("PageState")
    m.screen.icon = "warning"
    m.screen.title = title
    m.screen.body = body
    m.screen.buttons = [{id: "again", text: "Try again", icon: "refresh"}]
    m.screen.observeField("pressed", "readProfiles")
    m.screen.active = true
    signalLaunchComplete()
end sub

sub onRemembered(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if result.ok and result.data.accessToken <> invalid
        useProfile({session: result.data, profile: event.getRoSGNode().ctx.profile, pinToken: storeRead("pinToken")})
        return
    end if
    ' the PIN was changed, or the owner now asks every time: forgotten, and Who's watching shows
    storeWrite({pinProfile: "", pinToken: ""})
    showProfiles(m.listedProfiles)
end sub

' Signed in with a profile: the rail's facts, then Home.
sub enter()
    api("GET", "/v1/me", invalid, "onMe", epochCtx())
end sub

sub onMe(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if not result.ok and result.error <> invalid and result.error.code = "server_changed" then return     ' its own page comes (onServerChanged)
    if not result.ok
        if result.status = 401
            storeWrite({refreshToken: "", renewalId: ""})
            showSignIn(signedOutText())
        else
            showHome(result.status = 0)   ' out of reach, or not allowed just now: Home says why and offers to try again
        end if
        return
    end if
    m.rememberProfiles = (result.data.rememberProfiles = true)
    m.role = ""
    if result.data.role <> invalid then m.role = result.data.role
    profile = result.data.profile
    starting = (m.starting = true)
    m.starting = false
    ' the server keeps the chosen profile with the sign-in; a PIN profile this TV did not remember
    ' (the person turned Remember off) is asked for again when the app starts
    if profile <> invalid and starting and profile.pinRequired = true and not (storeRead("pinProfile") = profile.id and storeRead("pinToken") <> "") then profile = invalid
    if profile = invalid
        m.choosingAgain = false
        readProfiles()
        return
    end if
    m.rail.profileName = profile.name
    m.global.together.ask = {do: "forget"}     ' a group belongs to the profile that joined it
    m.rail.profileColour = faceColour(profile.color)
    ' a sign-in from before this TV kept a list of servers joins it now
    if serverAt(rememberedServers(storeRead("servers")), storeRead("origin")) = invalid
        kind = "local"
        if result.data.account <> invalid and result.data.account.hostedAccountId <> invalid then kind = "portico"
        addrs = normalizeCandidateAddresses(storeRead("origin"), parseAddresses(storeRead("addresses")))
        rememberServer({origin: storeRead("origin"), addresses: addrs, name: storeRead("serverName"), serverId: storeRead("serverId"), kind: kind})
    end if
    showHome()
end sub

' --- the servers this TV is signed in to -------------------

sub rememberServer(entry as object)
    storeWrite({servers: formatJson(withServer(rememberedServers(storeRead("servers")), entry))})
end sub

' The server in use keeps its own sign-in in its entry while another one is used.
sub setAsideCurrent()
    curOrigin = storeRead("origin")
    entry = {origin: curOrigin, addresses: normalizeCandidateAddresses(curOrigin, parseAddresses(storeRead("addresses"))), refreshToken: storeRead("refreshToken"), profileId: storeRead("profileId")}
    currentId = storeRead("serverId")
    if currentId <> "" then entry.serverId = currentId
    rememberServer(entry)
end sub

' Another server this TV is signed in to: its sign-in becomes the one in use, and Home opens there.
sub switchServer(origin as string)
    target = serverAt(rememberedServers(storeRead("servers")), origin)
    if target = invalid or target.refreshToken = invalid or target.refreshToken = "" then return
    setAsideCurrent()
    serverId = ""
    if target.serverId <> invalid then serverId = target.serverId
    profileId = ""
    if target.profileId <> invalid then profileId = target.profileId
    addrs = normalizeCandidateAddresses(target.origin, target.addresses)
    if m.entered = true
        m.entered = false
        syncReceiver(true)
    end if
    resetServerState(false)
    storeWrite({origin: target.origin, addresses: formatJson(addrs), serverId: serverId, serverName: target.name, refreshToken: target.refreshToken, profileId: profileId, renewalId: ""})
    m.global.origin = target.origin
    m.task.session = {origin: target.origin, addresses: addrs, serverId: serverId, refreshToken: target.refreshToken, installationId: installationId()}
    api("GET", "/v1/me", invalid, "onMe", epochCtx())
end sub

' A server of the Portico Account this TV has not signed in to yet, or a local server's address: the
' sign-in pages, with Back to the server in use (m.switching) until the new one signs in.
sub signInElsewhere(serverId as string)
    setAsideCurrent()
    showSignIn()
    m.switching = true
    if serverId <> "" then m.screen.callFunc("openAccount", serverId) else m.screen.callFunc("askAddress")
end sub

function capsBackoffSeconds(attempt as integer) as integer
    delays = [2, 4, 8, 16, 30]
    idx = attempt - 1
    if idx < 0 then idx = 0
    if idx >= delays.count() then idx = delays.count() - 1
    return delays[idx]
end function

sub restoreOrphanCaptionMode()
    saved = storeRead("captionRestore")
    if saved = "" then return
    info = createObject("roDeviceInfo")
    curMode = ""
    if info <> invalid
        cm = info.getCaptionsMode()
        if cm <> invalid and getInterface(cm, "ifString") <> invalid then curMode = cm
    end if
    if curMode = "" or curMode = "On"
        v = createObject("roSGNode", "Video")
        if v <> invalid then v.globalCaptionMode = saved
    end if
    storeWrite({captionRestore: ""})
end sub

sub setSceneCapsState(digest as string, published as boolean, rejected = false as boolean)
    if m.global = invalid then return
    val = {published: published, rejected: rejected, digest: digest}
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("capsState") then m.global.capsState = val
    else
        m.global.capsState = val
    end if
end sub

' Publishes the current device capability document when changed or forced, deduplicating in-flight
' requests and retrying transient failures with bounded exponential backoff.
sub publishCapabilities(force = false as boolean)
    if m.entered <> true then return
    if m.capsInFlight = true
        m.capsDirty = true
        return
    end if
    doc = deviceProfile()
    digest = formatJson(doc)
    if not force and m.lastCapsHash <> invalid and m.lastCapsHash <> "" and m.lastCapsHash = digest then return
    if m.top <> invalid
        capsRetry = m.top.findNode("capsRetryTimer")
        if capsRetry <> invalid then capsRetry.control = "stop"
    end if
    m.capsInFlight = true
    m.capsDirty = false
    api("PUT", "/v1/devices/current/capabilities", doc, "onCapabilitiesSent", epochCtx({digest: digest}))
end sub

sub onCapabilitiesSent(event as object)
    if not isCurrentEpoch(event) then return
    m.capsInFlight = false
    result = event.getData()
    ctx = invalid
    if event <> invalid
        if type(event) = "roSGNodeEvent"
            node = event.getRoSGNode()
            if node <> invalid then ctx = node.ctx
        else if type(event) = "roAssociativeArray" and event.getRoSGNode <> invalid
            node = event.getRoSGNode()
            if node <> invalid then ctx = node.ctx
        end if
    end if
    if result <> invalid and result.ok = true
        digest = ""
        if ctx <> invalid and ctx.digest <> invalid then digest = ctx.digest
        m.lastCapsHash = digest
        m.capsRetryCount = 0
        setSceneCapsState(digest, true, false)
        if m.capsDirty = true
            m.capsDirty = false
            publishCapabilities(false)
        end if
        return
    end if
    status = 0
    if result <> invalid and result.status <> invalid then status = result.status
    logApp("warn", "capabilities", "publish failed: HTTP " + status.toStr())
    ' Do not spin on schema rejection (400/422); cache rejection for this digest so pre-play skips re-PUT.
    if status = 400 or status = 422
        if ctx <> invalid and ctx.digest <> invalid then setSceneCapsState(ctx.digest, false, true)
        return
    end if
    if m.capsRetryCount = invalid then m.capsRetryCount = 0
    if m.capsRetryCount >= 5 then return
    m.capsRetryCount = m.capsRetryCount + 1
    if m.top <> invalid
        capsRetry = m.top.findNode("capsRetryTimer")
        if capsRetry <> invalid
            capsRetry.duration = capsBackoffSeconds(m.capsRetryCount)
            capsRetry.control = "start"
        end if
    end if
end sub

sub onCapsRetryTimer()
    if m.entered = true then publishCapabilities(true)
end sub

sub onCapabilitiesChanged()
    m.capsRetryCount = 0
    if m.entered = true then publishCapabilities(false)
end sub

' Re-checks device capabilities on app re-entry or route failover once initial publish has run (or failed).
sub refreshCapabilitiesIfChanged()
    if m.entered <> true then return
    hasPublished = (m.lastCapsHash <> invalid and m.lastCapsHash <> "")
    hasPendingRetry = (m.capsRetryCount <> invalid and m.capsRetryCount > 0)
    if hasPublished or hasPendingRetry then publishCapabilities(false)
end sub

sub onSystemCaps(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if not result.ok or result.data = invalid then return
    list = []
    if type(result.data.capabilities) = "roArray" then list = result.data.capabilities
    if m.global <> invalid
        if type(m.global) = "roSGNode" or type(m.global) = "Node"
            if m.global.hasField("serverCaps") then m.global.serverCaps = {loaded: true, list: list}
        else
            m.global.serverCaps = {loaded: true, list: list}
        end if
    end if
end sub

' A page asked to go Home. An observer's callback is given the event as its first argument, so showHome,
' whose own first argument is a boolean, is never observed with directly.
sub onGoHome()
    showHome()
end sub

sub showHome(startUnreachable = false as boolean)
    if not startUnreachable and m.entered <> true
        m.entered = true
        publishCapabilities(true)
        api("GET", "/v1/system", invalid, "onSystemCaps", epochCtx())
        api("GET", "/v1/preferences?deviceClass=television", invalid, "onLooks", epochCtx())
        api("GET", "/v1/libraries", invalid, "onLibraries", epochCtx())
        api("GET", "/v1/live/channels?limit=1", invalid, "onLive", epochCtx())
        api("GET", "/v1/me", invalid, "onRole", epochCtx())
        syncReceiver(true)
    end if
    show("HomeScreen")
    m.screen.observeField("menu", "onMenu")
    m.screen.observeField("art", "onArt")
    m.screen.observeField("open", "onOpen")
    m.screen.observeField("ready", "signalLaunchComplete")
    if startUnreachable
        if m.rail.entries = invalid or m.rail.entries.count() = 0 then m.rail.entries = buildRailEntries()
        m.screen.observeField("recovered", "onHomeRecovered")
        m.screen.startUnreachable = true
    end if
    m.rail.visible = true
    m.rail.current = "home"
    m.screen.active = true
    if canOpenDeepLink() then openLinked()
end sub

sub onHomeRecovered()
    if m.entered <> true then enter()
end sub

function canOpenDeepLink() as boolean
    if m.entered <> true then return false
    if m.screen <> invalid
        st = m.screen.subtype()
        if st = "SignInScreen" or st = "ProfilesScreen" then return false
    end if
    return true
end function

' The same while the app is running (roInput), including during active video or audio playback.
' Before anyone is signed in with a profile it waits for Home.
sub onDeepLink()
    link = m.top.deepLink
    if link = invalid or link.contentId = invalid or link.contentId = "" then return
    m.linked = link
    refreshCapabilitiesIfChanged()
    if canOpenDeepLink() then openLinked()
end sub

sub openLinked()
    if m.linked = invalid or m.linked.contentId = invalid then return
    id = m.linked.contentId.trim()
    if id = ""
        m.linked = invalid
        return
    end if
    mt = ""
    if m.linked.mediaType <> invalid then mt = lcase(m.linked.mediaType.trim())
    m.linked = invalid
    if mt = "live"
        api("GET", "/v1/live/channels?limit=200", invalid, "onLinkedLive", epochCtx({channelId: id}))
        return
    end if
    api("GET", "/v1/items/" + id.encodeUriComponent(), invalid, "onLinked", epochCtx({mediaType: mt}))
end sub

sub onLinkedLive(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    if result.ok and result.data <> invalid and result.data.items <> invalid
        for each ch in result.data.items
            if ch.id = ctx.channelId
                prepareDeepLinkOpen()
                onOpenAsk({play: true, item: {kind: "channel", id: ch.id, title: ch.name, channel: ch}})
                return
            end if
        end for
    end if
    if m.hasLive = true
        prepareDeepLinkOpen()
        showLive()
        signalLaunchComplete()
    end if
end sub

' Dismiss overlays and cleanly stop any active player before opening a deep-linked destination.
sub prepareDeepLinkOpen()
    if m.top <> invalid and (type(m.top) = "roSGNode" or type(m.top) = "Node") and m.top.dialog <> invalid
        m.top.dialog.close = true
    end if
    if m.sheet <> invalid
        m.sheet.visible = false
        m.sheetIsOwn = false
        m.sheetFor = invalid
    end if
    if m.confirm <> invalid
        m.confirm.visible = false
        m.confirmKind = ""
    end if
    audioPlayer = invalid
    if m.top <> invalid then audioPlayer = m.top.findNode("audioPlayer")
    if audioPlayer <> invalid and audioPlayer.visible = true
        audioPlayer.visible = false
        if m.rail <> invalid then m.rail.visible = true
    end if
    if m.screen <> invalid and m.screen.subtype() = "PlayerScreen"
        if m.screen.hasField("closeNow") then m.screen.closeNow = true
        pop()
        if m.rail <> invalid then m.rail.visible = true
    end if
end sub

' A film, episode, series, or live channel asked for by its media type plays at once, as Roku expects;
' a season or an item with no media type opens its page.
sub onLinked(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if not result.ok or result.data = invalid then return
    item = result.data
    kind = item.kind
    mt = ""
    ctx = event.getRoSGNode().ctx
    if ctx <> invalid and ctx.mediaType <> invalid then mt = lcase(ctx.mediaType)
    if kind = "show" and mt = "series"
        if item.nextEpisode <> invalid
            prepareDeepLinkOpen()
            onOpenAsk({item: item.nextEpisode, play: true})
            return
        end if
        api("GET", "/v1/items?parent=" + item.id.encodeUriComponent() + "&limit=100", invalid, "onLinkedSeasons", epochCtx({show: item}))
        return
    end if
    if kind = "season" and item.rootId <> invalid and item.rootId <> ""
        showTitle = ""
        if item.rootTitle <> invalid then showTitle = item.rootTitle
        showItem = {id: item.rootId, kind: "show", title: showTitle, seasonId: item.id}
        if item.libraryId <> invalid then showItem.libraryId = item.libraryId
        prepareDeepLinkOpen()
        onOpenAsk({item: showItem, play: false})
        signalLaunchComplete()
        return
    end if
    play = (mt <> "" and mt <> "season" and (kind = "movie" or kind = "episode" or kind = "channel"))
    prepareDeepLinkOpen()
    onOpenAsk({item: item, play: play})
    if not play then signalLaunchComplete()
end sub

sub onLinkedSeasons(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    series = event.getRoSGNode().ctx.show
    if result.ok and result.data <> invalid and result.data.items <> invalid and result.data.items.count() > 0
        chosen = invalid
        for each season in result.data.items
            if chosen = invalid and season.index <> 0 then chosen = season
        end for
        if chosen = invalid then chosen = result.data.items[0]
        api("GET", "/v1/items?parent=" + chosen.id.encodeUriComponent() + "&limit=1", invalid, "onLinkedEpisode", epochCtx({show: series}))
        return
    end if
    prepareDeepLinkOpen()
    onOpenAsk({item: series, play: false})
    signalLaunchComplete()
end sub

sub onLinkedEpisode(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    series = event.getRoSGNode().ctx.show
    prepareDeepLinkOpen()
    if result.ok and result.data <> invalid and result.data.items <> invalid and result.data.items.count() > 0
        onOpenAsk({item: result.data.items[0], play: true})
    else
        onOpenAsk({item: series, play: false})
        signalLaunchComplete()
    end if
end sub

' A page names its art as a picture path, or "poster|<path>" for a title with only a poster, or
' "cover|<n>" for one with no picture at all ("When the artwork isn't there").
sub onArt(event as object)
    ' only the page on top sets the backdrop; one underneath keeps its art for when it comes back
    if m.screen <> invalid and event.getRoSGNode().isSameNode(m.screen) then setArt(event.getData())
end sub

sub onQuiet(event as object)
    if event.getRoSGNode().isSameNode(m.screen) then m.backdrop.quiet = event.getData()
end sub

sub onLooks(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    if result.ok
        m.global.looks = appearanceLooks(result.data.effective)
        canReceive = (result.data.effective <> invalid and result.data.effective["devices.playFromOtherDevices"] <> false)
        m.playFromOtherDevices = canReceive
        if m.global <> invalid
            if type(m.global) = "roSGNode" or type(m.global) = "Node"
                if m.global.hasField("playFromOtherDevices") then m.global.playFromOtherDevices = canReceive
            else if m.global.playFromOtherDevices <> invalid
                m.global.playFromOtherDevices = canReceive
            end if
        end if
        syncReceiver(true)
    end if
end sub

' --- Companion Fling & remote playback receiver wiring -----------------------------------------

sub onTaskSession(event as object)
    if m.eventsTask <> invalid then m.eventsTask.session = event.getData()
end sub

sub onPlayFromOtherDevicesChanged()
    if m.global = invalid then return
    enabled = true
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("playFromOtherDevices") then enabled = (m.global.playFromOtherDevices = true)
    else if m.global.playFromOtherDevices <> invalid
        enabled = (m.global.playFromOtherDevices = true)
    end if
    m.playFromOtherDevices = enabled
    syncReceiver(true)
end sub

sub syncReceiver(deregister = true as boolean)
    active = (m.entered = true)
    enabled = (m.playFromOtherDevices <> false)
    serverKey = storeRead("serverId")
    if serverKey = "" then serverKey = storeRead("origin")
    if m.eventsTask <> invalid
        if m.task <> invalid and m.task.session <> invalid then m.eventsTask.session = m.task.session
        m.eventsTask.enabled = (active and enabled)
    end if
    if m.receiver <> invalid
        m.receiver.config = {active: active, enabled: enabled, serverKey: serverKey, deregister: deregister}
    end if
end sub

sub onEventsConnected(event as object)
    if m.receiver <> invalid then m.receiver.eventsConnected = (event.getData() = true)
end sub

sub onServerEvent(event as object)
    if m.receiver <> invalid then m.receiver.serverEvent = event.getData()
end sub

sub onReceiverAsking(event as object)
    if m.receiverPrompt = invalid then return
    req = event.getData()
    hasReq = (req <> invalid and type(req) = "roAssociativeArray" and req.id <> invalid and req.id <> "")
    if hasReq
        if not m.receiverPrompt.visible then m.receiverPromptFrom = focusedLeaf()
        m.receiverPrompt.request = req
    else
        wasVisible = m.receiverPrompt.visible
        m.receiverPrompt.request = {}
        if wasVisible then restoreReceiverPromptFocus()
    end if
end sub

sub onReceiverPromptChosen(event as object)
    restoreReceiverPromptFocus()
    if m.receiver <> invalid then m.receiver.promptAnswer = event.getData()
end sub

sub restoreReceiverPromptFocus()
    prev = m.receiverPromptFrom
    m.receiverPromptFrom = invalid
    if prev <> invalid
        prev.setFocus(true)
    else if m.screen <> invalid
        m.screen.active = true
    end if
end sub

sub onReceiverPlayRequest(event as object)
    req = event.getData()
    if req = invalid or type(req) <> "roAssociativeArray" or req.itemId = invalid or req.itemId = "" then return
    if m.pendingHandoffSeq = invalid then m.pendingHandoffSeq = 0
    m.pendingHandoffSeq = m.pendingHandoffSeq + 1
    api("GET", "/v1/items/" + req.itemId.encodeUriComponent(), invalid, "onReceiverItem", epochCtx({handoff: req, handoffSeq: m.pendingHandoffSeq}))
end sub

sub onReceiverItem(event as object)
    if not isCurrentEpoch(event) then return
    ctx = invalid
    node = event.getRoSGNode()
    if node <> invalid then ctx = node.ctx
    if ctx = invalid or ctx.handoff = invalid then return
    if ctx.handoffSeq <> invalid and ctx.handoffSeq <> m.pendingHandoffSeq then return
    result = event.getData()
    if result = invalid or result.ok <> true or result.data = invalid
        if m.receiver <> invalid then m.receiver.failedRequest = ctx.handoff.requestId
        return
    end if
    item = result.data
    kind = ""
    if item.kind <> invalid then kind = item.kind
    if kind = "movie" or kind = "episode" or kind = "extra"
        prepareDeepLinkOpen()
        onOpenAsk({item: item, play: true, handoff: ctx.handoff})
        return
    else if kind = "track" or kind = "audiobook"
        prepareDeepLinkOpen()
        playAudio({item: item, play: true, startAtMs: ctx.handoff.positionMs, requestId: ctx.handoff.requestId, queueId: ctx.handoff.queueId})
        return
    end if
    if m.receiver <> invalid then m.receiver.failedRequest = ctx.handoff.requestId
end sub

sub onPlayerPlaybackState(event as object)
    if m.receiver <> invalid then m.receiver.playerState = event.getData()
end sub

sub onReceiverCommand(event as object)
    cmd = event.getData()
    if cmd = invalid or type(cmd) <> "roAssociativeArray" then return
    if m.screen <> invalid and m.screen.subtype() = "PlayerScreen" and m.screen.hasField("remoteCommand")
        m.screen.remoteCommand = cmd
        return
    end if
    audio = invalid
    if m.top <> invalid then audio = m.top.findNode("audioPlayer")
    if audio <> invalid and (type(audio) = "roSGNode" or type(audio) = "Node") and audio.hasField("remoteCommand")
        audio.remoteCommand = cmd
    else if audio <> invalid and audio.remoteCommand <> invalid
        audio.remoteCommand = cmd
    end if
end sub

' `art` is invalid for a page without art of its own (Watch Together's room): the plain backdrop.
sub setArt(art as dynamic)
    if art = invalid then art = ""
    ' Show backdrops off (Settings, Appearance): the plain backdrop only
    if m.global.looks.showBackdrops = false then art = ""
    if left(art, 7) = "poster|"
        path = mid(art, 8)
        m.backdrop.posterSquare = false
        m.backdrop.poster = imageUrl(path, 240, 360)
        m.backdrop.tint = ""
        m.backdrop.art = ambientUrl(path)
    else if left(art, 7) = "square|"
        path = mid(art, 8)
        m.backdrop.posterSquare = true
        m.backdrop.poster = imageUrl(path, 280, 280)
        m.backdrop.tint = ""
        m.backdrop.art = ambientUrl(path)
    else if left(art, 6) = "cover|"
        m.backdrop.posterSquare = false
        m.backdrop.poster = ""
        m.backdrop.tint = "pkg:/images/cover-" + mid(art, 7) + ".jpg"
        m.backdrop.art = ""
    else if left(art, 5) = "glow|"
        ' a music or book page: the room takes its colour from the cover
        m.backdrop.posterSquare = false
        m.backdrop.poster = ""
        m.backdrop.tint = ""
        m.backdrop.art = ambientUrl(mid(art, 6))
    else
        m.backdrop.posterSquare = false
        m.backdrop.poster = ""
        m.backdrop.tint = ""
        m.backdrop.art = imageUrl(art, 1344, 756)
    end if
end sub

function libraryIcon(kind as string) as string
    if kind = "movies" or kind = "movie" then return "film"
    if kind = "shows" or kind = "tv" then return "tv"
    if kind = "music" then return "music"
    if kind = "audiobooks" or kind = "audiobook" then return "book"
    return "folder"
end function

' Settled Left Rail order: Search -> Home -> Saved, then [Libraries + Live TV] as peer
' libraries; Rail appends Settings -> Profile at the bottom of the single-scroll list.
function buildRailEntries() as object
    entries = [
        {id: "search", icon: "search", label: "Search"},
        {id: "home", icon: "home", label: "Home"},
        {id: "saved", icon: "bookmark", label: "Saved"}
    ]
    if m.libraries <> invalid and m.libraries.ok and m.libraries.data <> invalid and m.libraries.data.items <> invalid
        for each library in m.libraries.data.items
            ' Reading libraries are not on TV (definition, area 10).
            if library.kind <> "books" and library.kind <> "comics"
                entries.push({id: library.id, icon: libraryIcon(library.kind), label: library.name})
            end if
        end for
    end if
    if m.hasLive = true then entries.push({id: "live", icon: "live", label: "Live TV"})
    return entries
end function

sub onLibraries(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    m.libraries = invalid
    if result.ok and result.data <> invalid and result.data.items <> invalid
        names = {}
        for each library in result.data.items
            names[library.id] = library.name
        end for
        m.global.libraryNames = names
    end if
    m.libraries = result
    m.rail.entries = buildRailEntries()
    if m.rail.current = invalid or m.rail.current = "" then m.rail.current = "home"
end sub

' Live TV is in the rail only when this profile has channels to watch.
sub onLive(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    m.hasLive = result.ok and result.data.items <> invalid and result.data.items.count() > 0
    if m.hasLive and m.libraries <> invalid then onLibrariesAgain()
    if m.hasLive then readReminders()
end sub

' --- Live TV reminders: two minutes before the programme, while the app is open ---

' Read again every five minutes and whenever Live TV sets or clears one; the timer waits for the next.
sub readReminders()
    if m.reminderSeq = invalid
        m.reminderSeq = 0
        m.remindersShown = {}
        m.top.findNode("reminderTimer").observeField("fire", "remindNow")
        poll = m.top.findNode("reminderPoll")
        poll.observeField("fire", "readReminders")
        poll.control = "start"
        ' Live TV counts here each reminder it sets or clears
        m.global.addFields({remindersChanged: 0})
        m.global.observeField("remindersChanged", "readReminders")
    else if m.top <> invalid
        poll = m.top.findNode("reminderPoll")
        if poll <> invalid and poll.control <> "start" then poll.control = "start"
    end if
    m.reminderSeq = m.reminderSeq + 1
    m.reminders = []
    api("GET", "/v1/live/reminders", invalid, "onReminders", epochCtx({seq: m.reminderSeq}))
end sub

sub onReminders(event as object)
    if not isCurrentEpoch(event) then return
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    if ctx.seq <> m.reminderSeq or not result.ok then return
    for each r in result.data.items
        m.reminders.push({programme: r.programme, title: r.title, channel: r.channel, starts: secondsOf(r.startsAt), ends: secondsOf(r.endsAt)})
    end for
    if result.data.nextCursor <> invalid and result.data.nextCursor <> ""
        api("GET", "/v1/live/reminders?cursor=" + result.data.nextCursor.encodeUriComponent(), invalid, "onReminders", ctx)
        return
    end if
    remindNow()
end sub

' The note for one coming due ("Cycling starts in 2 minutes on Summit Sports"), once, or for one
' still on when the app opened late; then the timer is set for the next.
sub remindNow()
    if m.reminders = invalid then return
    now = createObject("roDateTime").asSeconds()
    coming = reminderDue(m.reminders, now, m.remindersShown)
    if coming.due <> invalid
        m.remindersShown[coming.due.programme] = true
        note = m.top.findNode("reminder")
        note.text = reminderWords(coming.due, now)
        note.show = true
        coming = reminderDue(m.reminders, now, m.remindersShown)
    end if
    timer = m.top.findNode("reminderTimer")
    timer.control = "stop"
    if coming.due <> invalid
        timer.duration = 11       ' another due at the same moment follows this note
        timer.control = "start"
    else if coming.wait >= 0
        timer.duration = coming.wait
        timer.control = "start"
    end if
end sub

sub onLibrariesAgain()
    m.rail.entries = buildRailEntries()
end sub

' The server ended this sign-in (signed out elsewhere, or it ran out): start again at the front door.
sub onSignInEnded()
    resetServerState()
    storeWrite({refreshToken: "", renewalId: ""})
    showSignIn(signedOutText())
end sub

sub resetRailShift()
    slide = invalid
    if m.top <> invalid then slide = m.top.findNode("railSlide")
    if slide <> invalid then slide.control = "stop"
    if m.screens <> invalid then m.screens.translation = [0, 0]
end sub

' The open rail pushes the page right, so none of it is covered (tv.html frame 2).
sub onRailOpen()
    target = [0, 0]
    if m.rail.isOpen and m.rail.visible then target = [metrics().pageShift, 0]
    slide = invalid
    if m.top <> invalid then slide = m.top.findNode("railSlide")
    if slide = invalid or (m.global <> invalid and m.global.looks <> invalid and m.global.looks.reduceMotion = true)
        if slide <> invalid then slide.control = "stop"
        if m.screens <> invalid then m.screens.translation = target
        return
    end if
    slide.control = "stop"
    m.top.findNode("railSlideTo").keyValue = [m.screens.translation, target]
    slide.control = "start"
end sub

' The Live TV guide, from the rail or from Search's Live TV chip.
sub openSettings(initialPage = "" as string)
    show("SettingsScreen")
    m.screen.observeField("menu", "onMenu")
    m.screen.observeField("account", "onSettingsAsk")
    if initialPage <> "" then m.screen.initialPage = initialPage
    m.rail.visible = true
    m.rail.current = "settings"
    m.screen.active = true
end sub

sub showLive()
    show("LiveScreen")
    m.screen.observeField("open", "onOpen")
    m.screen.observeField("menu", "onMenu")
    m.rail.visible = true
    m.rail.current = "live"
    m.screen.active = true
end sub

sub onRailChosen(event as object)
    if m.screen = invalid then return
    ' OK on the page you are on goes to its top, the same place as Back.
    id = event.getData()
    if id = m.rail.current
        if m.screen.hasField("toTop") then m.screen.toTop = true
        m.screen.active = true
        return
    end if
    if id = "home"
        showHome()
        return
    end if
    if id = "live"
        showLive()
        return
    end if
    if id = "profile"
        openProfileMenu("")
        return
    end if
    if id = "search"
        show("SearchScreen")
        m.screen.observeField("art", "onArt")
        m.screen.observeField("open", "onOpen")
        m.screen.observeField("menu", "onMenu")
        m.rail.visible = true
        m.rail.current = id
        m.screen.active = true
        return
    end if
    if id = "saved"
        show("SavedScreen")
        m.screen.observeField("open", "onOpen")
        m.screen.observeField("menu", "onMenu")
        m.screen.observeField("goHome", "onGoHome")
        m.rail.visible = true
        m.rail.current = id
        m.screen.active = true
        return
    end if
    if id = "settings"
        openSettings()
        return
    end if
    if m.libraries <> invalid and m.libraries.ok
        for each library in m.libraries.data.items
            if library.id = id
                show("LibraryScreen")
                m.screen.observeField("goHome", "onGoHome")
                m.screen.observeField("art", "onArt")
                m.screen.observeField("open", "onOpen")
                m.screen.observeField("menu", "onMenu")
                m.rail.visible = true
                m.rail.current = id
                m.screen.library = library
                m.screen.active = true
                return
            end if
        end for
    end if
    m.screen.active = true     ' a destination not built yet: stay where you were
end sub

' Watch Together, from the profile menu: the rail marks the profile.
sub showTogether()
    show("TogetherScreen")
    m.screen.observeField("open", "onOpen")
    m.screen.observeField("menu", "onMenu")
    m.rail.visible = true
    m.rail.current = "profile"
    m.screen.active = true
end sub

' Inside a group the menu's row says so.
function togetherRowText() as string
    if m.global.together.phase = "live" or m.global.together.phase = "reconnecting" then return "You’re in a group"
    return "Watch Together"
end function

' Settings' Sign out row asks the scene, as the profile menu's does
sub onSettingsAsk(event as object)
    ask = event.getData()
    if left(ask, 7) = "server|"
        switchServer(mid(ask, 8))
    else if left(ask, 5) = "open|"
        signInElsewhere(mid(ask, 6))
    else if left(ask, 15) = "forgetReceiver|"
        if m.receiver <> invalid then m.receiver.forgetSender = mid(ask, 16)
    else if ask = "local"
        signInElsewhere("")
    else
        m.sheetIsOwn = true
        onSheetChosen(event)
        m.signOutFromMenu = false     ' asked from Settings: Back returns to its row there
    end if
end sub

sub onRailLeft()
    if m.screen <> invalid then m.screen.active = true
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    if key = "left" and m.screen <> invalid and m.rail.visible
        ' Left from a page's leftmost element opens the rail.
        m.rail.active = true
        return true
    end if
    if key = "back" and m.screens.getChildCount() > 1
        pop()
        return true
    end if
    ' Back from Watch Together (its lobby, a room or the ended page) returns to its opener: the profile
    ' menu, on Watch Together. The page's own sheets and dialogs answer Back first.
    if key = "back" and m.screen <> invalid and m.screen.subtype() = "TogetherScreen"
        showHome()
        openProfileMenu("together")
        return true
    end if
    ' Back at the top of any other rail page goes to Home's opening state; Back at Home's opening
    ' state asks before leaving the app (Roku Channel Store cert).
    if key = "back" and m.screen <> invalid and m.entered = true and m.rail.visible
        if m.rail.current <> "home"
            showHome()
            return true
        else if m.screen.subtype() = "HomeScreen"
            askExit()
            return true
        end if
    end if
    ' Back from Who's watching while someone is signed in with a profile goes to Home too
    if key = "back" and m.screen <> invalid and m.entered = true and m.screen.subtype() = "ProfilesScreen"
        showHome()
        return true
    end if
    ' Back from the front door while another server was being added: back to the server in use
    if key = "back" and m.switching = true and m.screen <> invalid and m.screen.subtype() = "SignInScreen"
        m.switching = false
        enter()
        return true
    end if
    ' Up from a page's top reaches the now-playing card, which opens in place
    if key = "up" and m.top.findNode("nowPlaying").visible
        m.cardFrom = focusedLeaf()      ' where focus goes back to when the card folds away
        m.top.findNode("nowPlaying").active = true
        return true
    end if
    return false
end function
