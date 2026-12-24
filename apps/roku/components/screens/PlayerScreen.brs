' Focus in the player: with the controls hidden the picture holds it, and any key raises the
' controls with focus on Play/Pause. One row of buttons; Up goes to the seek bar; Back hides the
' controls, and Back again leaves the player.
sub init()
    c = colours()
    m.focusStop = m.top.findNode("undoStop")
    m.video = m.top.findNode("video")
    m.controls = m.top.findNode("controls")
    m.notice = m.top.findNode("notice")
    m.buttons = m.top.findNode("buttons")
    m.ring = m.top.findNode("ring")
    m.knob = m.top.findNode("knob")
    m.knobRing = m.top.findNode("knobRing")
    m.played = m.top.findNode("played")
    m.ahead = m.top.findNode("ahead")
    m.was = m.top.findNode("was")
    m.track = m.top.findNode("track")
    m.at = m.top.findNode("at")
    m.left = m.top.findNode("left")
    m.clockLabel = m.top.findNode("clock")
    m.ends = m.top.findNode("ends")
    m.hintsNode = m.top.findNode("hints")
    m.flab = m.top.findNode("flab")
    m.pillRing = m.top.findNode("pillRing")
    m.hide = m.top.findNode("hide")
    m.report = m.top.findNode("report")
    m.tick = m.top.findNode("tick")
    m.settle = m.top.findNode("settle")
    m.again = m.top.findNode("again")
    setType(m.top.findNode("title"), "title", c.text)
    setType(m.top.findNode("code"), "meta", c.textSecondary)
    setType(m.top.findNode("sub"), "metaStrong", c.text)
    setType(m.clockLabel, "heading", c.text)
    setType(m.ends, "meta", c.textSecondary)
    setType(m.at, "metaStrong", c.text)
    setType(m.left, "metaStrong", c.textSecondary)
    setType(m.top.findNode("flabText"), "nav", c.text)
    m.video.observeField("state", "onVideoState")
    m.video.observeField("position", "onPosition")
    m.hide.observeField("fire", "lower")
    m.report.observeField("fire", "sendProgress")
    m.tick.observeField("fire", "paint")
    m.settle.observeField("fire", "applySeek")
    m.again.observeField("fire", "start")
    m.retry = m.top.findNode("retry")
    m.retry.observeField("fire", "reload")
    m.stall = m.top.findNode("stall")
    if m.stall <> invalid then m.stall.observeField("fire", "onBufferStall")
    m.stallArmed = false
    m.wait = m.top.findNode("wait")
    m.top.findNode("spinner").scaleRotateCenter = [32, 32]
    setType(m.top.findNode("waitTitle"), "heading", c.text)
    setType(m.top.findNode("waitText"), "body", c.textSecondary)
    m.tries = 0          ' reloads since the picture last ran
    m.hasPlayed = false  ' true once the current presentation has entered playing state
    m.capsSyncedThisStart = false
    m.priorCaptionMode = invalid
    m.captionModeOverridden = false
    capturePriorCaptionMode()
    m.last = 0           ' the last place the picture was seen at, in seconds
    m.loadedAt = 0       ' where the stream now playing was started from
    m.seekTarget = -1.0  ' target position in seconds while a seek or playStart is settling
    m.seekFrom = 0.0     ' video position when the seek started
    m.seekInFlight = false
    m.seekSettleUntil = 0
    m.atEof = false
    m.changeInFlight = false
    m.stoppedForChange = false
    m.notice.observeField("pressed", "onNotice")
    m.session = invalid
    m.options = invalid  ' the title's versions, tracks and qualities (playback-options)
    m.pending = -1       ' where a scrub will land, in seconds; -1 when none
    m.scrub = false      ' true while a scrub waits for OK (held, or moved while paused)
    m.duration = 0
    m.ended = false
    m.failed = false     ' the Playback failed page is up
    m.startAsked = false ' this player has begun a play (onActive begins only the first)
    m.handoffApplied = false
    m.handoffRequestId = ""
    m.fetchingEndedId = invalid
    m.sheetOpen = false  ' a side sheet is open over the picture: keep m.controls hidden
    m.restarts = 0       ' consecutive 404 session restarts since playback last ran
    m.clock = createObject("roTimespan")
    m.playedMs = 0       ' time this session has spent playing, before the stretch running now
    m.clockRunning = false
    m.prompt = m.top.findNode("prompt")
    m.prompt.observeField("pressed", "onPrompt")
    m.dismissed = {}     ' segments skipped or put away, by marker id
    m.promptKey = ""
    m.upNext = m.top.findNode("upNext")
    m.unRow = m.top.findNode("unRow")
    m.unRow.observeField("pressed", "onPrompt")
    m.finished = m.top.findNode("finished")
    m.finRow = m.top.findNode("finRow")
    m.finRow.observeField("pressed", "onFinished")
    setType(m.top.findNode("unLabel"), "groupLabel", c.accentStrong)
    setType(m.top.findNode("unTitle"), "upNextTitle", c.text)
    setType(m.top.findNode("unSub"), "factLabel", c.textSecondary)
    setType(m.top.findNode("unWhen"), "tag", c.textTertiary)
    setType(m.top.findNode("unWhenTime"), "groupLabel", c.text)
    m.top.findNode("unTrack").color = c.barTrack
    m.top.findNode("unBar").color = c.white
    setType(m.top.findNode("finLabel"), "eyebrow", c.accentStrong)
    setType(m.top.findNode("finTitle"), "finishedTitle", c.text)
    m.top.findNode("finTitle").lineSpacing = -40     ' two lines set close, as the frame draws them, ending above the year line
    setType(m.top.findNode("finMeta"), "metaStrong", c.textSecondary)
    m.queue = invalid    ' this play's queue (source/Queue.brs), once the server has made it
    m.queueAsked = false
    m.next = invalid     ' the entry after this one, when there is one
    m.undo = m.top.findNode("undo")
    m.undoRow = m.top.findNode("undoRow")
    m.undoRow.observeField("pressed", "onUndo")
    m.top.findNode("undoRun").observeField("state", "onUndoRun")
    setType(m.top.findNode("undoText"), "bodyStrong", c.text)
    m.top.findNode("count").observeField("fire", "onCount")
    m.top.findNode("sleep").observeField("fire", "onSleep")
    m.top.findNode("unattended").observeField("fire", "onUnattended")
    m.sleepMinutes = 0
    m.prefs = invalid    ' the profile's playback settings, once read
    m.cardMode = ""      ' what the Up next card is showing, or "" when it is away
    m.live = false       ' a channel is playing (Live TV)
    m.liveWindow = false ' its stream is a playlist with a window to go back in
    m.counting = false   ' the card is counting down to the next title
    m.backSeconds = 10
    m.forwardSeconds = 30
    ' every fixed line of the overlay and of what sits over the picture comes from the player's frame
    f = frames().player
    m.f = f
    m.top.findNode("title").translation = [f.left, f.top]
    m.top.findNode("title").width = 1300
    m.top.findNode("code").translation = [f.left, f.top + 54]
    m.top.findNode("sub").translation = [f.left, f.top + 54]
    m.top.findNode("times").translation = [f.left, f.top + 90]
    m.top.findNode("times").width = 1300
    m.clockLabel.translation = [f.right - 500, f.top]
    m.ends.translation = [f.right - 500, f.top + 44]
    m.track.width = f.right - f.left
    m.track.color = c.barTrack
    m.ahead.color = c.barAhead
    m.played.color = c.accentStrong
    m.was.color = c.barTick
    m.top.findNode("edge").color = c.danger
    m.top.findNode("liveDot").blendColor = c.danger
    m.at.translation = [f.left, f.timeY]
    m.left.translation = [f.right - 500, f.timeY]
    m.buttons.translation = [0, f.buttonsY]
    m.hintsNode.translation = [f.left, f.buttonsY + 26]
    m.top.findNode("flabPlate").blendColor = c.labelPlate
    m.top.findNode("spinner").translation = [960 - 32, f.waitY]
    m.top.findNode("spinner").blendColor = c.focus
    m.top.findNode("waitTitle").translation = [260, f.waitY + 96]
    m.top.findNode("waitText").translation = [260, f.waitY + 142]
    ' Playback failed sits under the title row, at the player's left line
    m.notice.translation = [f.left - frames().gutter, f.noticeDrop]
    m.top.findNode("undoPlate").blendColor = c.promptPlate
    m.top.findNode("undoTick").blendColor = c.accentStrong
    m.top.findNode("undoTrack").color = c.glass
    m.top.findNode("undoLeft").color = c.accentStrong
    m.top.findNode("unPlate").blendColor = c.promptPlate
    m.top.findNode("unBack").color = c.raised
    m.top.findNode("unStill").blendColor = c.stillDim
    m.top.findNode("finLabel").translation = [f.left, f.finished.top]
    m.top.findNode("finTitle").translation = [f.left, f.finished.titleY]
    m.top.findNode("finMeta").translation = [f.left, f.finished.metaY]
    m.finRow.translation = [f.left, f.finished.buttonsY]
    m.finStars = m.top.findNode("finStars")
    m.finStars.translation = [f.left, f.finished.rateY]
    m.finStars.observeField("pressed", "onRate")
    m.finRelated = m.top.findNode("finRelated")
    m.finRelated.slotX = f.left
    m.finRelated.translation = [0, f.finished.rowY]
    m.finRelated.observeField("selectedIndex", "onFinishedRelated")
    m.group = invalid    ' the Watch Together group while this play follows it
    m.top.findNode("pillPlate").blendColor = c.pillPlate
    setType(m.top.findNode("pillName"), "cardTitle", c.text)
    setType(m.top.findNode("pillState"), "tag", c.healthy)
    ' live: Record and More at the top right, the guide beside the picture, captions the stream carries
    m.tools = m.top.findNode("tools")
    m.toolSpecs = []     ' [{kind, node, focusable}], left to right; m.focus -2 is this row
    m.toolFocus = 0
    m.miniGuide = m.top.findNode("miniGuide")
    m.miniGuide.observeField("chosen", "onMiniGuide")
    m.miniGuide.observeField("dismissed", "closeMiniGuide")
    m.confirm = m.top.findNode("confirm")
    m.confirm.observeField("chosen", "onLiveConfirm")
    m.liveCaptions = false
    m.captionsOn = false
    m.video.observeField("availableSubtitleTracks", "onLiveTracks")
    m.scrubBox = m.top.findNode("scrubBox")
    m.scrubPlate = m.top.findNode("scrubPlate")
    m.scrubBack = m.top.findNode("scrubBack")
    m.scrubClip = m.top.findNode("scrubClip")
    m.scrubSheet = m.top.findNode("scrubSheet")
    m.scrubTime = m.top.findNode("scrubTime")
    m.scrubBorder = m.top.findNode("scrubBorder")
    if m.scrubPlate <> invalid then m.scrubPlate.blendColor = c.promptPlate
    if m.scrubBack <> invalid then m.scrubBack.color = c.ink
    if m.scrubBorder <> invalid then m.scrubBorder.blendColor = c.coverRule
    if m.scrubTime <> invalid then setType(m.scrubTime, "metaStrong", c.text)
    if m.scrubSheet <> invalid then m.scrubSheet.observeField("loadStatus", "onScrubSheetStatus")
    m.trickplay = invalid
    m.trickplayKey = ""
    m.scrubReady = false
    m.scrubCommitted = false
    m.scrubCachedIndex = -1
    m.scrubCachedFile = ""
    m.scrubFetchingIndex = -1
    m.scrubFailedSheets = {}
    m.scrubFileCounter = 0
    m.scrubPrefix = left(createObject("roDeviceInfo").getRandomUUID(), 8)
    m.scrubMaxW = f.scrubWidth
    m.scrubMaxH = f.scrubHeight
    m.scrubPad = f.scrubPad
    m.scrubFooter = f.scrubFooter
    m.scrubGap = f.scrubGap
    m.scrubDisplayW = f.scrubWidth
    m.scrubDisplayH = f.scrubHeight
    m.scrubCardW = f.scrubWidth + f.scrubPad * 2
    m.scrubCardH = f.scrubPad + f.scrubHeight + f.scrubFooter
    makeButtons(false, false)
    makeHints()
    ' whatever shows or hides what captions must keep clear of moves them with it
    m.captionsKey = ""
    m.controls.observeField("visible", "placeCaptions")
    m.upNext.observeField("visible", "placeCaptions")
    if m.scrubBox <> invalid then m.scrubBox.observeField("visible", "placeCaptions")
end sub

' The button row, 88 px tall: the transport centred on the screen (Play/Pause in the middle), and
' Subtitles, Audio and Quality at the right end, each the label over what is chosen now.
' m.row holds them left to right; m.focus is an index into it, or -1 for the seek bar.
sub makeButtons(hasPrevious as boolean, hasNext as boolean)
    m.buttons.removeChildrenIndex(m.buttons.getChildCount(), 0)
    m.row = []
    ' the skip arrows carry the profile's own amounts
    specs = [{kind: "back", icon: "skip-back-44", size: 64, seconds: m.backSeconds.toStr()}, {kind: "play", icon: "pause-40", size: 88}, {kind: "forward", icon: "skip-forward-44", size: 64, seconds: m.forwardSeconds.toStr()}]
    ' a channel sent as its own stream has no window to move in: no skip arrows
    if m.live = true and m.liveWindow <> true then specs = [{kind: "play", icon: "pause-40", size: 88}]
    ' Previous and Next flank the transport when the queue has something that way
    if hasPrevious then specs.unshift({kind: "previous", icon: "previous-32", size: 64})
    if hasNext then specs.push({kind: "next", icon: "next-32", size: 64})
    ' live: channel down and up flank the transport, each with the number it goes to
    if m.live = true
        down = neighbour(-1)
        up = neighbour(1)
        if down <> invalid then specs.unshift({kind: "chdown", icon: "chevronDown-20", size: 64, channel: down.channel.number})
        if up <> invalid then specs.push({kind: "chup", icon: "chevronUp-20", size: 64, channel: up.channel.number})
    end if
    ' an episode played from its show has Episodes at the left end of the row (tv-player frame 1);
    ' a channel tuned from the guide has Guide there (frame 11), which opens the guide beside the picture
    slot = invalid
    if m.top.item <> invalid and m.top.item.kind = "episode" and m.queue <> invalid and m.queue.current <> invalid then slot = {kind: "episodes", icon: "collection", text: "Episodes"}
    if m.live = true and m.lineup <> invalid and m.lineup.count() > 1 then slot = {kind: "guide", icon: "list", text: "Guide"}
    if slot <> invalid
        plate = m.buttons.createChild("Poster")
        plate.uri = "pkg:/images/round-14.9.png"
        plate.height = 64
        plate.translation = [m.f.left, 12]
        icon = m.buttons.createChild("Poster")
        icon.uri = "pkg:/images/i-" + slot.icon + "-28.png"
        icon.width = 28
        icon.height = 28
        icon.translation = [m.f.left + 22, 30]
        label = m.buttons.createChild("Label")
        label.text = slot.text
        label.height = 64
        label.vertAlign = "center"
        label.translation = [m.f.left + 64, 12]
        setType(label, "button")
        plate.width = 64 + label.boundingRect().width + 26
        m.row.push({kind: slot.kind, plate: plate, icon: icon, label: label, x: m.f.left, width: plate.width})
    end if
    m.firstTransport = m.row.count()
    ' Play/Pause stays in the middle of the screen whatever flanks it
    gap = 22
    x = 960 - 44
    for each spec in specs
        if spec.kind = "play" then exit for
        x = x - spec.size - gap
    end for
    for each spec in specs
        plate = m.buttons.createChild("Poster")
        plate.uri = "pkg:/images/disc.png"
        plate.width = spec.size
        plate.height = spec.size
        plate.translation = [x, (88 - spec.size) / 2]
        iconSize = 36
        if spec.kind = "play" then iconSize = 40
        if spec.kind = "previous" or spec.kind = "next" then iconSize = 32
        if spec.channel <> invalid then iconSize = 20
        icon = m.buttons.createChild("Poster")
        icon.uri = "pkg:/images/i-" + spec.icon + ".png"
        icon.width = iconSize
        icon.height = iconSize
        icon.translation = [x + (spec.size - iconSize) / 2, (88 - iconSize) / 2]
        if spec.kind = "chdown" then icon.translation = [x + 22, 50]
        if spec.kind = "chup" then icon.translation = [x + 22, 18]
        number = invalid
        if spec.channel <> invalid
            number = m.buttons.createChild("Label")
            number.text = spec.channel
            number.width = spec.size
            number.horizAlign = "center"
            number.translation = [x, 26]
            if spec.kind = "chup" then number.translation = [x, 36]
            setType(number, "keycap")
        else if spec.seconds <> invalid
            ' how far the arrow skips, drawn inside it, a little below the middle
            number = m.buttons.createChild("Label")
            number.text = spec.seconds
            number.width = spec.size
            number.height = spec.size
            number.horizAlign = "center"
            number.vertAlign = "center"
            number.translation = [x, (88 - spec.size) / 2 + 3]
            setType(number, "skipSeconds")
        end if
        if spec.kind = "play" then m.playIndex = m.row.count()
        m.row.push({kind: spec.kind, plate: plate, icon: icon, number: number, x: x, size: spec.size})
        x = x + spec.size + gap
    end for
    m.firstPill = m.row.count()
    ' live has no subtitle, audio or quality choices the server can change; Captions shows when the
    ' channel's stream carries them (Roku reads them from the stream itself)
    names = ["Subtitles", "Audio", "Quality"]
    if m.live = true then names = []
    if m.live = true and m.liveCaptions then names = ["Captions"]
    for each name in names
        plate = m.buttons.createChild("Poster")
        plate.uri = "pkg:/images/round-14.9.png"
        plate.height = 64
        head = m.buttons.createChild("Label")
        head.text = name
        setType(head, "groupLabel")
        value = m.buttons.createChild("Label")
        setType(value, "tag")
        m.row.push({kind: "pill", name: name, plate: plate, head: head, value: value, x: 0, width: 0})
    end for
    m.pillValues = ""
    m.focus = m.playIndex
end sub

' Lays the three labelled buttons out from the right edge, each as wide as its words (a long
' value ends in an ellipsis; Quality's never does).
sub placePills(values as object)
    key = values.join("|")
    if key = m.pillValues then return
    m.pillValues = key
    right = m.f.right
    for i = m.row.count() - 1 - m.firstPill to 0 step -1
        pill = m.row[m.firstPill + i]
        pill.value.text = values[i]
        pill.value.width = 0
        inner = pill.head.boundingRect().width
        valueWidth = pill.value.boundingRect().width
        most = 164
        if m.row[m.firstPill + i].name = "Quality" then most = 400
        if valueWidth > most then valueWidth = most
        if valueWidth > inner then inner = valueWidth
        pill.value.width = valueWidth
        width = inner + 36
        if width < 92 then width = 92
        x = right - width
        pill.plate.width = width
        pill.plate.translation = [x, 12]
        pill.head.translation = [x + 18, 18]
        pill.value.translation = [x + 18, 43]
        pill.x = x
        pill.width = width
        right = x - 14
    end for
end sub

' The key hints that stand in the button row while a scrub waits for OK (tv-player frame 2).
sub makeHints()
    c = colours()
    hints = m.top.findNode("hints")
    m.hints = []
    for each key in ["< >", "Hold", "OK", "Back"]
        cap = hints.createChild("Poster")
        cap.uri = "pkg:/images/line-10.9.png"
        cap.blendColor = c.lineStrong
        cap.height = 36
        capText = hints.createChild("Label")
        capText.text = key
        capText.height = 36
        capText.vertAlign = "center"
        setType(capText, "keycap", c.text)
        words = hints.createChild("Label")
        words.height = 36
        words.vertAlign = "center"
        setType(words, "meta", c.textSecondary)
        m.hints.push({cap: cap, capText: capText, words: words})
    end for
    m.hints[0].words.text = "Move"
    m.hints[1].words.text = "Faster"
end sub

sub placeHints(target as float, from as float)
    m.hints[2].words.text = "Play from " + clockText(target)
    m.hints[3].words.text = "Return to " + clockText(from)
    x = 0
    for each hint in m.hints
        w = hint.capText.boundingRect().width + 20
        hint.cap.width = w
        hint.cap.translation = [x, 0]
        hint.capText.translation = [x + 10, 0]
        hint.words.translation = [x + w + 12, 0]
        x = x + w + 12 + hint.words.boundingRect().width + 40
    end for
end sub

' Gives focus to the player itself through its focusable stand-in: on Roku a parent already in the
' focus chain cannot pull focus back from a focused child (MiniGuide, Confirm, PageState, ButtonRow)
' with m.top.setFocus(true).
sub takeFocus()
    stopNode = m.focusStop
    if stopNode = invalid and m.top <> invalid and (type(m.top) = "roSGNode" or type(m.top) = "Node")
        stopNode = m.top.findNode("undoStop")
        m.focusStop = stopNode
    end if
    if stopNode <> invalid
        stopNode.setFocus(true)
        return
    end if
    if m.top <> invalid then m.top.setFocus(true)
end sub

function hasPlayerFocus() as boolean
    if m.focusStop <> invalid then return m.focusStop.hasFocus()
    if m.top <> invalid then return m.top.hasFocus()
    return false
end function

' True when `node` (or any descendant) currently holds SceneGraph focus.
function nodeInFocusChain(node as dynamic) as boolean
    if node = invalid then return false
    t = type(node)
    if t = "roSGNode" or t = "Node" then return node.isInFocusChain()
    if node.isInFocusChain <> invalid then return node.isInFocusChain()
    if node.hasFocus <> invalid then return node.hasFocus()
    return false
end function

function playerInFocusChain() as boolean
    return nodeInFocusChain(m.top)
end function

' True when the HUD overlay itself owns SceneGraph focus (no modal child or prompt holds focus).
function hudHasFocus() as boolean
    if m.failed = true or m.ended = true or m.sheetOpen = true then return false
    if m.miniGuide <> invalid and m.miniGuide.visible then return false
    if m.confirm <> invalid and m.confirm.visible then return false
    if m.notice <> invalid and m.notice.visible then return false
    if m.finished <> invalid and m.finished.visible then return false
    if nodeInFocusChain(m.prompt) or nodeInFocusChain(m.unRow) or nodeInFocusChain(m.undoRow) then return false
    return hasPlayerFocus()
end function

' Clears active flags on transient prompt rows when HUD controls or another overlay take focus.
sub deactivatePrompts()
    if m.prompt <> invalid then m.prompt.active = false
    if m.unRow <> invalid then m.unRow.active = false
    if m.undoRow <> invalid then m.undoRow.active = false
end sub

' Hands focus back to the player (HUD controls when visible, focusStop otherwise) after a prompt
' that held focus is hidden, without stealing focus from an open Sheet or modal overlay.
sub restorePlayerFocus(hadFocus as boolean)
    if not hadFocus then return
    if m.sheetOpen = true or m.ended = true or m.failed = true then return
    if m.finished <> invalid and m.finished.visible then return
    if m.notice <> invalid and m.notice.visible then return
    if m.miniGuide <> invalid and m.miniGuide.visible then return
    if m.confirm <> invalid and m.confirm.visible then return
    takeFocus()
    if m.controls <> invalid and m.controls.visible then paint()
end sub

' Hides the Skip prompt and restores focus cleanly if the prompt held focus.
sub hidePrompt()
    if m.prompt = invalid then return
    hadFocus = nodeInFocusChain(m.prompt)
    m.prompt.visible = false
    m.prompt.active = false
    restorePlayerFocus(hadFocus)
end sub

' Hides the Auto-skip Undo toast and restores focus cleanly if the Undo row held focus.
sub hideUndo(refocusPrompt = false as boolean)
    if m.undo = invalid then return
    hadFocus = nodeInFocusChain(m.undoRow)
    if m.top <> invalid
        anim = m.top.findNode("undoRun")
        if anim <> invalid then anim.control = "stop"
    end if
    m.undo.visible = false
    if m.undoRow <> invalid then m.undoRow.active = false
    restorePlayerFocus(hadFocus)
    if refocusPrompt and hadFocus and (m.controls = invalid or not m.controls.visible) then focusPrompt()
end sub

sub onActive()
    if not m.top.active then return
    if m.confirm <> invalid and m.confirm.visible and nodeInFocusChain(m.confirm) then return
    takeFocus()
    if m.finished <> invalid and m.finished.visible
        if m.finStars <> invalid then m.finStars.active = false
        if m.finRelated <> invalid then m.finRelated.active = false
        if m.finRow <> invalid then m.finRow.active = true
    else if m.notice <> invalid and m.notice.visible
        m.notice.active = true
    else if m.miniGuide <> invalid and m.miniGuide.visible
        m.miniGuide.active = true
    else if m.controls <> invalid and m.controls.visible
        deactivatePrompts()
        paint()
    else
        focusPrompt()
    end if
    ' The first time the player is shown is what starts the play. Focus coming back from a sheet or a
    ' question never does: a start may be on its way, or the session may have been stopped for good.
    if m.startAsked <> true and m.session = invalid and not m.ended and m.failed <> true then start()
end sub

' Open a side sheet over the video with player chrome hidden.
sub openSheet(model as object)
    m.sheetOpen = true
    m.hide.control = "stop"
    m.controls.visible = false
    hideTrickplay(false)
    deactivatePrompts()
    m.top.menu = model
end sub

sub onMenuClosed()
    m.sheetOpen = false
    if not m.ended and not m.failed and not m.finished.visible then raise()
end sub

' The options panel goes when the title ends under it: what comes next takes the screen.
sub closeOptions()
    m.sheetOpen = false
    m.top.menu = {close: true}
end sub

sub releasePlayerResources()
    if m.holdTimer <> invalid then stopHold()
    for each id in ["undoRun", "spin"]
        anim = m.top.findNode(id)
        if anim <> invalid then anim.control = "stop"
    end for
    unStill = m.top.findNode("unStill")
    if unStill <> invalid and unStill.uri <> "" then unStill.uri = ""
    finBack = m.top.findNode("finBack")
    if finBack <> invalid and finBack.art <> "" then finBack.art = ""
    resetTrickplay()
    if m.finRelated <> invalid then m.finRelated.cards = invalid
    if m.video <> invalid then m.video.content = invalid
end sub

' Clean immediate teardown when MainScene replaces the player (e.g. incoming roInput deep link).
sub onCloseNow()
    if m.ended then return
    m.ended = true
    nextSeq("start")
    nextSeq("caps")
    nextSeq("queue")
    nextSeq("queueCreate")
    nextSeq("groupItem")
    m.sheetOpen = false
    if m.miniGuide <> invalid
        m.miniGuide.visible = false
        m.miniGuide.active = false
    end if
    if m.confirm <> invalid then m.confirm.visible = false
    if m.notice <> invalid
        m.notice.visible = false
        m.notice.active = false
    end if
    if m.prompt <> invalid
        m.prompt.visible = false
        m.prompt.active = false
    end if
    if m.upNext <> invalid then m.upNext.visible = false
    if m.unRow <> invalid then m.unRow.active = false
    if m.undo <> invalid then m.undo.visible = false
    if m.undoRow <> invalid then m.undoRow.active = false
    if m.finished <> invalid then m.finished.visible = false
    if m.finRow <> invalid then m.finRow.active = false
    if m.finStars <> invalid then m.finStars.active = false
    if m.finRelated <> invalid then m.finRelated.active = false
    for each timer in [m.report, m.tick, m.hide, m.settle, m.again, m.retry, m.stall, m.top.findNode("count"), m.top.findNode("sleep"), m.top.findNode("follow"), m.top.findNode("unattended")]
        if timer <> invalid then timer.control = "stop"
    end for
    m.stallArmed = false
    busy(invalid)
    if m.group <> invalid
        m.group.report = {state: "paused", positionMs: m.last * 1000}
        stopFollowing()
    end if
    stopSession()
    restoreCaptionMode()
    m.video.control = "stop"
    releasePlayerResources()
    m.fetchingEndedId = invalid
    m.session = invalid
    publishPlaybackState("ended", false)
end sub

sub publishPlaybackState(state as string, failed = false as boolean)
    if m.top = invalid then return
    sid = ""
    if m.session <> invalid and m.session.id <> invalid then sid = m.session.id
    iid = ""
    if m.top.item <> invalid and m.top.item.id <> invalid then iid = m.top.item.id
    reqId = ""
    if m.handoffRequestId <> invalid then reqId = m.handoffRequestId
    m.top.playbackState = {sessionId: sid, itemId: iid, state: state, failed: failed, requestId: reqId}
end sub

function nextSeq(name as string) as integer
    if m._seq = invalid then m._seq = {}
    n = 0
    if m._seq[name] <> invalid then n = m._seq[name]
    n = n + 1
    m._seq[name] = n
    return n
end function

function curSeq(name as string) as integer
    if m._seq = invalid or m._seq[name] = invalid then return 0
    return m._seq[name]
end function

function eventCtx(event as object) as dynamic
    if event = invalid then return invalid
    node = invalid
    if type(event) = "roSGNodeEvent"
        node = event.getRoSGNode()
    else if type(event) = "roAssociativeArray" and event.getRoSGNode <> invalid
        node = event.getRoSGNode()
    end if
    if node = invalid then return invalid
    return node.ctx
end function

' --- the session with the server -----------------------------------------------------------

sub start()
    m.startAsked = true
    if m.top.item.kind = "channel"
        startLive()
        return
    end if
    item = m.top.item
    title = item.title
    sub_ = ""
    if item.kind = "episode"
        if item.rootTitle <> invalid then title = item.rootTitle
        sub_ = item.title
    end if
    m.top.findNode("title").text = title
    ' the episode line: the code never shortens, the episode's name ends in an ellipsis
    code = m.top.findNode("code")
    code.text = episodeCode(item)
    name = m.top.findNode("sub")
    name.text = sub_
    if code.text <> ""
        x = m.f.left + code.boundingRect().width + 16
        name.translation = [x, m.f.top + 54]
        name.width = m.f.left + 1300 - x
    else
        name.width = 1300
    end if
    m.top.findNode("waitTitle").text = title
    busy("Getting ready…")
    if m.top.together and m.group = invalid and (m.global.together.phase = "live" or m.global.together.phase = "reconnecting") then startTogether()
    if m.group <> invalid
        ' the group's queue is the queue: the play starts where the group is
        entry = roomEntry(m.group.room)
        if m.followed = invalid
            if entry = invalid then return
            if entry.itemId <> item.id
                ' Watch with group asked for this title: wait until the group is on it
                ask = m.group.ask
                if ask <> invalid and ask.do = "watch" and ask.itemId = item.id then return
                ' the group moved on between Open player and now: play what it is on
                switchTo(entry)
                return
            end if
            m.followed = entry.entryId
            m.switchingEntryId = invalid
        end if
        m.queueAsked = true
        room = m.group.room
        m.resumeAt = int(groupPlaceMs(room.clock, (UpTime(0) - room.receivedAt) * 1000))
    end if
    handoff = invalid
    if m.handoffApplied <> true and m.top <> invalid and m.top.handoff <> invalid and type(m.top.handoff) = "roAssociativeArray"
        handoff = m.top.handoff
        if handoff.requestId <> invalid and handoff.requestId <> "" then m.handoffRequestId = handoff.requestId
    end if
    if not m.queueAsked
        ' every play is a queue on the server, so what comes next is known
        m.queueAsked = true
        body = m.top.queue
        if (body = invalid or body.source = invalid) and handoff <> invalid and handoff.queueId <> invalid and handoff.queueId <> ""
            body = {source: {queue: handoff.queueId}}
        end if
        if body = invalid or body.source = invalid then body = queueBody(item)
        api("POST", "/v1/queues", body, "onQueue", {seq: nextSeq("queueCreate")})
        return
    end if
    ' a queued play names its entry; the server knows the title from it
    if ensureCapabilitiesBeforePlay(false) then return
    body = {itemId: item.id}
    if m.queue <> invalid and m.queue.current <> invalid then body = {queue: {queueId: m.queue.id, entryId: m.queue.current.entryId}}
    if m.top.startOver then body.startPositionMs = 0
    if m.resumeAt <> invalid then body.startPositionMs = m.resumeAt
    if handoff <> invalid
        if handoff.positionMs <> invalid and handoff.positionMs >= 0 and m.resumeAt = invalid and m.top.startOver <> true
            body.startPositionMs = handoff.positionMs
        end if
        if handoff.audioTrackId <> invalid and handoff.audioTrackId <> ""
            body.audio = {trackId: handoff.audioTrackId}
        end if
        if handoff.hasSubtitlePick = true
            if handoff.subtitleTrackId = invalid or handoff.subtitleTrackId = ""
                body.subtitles = {trackId: invalid}
            else
                body.subtitles = {trackId: handoff.subtitleTrackId}
            end if
        end if
        if handoff.requestId <> invalid and handoff.requestId <> ""
            body.requestId = handoff.requestId
        end if
    end if
    ' a title page's Play a different version names the file to play, this once
    if item.versionId <> invalid then body.versionId = item.versionId
    ' one start is one request however often it is asked again while the stream gets ready (202)
    if m.startKey = invalid then m.startKey = createObject("roDeviceInfo").getRandomUUID()
    api("POST", "/v1/playback/sessions", body, "onSession", {seq: nextSeq("start"), key: m.startKey}, false, m.startKey)
    if m.options = invalid then api("GET", "/v1/items/" + item.id + "/playback-options", invalid, "onOptions", {itemId: item.id, seq: nextSeq("options")})
    if m.prefs = invalid then api("GET", "/v1/preferences?deviceClass=television", invalid, "onPrefs")
end sub

sub onOptions(event as object)
    ctx = eventCtx(event)
    if m.ended then return
    if ctx <> invalid and ctx.seq <> invalid and ctx.seq <> curSeq("options") then return
    if ctx <> invalid and ctx.itemId <> invalid and (m.top = invalid or m.top.item = invalid or ctx.itemId <> m.top.item.id) then return
    result = event.getData()
    if result.ok then m.options = result.data
    if m.presentation <> invalid and m.live <> true then drawSubtitle(m.presentation, false)
    paint()
end sub

' --- Subtitles, Audio, Quality --------------------------------------------------------------

function languageName(code as dynamic) as string
    if code = invalid or code = "" or code = "und" or code = "mul" then return ""
    names = {en: "English", eng: "English", fr: "French", fre: "French", fra: "French", es: "Spanish", spa: "Spanish", de: "German", ger: "German", deu: "German", it: "Italian", ita: "Italian", pt: "Portuguese", por: "Portuguese", ja: "Japanese", jpn: "Japanese", ko: "Korean", kor: "Korean", zh: "Chinese", chi: "Chinese", zho: "Chinese", nl: "Dutch", nld: "Dutch", dut: "Dutch", sv: "Swedish", swe: "Swedish", da: "Danish", dan: "Danish", no: "Norwegian", nor: "Norwegian", fi: "Finnish", fin: "Finnish", pl: "Polish", pol: "Polish", ru: "Russian", rus: "Russian", ar: "Arabic", ara: "Arabic", hi: "Hindi", hin: "Hindi", tr: "Turkish", tur: "Turkish"}
    if names[lcase(code)] <> invalid then return names[lcase(code)]
    return ucase(code)
end function

function currentVersion() as dynamic
    if m.options = invalid or m.session = invalid then return invalid
    for each version in m.options.versions
        if version.id = m.session.versionId then return version
    end for
    if m.options.versions.count() > 0 then return m.options.versions[0]
    return invalid
end function

' A track's name: the language, or the track's own title for a commentary or a
' track with no language, then SDH or forced in brackets. The format goes on the line under it.
function trackName(track as object, number as integer) as string
    text = languageName(track.language)
    if track.title <> invalid and track.title <> "" and (text = "" or track.commentary = true) then text = track.title
    if text = "" then text = "Track " + number.toStr()
    if track.sdh = true then text = text + " (SDH)"
    if track.forced = true then text = text + " (forced)"
    return text
end function

function audioDetail(track as object) as string
    text = formatName(track.codec)
    channels = ""
    if track.channels <> invalid
        if track.channels = 1 then channels = "mono" else if track.channels = 2 then channels = "stereo" else if track.channels = 6 then channels = "5.1" else if track.channels = 8 then channels = "7.1" else channels = track.channels.toStr() + " channels"
    end if
    if text <> "" and channels <> "" then return text + ", " + channels
    return text + channels
end function

' "4 Mbps", "1.5 Mbps", "500 kbps"
function bitrateText(kbps as integer) as string
    if kbps < 1000 then return kbps.toStr() + " kbps"
    tenths = int(kbps / 100 + 0.5)
    if tenths mod 10 = 0 then return int(tenths / 10).toStr() + " Mbps"
    return int(tenths / 10).toStr() + "." + (tenths mod 10).toStr() + " Mbps"
end function

function qualityLabel(q as object) as string
    if q.mode = "original" then return "Original"
    if q.mode = "automatic" then return "Automatic"
    ' the server's own name for a step ("720p-high" reads "720p high"): two steps can share a height
    if q.id <> invalid then return q.id.replace("-", " ")
    return ""
end function

' What each of the three says now: [subtitles, audio, quality].
function currentChoices() as object
    if m.live = true
        if m.captionsOn then return ["On"]
        return ["Off"]
    end if
    out = ["Off", "", ""]
    p = m.presentation
    version = currentVersion()
    if p = invalid or version = invalid then return out
    for i = 0 to version.subtitles.count() - 1
        if p.subtitle <> invalid and version.subtitles[i].id = p.subtitle.trackId then out[0] = trackName(version.subtitles[i], i + 1)
    end for
    for i = 0 to version.audio.count() - 1
        if p.audioTrackId <> invalid and version.audio[i].id = p.audioTrackId then out[1] = trackName(version.audio[i], i + 1)
    end for
    if p.quality <> invalid then out[2] = qualityLabel(p.quality)
    return out
end function

' The one options panel (tv-player frame 4): Subtitles, Audio and Quality as headings, the one
' asked for open in place with focus on its current choice. Changes last for this playback only.
sub openOptions(which as integer)
    if m.live = true
        toggleCaptions()      ' live's one labelled button
        return
    end if
    version = currentVersion()
    p = m.presentation
    if version = invalid or p = invalid then return
    now = currentChoices()
    rows = [{id: "h:sub", text: "Subtitles", heading: true, value: now[0]}]
    rows.push({id: "sub:", text: "Off", under: "h:sub", current: p.subtitle = invalid})
    for i = 0 to version.subtitles.count() - 1
        track = version.subtitles[i]
        rows.push({id: "sub:" + track.id, text: trackName(track, i + 1), detail: formatName(track.format), under: "h:sub", current: p.subtitle <> invalid and p.subtitle.trackId = track.id})
    end for
    rows.push({id: "h:aud", text: "Audio", heading: true, value: now[1]})
    for i = 0 to version.audio.count() - 1
        track = version.audio[i]
        rows.push({id: "aud:" + track.id, text: trackName(track, i + 1), detail: audioDetail(track), under: "h:aud", current: p.audioTrackId <> invalid and p.audioTrackId = track.id})
    end for
    rows.push({id: "h:qua", text: "Quality", heading: true, value: now[2]})
    for i = 0 to m.options.qualities.count() - 1
        q = m.options.qualities[i]
        same = (p.quality <> invalid and p.quality.mode = q.mode and (q.mode <> "fixed" or p.quality.id = q.id))
        detail = ""
        if q.mode = "original" then detail = "Plays the file as is"
        ' a fixed quality caps the height and the bitrate: a file above either is converted (server delivery_plan)
        ' (one line that fits the panel: "Converted when above 720p or 4 Mbps")
        if q.mode = "fixed" and q.maxHeight <> invalid
            detail = "Converted when above " + q.maxHeight.toStr() + "p"
            if q.maxVideoBitrateKbps <> invalid then detail = detail + " or " + bitrateText(q.maxVideoBitrateKbps)
        end if
        rows.push({id: "qua:" + i.toStr(), text: qualityLabel(q), detail: detail, under: "h:qua", current: same})
    end for
    ' then the sleep timer, the title's chapters and Playback info (tv-player frame 4), as the other apps offer them
    sleep = "Off"
    if m.sleepMinutes > 0 then sleep = m.sleepMinutes.toStr() + " minutes"
    rows.push({id: "h:slp", text: "Sleep timer", heading: true, value: sleep})
    for each minutes in [0, 15, 30, 45, 60, 90]
        text = "Off"
        if minutes > 0 then text = minutes.toStr() + " minutes"
        rows.push({id: "slp:" + minutes.toStr(), text: text, under: "h:slp", current: minutes = m.sleepMinutes})
    end for
    chapters = m.options.chapters
    if chapters <> invalid and chapters.count() > 0
        here = chapterAt(m.video.position * 1000)
        rows.push({id: "h:chp", text: "Chapters", heading: true, value: "Chapter " + (here + 1).toStr()})
        for i = 0 to chapters.count() - 1
            text = (i + 1).toStr() + "   " + chapters[i].title
            if chapters[i].title = invalid or chapters[i].title = "" then text = "Chapter " + (i + 1).toStr()
            rows.push({id: "chp:" + i.toStr(), text: text, detail: clockText(chapters[i].startMs / 1000), under: "h:chp", current: i = here})
        end for
    end if
    rows.push({id: "info", text: "Playback info", gapBefore: true})
    openSheet({title: "Playback options", status: "Changes here apply to this session. Your defaults stay as they are in Settings.", open: ["h:sub", "h:aud", "h:qua"][which], rows: rows})
end sub

' The chapter a place falls in: the last one starting at or before it.
function chapterAt(ms as float) as integer
    at = 0
    for i = 0 to m.options.chapters.count() - 1
        if m.options.chapters[i].startMs <= ms then at = i
    end for
    return at
end function

' The sleep timer: chosen here, for this playback only; when it runs out the title pauses, and
' nothing starts by itself afterwards.
sub setSleep(minutes as integer)
    m.sleepMinutes = minutes
    timer = m.top.findNode("sleep")
    timer.control = "stop"
    if minutes = 0 then return
    timer.duration = minutes * 60
    timer.control = "start"
end sub

sub onSleep()
    m.sleepMinutes = 0
    if m.ended or m.failed or m.finished.visible then return
    if m.group <> invalid
        ' the group would set a paused picture going again: this member stops watching along
        m.group.report = {state: "paused", positionMs: m.last * 1000}
        stopFollowing()
    end if
    if m.session = invalid
        leave(false)        ' the next title was being made ready
        return
    end if
    if m.counting
        m.top.findNode("count").control = "stop"
        m.counting = false
        if m.atEof = true
            ' the title is over: the next one waits for Play now
            showUpNext(invalid, "end")
            waitForAnswer()
            focusPrompt()
            return
        end if
        setWhen("", "")
    end if
    if m.atEof = true
        ' a card already waits for an answer; with none (the group moved titles on), the play is over
        if m.cardMode = "" then leave(true)
        return
    end if
    m.video.control = "pause"
    raise()
end sub

' Playback info (playback-info.html, the same words as the other apps): what plays and why in the
' panel's words, then a row for each fact. OK or Back closes it.
sub openInfo()
    p = m.presentation
    version = currentVersion()
    if p = invalid or version = invalid then return
    source = {container: version.container}
    if version.video <> invalid and version.video.count() > 0
        source.videoCodec = version.video[0].codec
        source.width = version.video[0].width
        source.height = version.video[0].height
    end if
    for each track in version.audio
        if track.id = p.audioTrackId then source.audioCodec = track.codec
    end for
    facts = {decision: p.decision, source: source, hdr: p.hdr}
    if p.quality <> invalid and p.quality.mode = "fixed" then facts.chosenQuality = qualityLabel(p.quality)
    if p.bitrateKbps <> invalid and p.bitrateKbps > 0 then facts.bitrate = bitrateText(p.bitrateKbps)
    status = ""
    body = ""
    rows = []
    for each row in playbackInfoRows(facts)
        if row.id = "delivery"
            status = row.value
        else if row.id = "why"
            body = row.value
        else
            rows.push({id: "inf:" + row.id, text: row.label, detail: row.value})
        end if
    end for
    openSheet({title: "Playback info", status: status, body: body, rows: rows})
end sub

' Episodes: the season playing, read from the queue (an episode's queue is its show), the one
' playing marked; OK on another plays it.
sub openEpisodes()
    if m.queue = invalid then return
    m.hide.control = "stop"
    api("GET", "/v1/queues/" + m.queue.id + "/entries?around=current&before=100&after=100", invalid, "onEpisodes", {entryId: m.queue.current.entryId})
end sub

sub onEpisodes(event as object)
    result = event.getData()
    if not result.ok or m.queue = invalid or m.queue.current = invalid then return
    if event.getRoSGNode().ctx.entryId <> m.queue.current.entryId then return
    playing = queueEntry(result.data.items, m.queue.current.entryId)
    if playing = invalid then return
    rows = []
    for each entry in result.data.items
        if entry.available = true and entry.parentIndex = playing.parentIndex
            row = {id: "epi:" + entry.entryId, text: entry.title, current: entry.entryId = playing.entryId}
            if entry.index <> invalid then row.text = entry.index.toStr() + "   " + entry.title
            if entry.durationMs <> invalid then row.detail = durationText(entry.durationMs)
            rows.push(row)
        end if
    end for
    model = {title: "Episodes", rows: rows}
    if playing.parentIndex <> invalid then model.title = "Season " + playing.parentIndex.toStr()
    if playing.rootTitle <> invalid then model.eyebrow = playing.rootTitle
    openSheet(model)
end sub

sub onMenuChosen(event as object)
    m.sheetOpen = false
    if m.session = invalid then return
    id = event.getData()
    if m.live = true and liveChoice(id) then return
    kind = left(id, 4)
    value = mid(id, 5)
    if kind = "slp:"
        setSleep(value.toInt())
        raise()
        return
    else if kind = "chp:"
        m.pending = m.options.chapters[value.toInt()].startMs / 1000
        applySeek()
        return
    else if id = "info"
        openInfo()
        return
    else if kind = "inf:"
        raise()
        return
    end if
    if kind = "epi:"
        if m.queue <> invalid and m.queue.current <> invalid and value <> m.queue.current.entryId
            moveQueue("entry", value)
        else
            raise()
        end if
        return
    end if
    change = {}
    isQuality = false
    if kind = "sub:"
        if value = "" then change.subtitles = {trackId: invalid} else change.subtitles = {trackId: value}
    else if kind = "aud:"
        change.audio = {trackId: value}
    else if kind = "qua:"
        q = m.options.qualities[value.toInt()]
        change.quality = {mode: q.mode}
        if q.id <> invalid then change.quality.id = q.id
        isQuality = true
    else
        return
    end if
    applyTrackChange(change, kind = "sub:", isQuality)
end sub

sub applyTrackChange(change as object, isSubtitles as boolean, isQuality = false as boolean)
    if m.ended = true or m.failed = true or m.session = invalid then return
    at = reportedPosition()
    if isQuality and m.duration <> invalid and m.duration > 4 and at > m.duration - 2 then at = m.duration - 2
    m.last = at
    change.positionMs = int(at * 1000)
    m.changeInFlight = true
    m.stoppedForChange = false
    nextSeq("recheck")
    stopStall()
    if m.retry <> invalid then m.retry.control = "stop"
    if isQuality and m.presentation <> invalid and not isSameQuality(m.presentation.quality, change.quality)
        m.stoppedForChange = true
        if m.video <> invalid then m.video.control = "stop"
        busy("Getting ready…")
    end if
    api("PATCH", "/v1/playback/sessions/" + m.session.id, change, "onChanged", {at: at, subtitles: isSubtitles, quality: isQuality, sessionId: m.session.id, seq: nextSeq("change")})
end sub

' Executes a remote playback command delivered by another device for the active session.
' Commands for a closed player or a stale session id are safely ignored.
sub onRemoteCommand()
    if m.ended = true or m.failed = true or m.session = invalid or m.session.id = invalid then return
    cmd = m.top.remoteCommand
    if cmd = invalid or type(cmd) <> "roAssociativeArray" then return
    if cmd.sessionId <> invalid and cmd.sessionId <> "" and cmd.sessionId <> m.session.id then return

    if cmd.stop = true or cmd.state = "stopped"
        leave(cmd.serverEnded <> true)
        return
    end if

    if cmd.toggle = true
        togglePause()
    else if cmd.state = "playing"
        if m.video <> invalid and m.video.state = "paused" then togglePause()
    else if cmd.state = "paused"
        if m.video <> invalid and (m.video.state = "playing" or m.video.state = "buffering") then togglePause()
    end if

    if cmd.seekMs <> invalid and m.live <> true
        target = cmd.seekMs / 1000.0
        if target < 0 then target = 0.0
        if m.duration <> invalid and m.duration > 4 and target > m.duration - 2 then target = m.duration - 2
        cancelScrub()
        seekTo(target)
        if m.seekInFlight <> true then sendProgress()
        raise()
    end if

    if cmd.skip = "next"
        if m.next <> invalid then advance("next")
        return
    else if cmd.skip = "previous"
        if m.queue <> invalid and m.queue.current <> invalid and m.queue.current.position > 0
            advance("previous")
        else if m.live <> true
            cancelScrub()
            seekTo(0.0)
            if m.seekInFlight <> true then sendProgress()
            raise()
        end if
        return
    end if

    if m.live <> true
        trackChange = {}
        isSub = false
        if cmd.audioTrackId <> invalid and cmd.audioTrackId <> ""
            trackChange.audio = {trackId: cmd.audioTrackId}
        end if
        if cmd.hasSubtitlePick = true
            isSub = true
            if cmd.subtitleTrackId = invalid or cmd.subtitleTrackId = ""
                trackChange.subtitles = {trackId: invalid}
            else
                trackChange.subtitles = {trackId: cmd.subtitleTrackId}
            end if
        end if
        if trackChange.count() > 0
            applyTrackChange(trackChange, isSub, false)
        end if
    end if
end sub

function isSameQuality(current as dynamic, target as dynamic) as boolean
    if current = invalid or target = invalid then return false
    if current.mode <> target.mode then return false
    if target.mode <> "fixed" then return true
    return current.id = target.id
end function

' The server answers a change with how the title reaches this TV now: a new stream is loaded where
' the picture was; on the same stream the subtitle or the audio track is switched in place.
sub onChanged(event as object)
    result = event.getData()
    if m.ended or m.session = invalid then return
    ctx = eventCtx(event)
    if ctx <> invalid
        if ctx.sessionId <> invalid and ctx.sessionId <> m.session.id then return
        if ctx.seq <> invalid and ctx.seq <> curSeq("change") then return
    end if
    m.changeInFlight = false
    wasStopped = (m.stoppedForChange = true)
    m.stoppedForChange = false
    if not result.ok
        if handleSessionLease(result) then return
        if wasStopped then reload() else settleVideo()
        raise()
        return
    end if
    before = m.presentation
    m.session = result.data
    p = m.session.presentation
    chosenSub = (ctx <> invalid and ctx.subtitles = true)
    sameStream = (before <> invalid and p.url = before.url and (p.generation = invalid or before.generation = invalid or p.generation = before.generation))
    missingSidecar = false
    if sameStream and chosenSub and hasActiveTextSubtitle(p) and m.loadedSubtitleUrls <> invalid
        subUrl = subtitleUrl(p)
        if subUrl <> "" and m.loadedSubtitleUrls[subUrl] <> true then missingSidecar = true
    end if
    if not sameStream or wasStopped or missingSidecar
        if ctx <> invalid and ctx.at <> invalid and ctx.at > 0
            if p.startPositionMs = invalid or p.startPositionMs <= 0 or (ctx.quality = true and p.startPositionMs < 1000 and ctx.at >= 5)
                p.startPositionMs = int(ctx.at * 1000)
            end if
        end if
        load(p, chosenSub)
    else
        m.presentation = p
        if chosenSub then drawSubtitle(p, true)
        if p.audioTrackId <> before.audioTrackId then switchAudio(p.audioTrackId)
        settleVideo()
    end if
    raise()
end sub

' An error or an end that came while a change was with the server was left alone, as a new stream
' might have replaced it. The same stream is staying, so it is dealt with now.
sub settleVideo()
    if m.video = invalid then return
    if m.video.state = "error" or m.video.state = "finished" then onVideoState()
end sub

' Match a chosen server audio track against Roku's availableAudioTracks (which may omit unsupported
' codecs or reorder HLS renditions) by ID, language, title, codec, channels, and language ordinal.
function matchAudioTrack(target as object, index as integer, audioList as object, tracks as object) as string
    if target = invalid or tracks = invalid or tracks.count() = 0 then return ""
    for each t in tracks
        if t.Track <> invalid and target.id <> invalid and t.Track = target.id then return t.Track
    end for
    targetLang = languageName(target.language)
    targetTitle = ""
    if target.title <> invalid then targetTitle = lcase(target.title.trim())
    targetCodec = ""
    if target.codec <> invalid then targetCodec = lcase(target.codec)
    ' Ordinal of target among tracks of the same language in audioList
    langOrdinal = 0
    if targetLang <> "" and audioList <> invalid
        for i = 0 to index - 1
            if i < audioList.count() and languageName(audioList[i].language) = targetLang then langOrdinal = langOrdinal + 1
        end for
    end if
    bestScore = -1
    bestTrack = ""
    seenLang = 0
    for j = 0 to tracks.count() - 1
        t = tracks[j]
        if t.Track <> invalid
            score = 0
            tLang = languageName(t.Language)
            if targetLang <> "" and tLang <> ""
                if tLang = targetLang
                    score = score + 4
                    if seenLang = langOrdinal then score = score + 2
                    seenLang = seenLang + 1
                else
                    score = score - 4
                end if
            end if
            tName = ""
            if t.Name <> invalid and t.Name <> "" then tName = lcase(t.Name.trim()) else if t.Description <> invalid then tName = lcase(t.Description.trim())
            if targetTitle <> "" and tName <> ""
                if tName = targetTitle or instr(1, tName, targetTitle) > 0 then score = score + 4
            end if
            tCodec = ""
            if t.Format <> invalid and t.Format <> "" then tCodec = lcase(t.Format) else if t.Codec <> invalid then tCodec = lcase(t.Codec)
            if targetCodec <> "" and tCodec <> ""
                if tCodec = targetCodec or instr(1, tCodec, targetCodec) > 0 then score = score + 2
            end if
            if target.channels <> invalid and t.Channels <> invalid and t.Channels = target.channels then score = score + 1
            if j = index then score = score + 1
            if score > bestScore
                bestScore = score
                bestTrack = t.Track
            end if
        end if
    end for
    if bestTrack <> "" and bestScore > 0 then return bestTrack
    if index >= 0 and index < tracks.count() and tracks[index].Track <> invalid then return tracks[index].Track
    return ""
end function

sub switchAudio(trackId as dynamic)
    version = currentVersion()
    tracks = m.video.availableAudioTracks
    if version = invalid or version.audio = invalid or tracks = invalid then return
    for i = 0 to version.audio.count() - 1
        if version.audio[i].id = trackId
            matched = matchAudioTrack(version.audio[i], i, version.audio, tracks)
            if matched <> "" then m.video.audioTrack = matched
            return
        end if
    end for
end sub

' The WebVTT copy of the chosen text subtitle (the server also lists an ASS track's original file,
' which Roku cannot draw). One burned into the picture needs nothing here.
function subtitleUrl(p as object) as string
    if p = invalid or p.subtitle = invalid or p.subtitles = invalid then return ""
    if p.subtitle.delivery = "burn" then return ""
    origin = ""
    if m.global <> invalid and m.global.origin <> invalid then origin = m.global.origin
    for each file in p.subtitles
        if file.trackId = p.subtitle.trackId and file.format = "vtt" then return origin + file.url
    end for
    return ""
end function

function hasActiveTextSubtitle(p as object) as boolean
    if p = invalid or p.subtitle = invalid then return false
    if p.subtitle.trackId = invalid or p.subtitle.trackId = "" then return false
    if p.subtitle.delivery = "burn" then return false
    return true
end function

function subtitleTrackInfo(trackId as string, versionSubs as dynamic) as dynamic
    if versionSubs = invalid then return invalid
    for i = 0 to versionSubs.count() - 1
        if versionSubs[i].id = trackId then return {track: versionSubs[i], index: i}
    end for
    return invalid
end function

' Build ContentNode.subtitleTracks for all WebVTT sidecars, putting the active track first and
' supplying Language + Description so Roku indexes every sidecar distinctly.
function buildSubtitleTracks(p as object) as object
    tracks = []
    if p = invalid or p.subtitles = invalid then return tracks
    versionSubs = invalid
    version = currentVersion()
    if version <> invalid then versionSubs = version.subtitles
    origin = ""
    if m.global <> invalid and m.global.origin <> invalid then origin = m.global.origin
    activeId = ""
    if hasActiveTextSubtitle(p) then activeId = p.subtitle.trackId
    activeEntry = invalid
    for each file in p.subtitles
        if file.format = "vtt"
            lang = ""
            desc = file.trackId
            info = subtitleTrackInfo(file.trackId, versionSubs)
            if info <> invalid
                if info.track.language <> invalid then lang = info.track.language
                desc = trackName(info.track, info.index + 1)
            end if
            entry = {TrackName: origin + file.url, Language: lang, Description: desc}
            if activeId <> "" and file.trackId = activeId and activeEntry = invalid
                activeEntry = entry
            else
                tracks.push(entry)
            end if
        end if
    end for
    if activeEntry <> invalid then tracks.unshift(activeEntry)
    return tracks
end function

' Match the selected server subtitle track against Roku's availableSubtitleTracks (which may prefix
' sidecar URLs as "webvtt/http://...", normalize TrackName to "webvtt/0", or list embedded MKV "srt/0").
function matchSubtitleTrack(p as object, tracks as dynamic, versionSubs as dynamic, origin as string) as string
    if not hasActiveTextSubtitle(p) then return ""
    targetId = p.subtitle.trackId
    relUrl = ""
    fullUrl = ""
    if p.subtitles <> invalid
        for each file in p.subtitles
            if file.trackId = targetId and file.format = "vtt"
                relUrl = file.url
                fullUrl = origin + file.url
                exit for
            end if
        end for
    end if
    if tracks = invalid or tracks.count() = 0 then return fullUrl

    ' 1. Exact TrackName match against full sidecar URL
    if fullUrl <> ""
        for each t in tracks
            if t.TrackName <> invalid and t.TrackName = fullUrl then return t.TrackName
        end for
    end if
    ' 2. Prefixed/normalized TrackName containing full or relative sidecar URL (e.g. "webvtt/http://...")
    if fullUrl <> "" or relUrl <> ""
        for each t in tracks
            if t.TrackName <> invalid and t.TrackName <> ""
                if fullUrl <> "" and instr(1, t.TrackName, fullUrl) > 0 then return t.TrackName
                if relUrl <> "" and instr(1, t.TrackName, relUrl) > 0 then return t.TrackName
            end if
        end for
    end if
    ' 3. Exact Description match against trackId (when ContentNode was built before playback-options arrived)
    for each t in tracks
        if t.TrackName <> invalid and t.TrackName <> "" and t.Description <> invalid and t.Description = targetId
            return t.TrackName
        end if
    end for
    ' 4. Metadata match against version.subtitles (for HLS manifest WebVTT or embedded MKV SRT tracks)
    info = subtitleTrackInfo(targetId, versionSubs)
    if info <> invalid
        target = info.track
        index = info.index
        targetLang = languageName(target.language)
        targetLabel = lcase(trackName(target, index + 1).trim())
        targetTitle = ""
        if target.title <> invalid then targetTitle = lcase(target.title.trim())
        langOrdinal = 0
        if targetLang <> "" and versionSubs <> invalid
            for i = 0 to index - 1
                if i < versionSubs.count() and languageName(versionSubs[i].language) = targetLang then langOrdinal = langOrdinal + 1
            end for
        end if
        bestScore = 0
        bestTrack = ""
        seenLang = 0
        for j = 0 to tracks.count() - 1
            t = tracks[j]
            if t.TrackName <> invalid and t.TrackName <> ""
                score = 0
                tLang = languageName(t.Language)
                if targetLang <> "" and tLang <> ""
                    if tLang = targetLang
                        score = score + 4
                        if seenLang = langOrdinal then score = score + 2
                        seenLang = seenLang + 1
                    else
                        score = score - 4
                    end if
                end if
                tDesc = ""
                if t.Description <> invalid then tDesc = lcase(t.Description.trim())
                if tDesc <> ""
                    if tDesc = targetLabel or (targetTitle <> "" and tDesc = targetTitle)
                        score = score + 6
                    else if instr(1, tDesc, targetLabel) > 0 or (targetTitle <> "" and instr(1, tDesc, targetTitle) > 0)
                        score = score + 3
                    end if
                end if
                if target.forced = true and instr(1, tDesc, "forced") > 0 then score = score + 2
                if target.sdh = true and (instr(1, tDesc, "sdh") > 0 or instr(1, tDesc, "cc") > 0) then score = score + 2
                if j = index and score > 0 then score = score + 1
                if score > bestScore
                    bestScore = score
                    bestTrack = t.TrackName
                end if
            end if
        end for
        if bestTrack <> "" then return bestTrack
    end if
    return fullUrl
end function

' Reads Roku's system captions mode (On / Off / Instant replay / When mute) via roDeviceInfo,
' falling back to m.video.globalCaptionMode in headless tests.
function deviceCaptionMode() as string
    info = createObject("roDeviceInfo")
    if info <> invalid
        mode = info.getCaptionsMode()
        if mode <> invalid and getInterface(mode, "ifString") <> invalid and mode <> "" then return mode
    end if
    if m.video <> invalid and m.video.globalCaptionMode <> invalid and getInterface(m.video.globalCaptionMode, "ifString") <> invalid and m.video.globalCaptionMode <> ""
        return m.video.globalCaptionMode
    end if
    return "Off"
end function

sub capturePriorCaptionMode()
    if m.priorCaptionMode = invalid then m.priorCaptionMode = deviceCaptionMode()
end sub

' Temporarily enables globalCaptionMode = "On" whenever a non-burned subtitle or caption track is
' active inside Portico, saving the prior mode in registry so Off / Finished / Close / Home-button
' exit always restores the viewer's original system caption mode (D11).
sub enableCaptionMode()
    if m.video = invalid then return
    capturePriorCaptionMode()
    if m.priorCaptionMode <> "On"
        m.video.globalCaptionMode = "On"
        m.captionModeOverridden = true
        storeWrite({captionRestore: m.priorCaptionMode})
    end if
end sub

sub restoreCaptionMode()
    if m.captionModeOverridden <> true then return
    if m.video <> invalid and m.priorCaptionMode <> invalid and m.priorCaptionMode <> ""
        ' Only restore if the user has not changed captions via the * button during playback.
        if deviceCaptionMode() = "On"
            m.video.globalCaptionMode = m.priorCaptionMode
        end if
    end if
    m.captionModeOverridden = false
    storeWrite({captionRestore: ""})
end sub

' Select or clear the subtitle track for this playback. Any active text subtitle (whether default,
' preferred, remembered, or picked here) enters the scoped caption mode and matches against Roku's
' availableSubtitleTracks; turning Subtitles Off (or burned-in subtitles) suppresses native captions
' and restores the viewer's original system caption mode.
sub drawSubtitle(p as object, chosenHere = false as boolean)
    if m.video = invalid then return
    if hasActiveTextSubtitle(p)
        versionSubs = invalid
        version = currentVersion()
        if version <> invalid then versionSubs = version.subtitles
        origin = ""
        if m.global <> invalid and m.global.origin <> invalid then origin = m.global.origin
        tracks = invalid
        if m.video.availableSubtitleTracks <> invalid then tracks = m.video.availableSubtitleTracks
        matched = matchSubtitleTrack(p, tracks, versionSubs, origin)
        if matched <> ""
            enableCaptionMode()
            m.video.suppressCaptions = false
            if m.video.subtitleTrack <> matched then m.video.subtitleTrack = matched
            return
        end if
    end if
    if m.video.subtitleTrack <> "" then m.video.subtitleTrack = ""
    m.video.suppressCaptions = true
    restoreCaptionMode()
end sub

function globalCapsState() as dynamic
    if m.global = invalid then return invalid
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("capsState") then return m.global.capsState
        return invalid
    end if
    return m.global.capsState
end function

sub setGlobalCapsState(digest as string, published as boolean, rejected = false as boolean)
    if m.global = invalid then return
    val = {published: published, rejected: rejected, digest: digest}
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("capsState") then m.global.capsState = val
    else
        m.global.capsState = val
    end if
end sub

' Pre-play dirty check: if capabilities have not been published yet or changed since last publish
' (e.g. HDMI/AVR/display hotplug), publish once before POST /v1/playback/sessions.
function ensureCapabilitiesBeforePlay(isLive as boolean) as boolean
    if m.capsSyncedThisStart = true then return false
    state = globalCapsState()
    if state = invalid then return false
    doc = deviceProfile()
    digest = capabilitiesDigest(doc)
    if (state.published = true or state.rejected = true) and state.digest = digest
        m.capsSyncedThisStart = true
        return false
    end if
    m.capsSyncedThisStart = true
    api("PUT", "/v1/devices/current/capabilities", doc, "onPrePlayCaps", {seq: nextSeq("caps"), digest: digest, isLive: isLive, timeoutMs: 4000})
    return true
end function

sub onPrePlayCaps(event as object)
    ctx = eventCtx(event)
    if m.ended = true or m.failed = true then return
    if ctx <> invalid and ctx.seq <> invalid and ctx.seq <> curSeq("caps") then return
    result = event.getData()
    if result <> invalid and result.ok = true and ctx <> invalid and ctx.digest <> invalid
        setGlobalCapsState(ctx.digest, true, false)
    else if result <> invalid
        logApp("warn", "capabilities", "pre-play capability publish failed: HTTP " + result.status.toStr())
        if (result.status = 400 or result.status = 422) and ctx <> invalid and ctx.digest <> invalid
            setGlobalCapsState(ctx.digest, false, true)
        end if
    end if
    if ctx <> invalid and ctx.isLive = true
        startLive()
    else
        start()
    end if
end sub

' The server gives every request that carries one start key the same session. An overtaken answer is
' therefore this play's own session when its key is still being asked with, or its id is the one playing.
function isWantedSession(ctx as dynamic, result as object) as boolean
    if m.ended = true or m.failed = true then return false
    if ctx <> invalid and ctx.key <> invalid and ctx.key = m.startKey then return true
    return m.session <> invalid and result.data <> invalid and result.data.id <> invalid and result.data.id = m.session.id
end function

sub onSession(event as object)
    result = event.getData()
    ctx = eventCtx(event)
    stale = (m.ended = true) or (m.failed = true) or (ctx <> invalid and ctx.seq <> invalid and ctx.seq <> curSeq("start"))
    if stale
        if isWantedSession(ctx, result) then return
        if result.ok and result.status <> 202 and result.data <> invalid and result.data.id <> invalid
            api("DELETE", "/v1/playback/sessions/" + result.data.id, {positionMs: 0}, "onStopped")
        end if
        return
    end if
    if result.ok and result.status = 202
        wait = 1
        if result.data <> invalid and result.data.retryAfterMs <> invalid then wait = result.data.retryAfterMs / 1000
        if wait < 0.5 then wait = 0.5
        m.again.duration = wait
        m.again.control = "start"      ' the stream is being made ready
        return
    end if
    if not result.ok
        fail(result.error.message)
        return
    end if
    m.session = result.data
    m.handoffApplied = true
    m.startKey = invalid
    m.escalatedNetwork = false
    m.playedMs = 0
    m.clock.mark()
    publishPlaybackState("loading", false)
    load(m.session.presentation)
    if m.session.lease <> invalid and m.session.lease.reportEveryMs <> invalid then m.report.duration = m.session.lease.reportEveryMs / 1000
    m.report.control = "start"
    m.tick.control = "start"
    if m.live <> true then fetchScrubPreviews()
end sub

' Choose Roku's documented ContentNode.streamFormat ("hls", "mp4", "mkv", "dash", "mp3").
' Never returns invalid "ts" (RokuVideo does not support streamFormat="ts"; raw TS is delivered as HLS).
function streamFormat(p as object) as string
    url = ""
    if p.url <> invalid and getInterface(p.url, "ifString") <> invalid then url = lcase(p.url)
    if instr(1, url, ".m3u8") > 0 then return "hls"
    if instr(1, url, ".mpd") > 0 then return "dash"
    container = ""
    if p.container <> invalid and getInterface(p.container, "ifString") <> invalid then container = lcase(p.container)
    if p.mode = "live"
        if container = "mkv" or container = "matroska" or container = "webm" then return "mkv"
        if container = "mp4" or container = "m4v" or container = "mov" then return "mp4"
        if container = "dash" or container = "mpd" then return "dash"
        return "hls"
    end if
    if p.mode <> "direct" then return "hls"
    if container = "mkv" or container = "matroska" or container = "webm" then return "mkv"
    if container = "hls" or container = "m3u8" or container = "mpegts" or container = "ts" or container = "m2ts" then return "hls"
    if container = "dash" or container = "mpd" then return "dash"
    if container = "mp3" then return "mp3"
    return "mp4"
end function

sub armStall()
    if m.stall = invalid or m.ended = true or m.failed = true then return
    if m.stallArmed = true then return
    m.stallArmed = true
    m.stall.control = "stop"
    m.stall.control = "start"
end sub

sub stopStall()
    m.stallArmed = false
    if m.stall <> invalid then m.stall.control = "stop"
end sub

' Surfaces a recoverable failure notice if Roku's Video node remains stuck in "buffering"
' past the stall deadline without emitting "error" or "finished".
sub onBufferStall()
    m.stallArmed = false
    if m.ended = true or m.failed = true or m.session = invalid or m.video = invalid then return
    if m.video.state <> "buffering" then return
    if m.live = true
        fail("This channel took too long to catch up.")
    else
        fail("This title took too long to catch up.")
    end if
end sub

' The waiting state: shown from the moment Play is pressed until the picture runs, and again
' whenever the stream has to catch up.
sub busy(text as dynamic)
    showing = (text <> invalid)
    m.wait.visible = showing
    if showing
        m.top.findNode("waitText").text = text
        m.top.findNode("spin").control = "start"
    else
        m.top.findNode("spin").control = "stop"
    end if
end sub

function retryBackoffSeconds(attempt as integer) as integer
    delays = [1, 2, 4, 8, 12, 15]
    idx = attempt - 1
    if idx < 0 then idx = 0
    if idx >= delays.count() then idx = delays.count() - 1
    return delays[idx]
end function

' Classifies Roku Video node failures into Portico's canonical failure vocabulary:
' - Network / HTTP / timeout (-1, -2, category="http", HTTP 4xx/5xx): transient in-place retry
'   (reportToServer = false; never triggers a 6-hour/7-day route failure ban).
' - Empty manifest (-4): manifest_incompatible (unless caused by HTTP/network).
' - Media / format / codec (-5, category="mediaerror"): audio_decode_error, manifest_incompatible,
'   source_not_supported (before first frame), or decode_error (after playback started).
' - DRM (-6, category="drm"): source_not_supported.
' - Unknown (-3) or premature finished: engine_error (6-hour TTL, never legacy "player_error").
function classifyVideoError(errorCode as dynamic, errorMsg as dynamic, errorInfo as dynamic, hasPlayed as boolean, prematureFinish = false as boolean) as object
    ec = 0
    if errorCode <> invalid
        t = type(errorCode)
        if t = "roInt" or t = "roInteger" or t = "Integer" or t = "roLongInteger" or t = "LongInteger" or t = "roFloat" or t = "Float" or t = "roDouble" or t = "Double"
            ec = int(errorCode)
        end if
    end if
    msg = trimText(errorMsg)
    cat = ""
    dbg = ""
    subcode = ""
    httpStatus = 0
    if errorInfo <> invalid and type(errorInfo) = "roAssociativeArray"
        cat = lcase(trimText(errorInfo.category))
        dbg = trimText(errorInfo.dbgmsg)
        if errorInfo.errcode <> invalid
            if getInterface(errorInfo.errcode, "ifString") <> invalid
                subcode = errorInfo.errcode.trim()
            else
                subcode = errorInfo.errcode.toStr()
            end if
        end if
        for each k in ["httpStatus", "statusCode", "status"]
            sv = errorInfo[k]
            if sv <> invalid
                st = type(sv)
                if st = "roInt" or st = "roInteger" or st = "Integer" or st = "roFloat" or st = "Float"
                    if int(sv) >= 100 then httpStatus = int(sv)
                end if
            end if
        end for
        ' Roku puts the HTTP status code in errorInfo.errcode when category = "http".
        if httpStatus = 0 and cat = "http" and subcode <> ""
            parsed = int(val(subcode))
            if parsed >= 100 and parsed < 600 then httpStatus = parsed
        end if
    end if

    parts = []
    if prematureFinish and ec = 0 and cat = ""
        parts.push("premature_finish")
    else
        parts.push("code=" + ec.toStr())
    end if
    if cat <> "" then parts.push("cat=" + cat)
    if httpStatus >= 100 then parts.push("http=" + httpStatus.toStr())
    if subcode <> "" then parts.push("err=" + subcode)
    if msg <> "" then parts.push("msg=" + msg)
    if dbg <> "" and lcase(dbg) <> lcase(msg) then parts.push("dbg=" + dbg)
    detail = parts.join(" ")
    if len(detail) > 256 then detail = left(detail, 256)

    hay = lcase(msg + " " + dbg)
    isHttpOrNetText = (instr(1, hay, "timeout") > 0 or instr(1, hay, "timed out") > 0 or instr(1, hay, "connection") > 0 or instr(1, hay, "network") > 0 or instr(1, hay, "unreachable") > 0 or instr(1, hay, "socket") > 0 or instr(1, hay, "dns") > 0 or instr(1, hay, "http 404") > 0 or instr(1, hay, "http 503") > 0 or instr(1, hay, "http 502") > 0 or instr(1, hay, "http 504") > 0 or instr(1, hay, "http 500") > 0 or instr(1, hay, "http 408") > 0 or instr(1, hay, "http 429") > 0)

    if cat = "http" or cat = "network" or ec = -1 or ec = -2 or httpStatus >= 400
        return {kind: "network", code: "network_error", reportToServer: false, httpStatus: httpStatus, detail: detail}
    end if
    if ec = -4
        if isHttpOrNetText
            return {kind: "network", code: "network_error", reportToServer: false, httpStatus: httpStatus, detail: detail}
        end if
        return {kind: "manifest", code: "manifest_incompatible", reportToServer: true, httpStatus: httpStatus, detail: detail}
    end if
    if ec = -5 or cat = "mediaerror"
        if instr(1, hay, "audio") > 0 and (instr(1, hay, "decode") > 0 or instr(1, hay, "codec") > 0 or instr(1, hay, "unsupported") > 0) and instr(1, hay, "video") = 0
            return {kind: "media", code: "audio_decode_error", reportToServer: true, httpStatus: httpStatus, detail: detail}
        end if
        if instr(1, hay, "manifest") > 0 or instr(1, hay, "playlist") > 0 or instr(1, hay, "m3u8") > 0
            return {kind: "manifest", code: "manifest_incompatible", reportToServer: true, httpStatus: httpStatus, detail: detail}
        end if
        if not hasPlayed
            return {kind: "media", code: "source_not_supported", reportToServer: true, httpStatus: httpStatus, detail: detail}
        end if
        return {kind: "media", code: "decode_error", reportToServer: true, httpStatus: httpStatus, detail: detail}
    end if
    if ec = -6 or cat = "drm"
        return {kind: "drm", code: "source_not_supported", reportToServer: true, httpStatus: httpStatus, detail: detail}
    end if
    if isHttpOrNetText
        return {kind: "network", code: "network_error", reportToServer: false, httpStatus: httpStatus, detail: detail}
    end if
    return {kind: "engine", code: "engine_error", reportToServer: true, httpStatus: httpStatus, detail: detail}
end function

' A stream the server is still making can answer "not there yet" for a moment, and Roku's player
' gives up at once. Classify the Video node error BEFORE stopping playback so transient network/HTTP
' errors retry in place with backoff while true media/decode/manifest failures escalate to the server.
' If HTTP/network retries are exhausted (or persistent non-408/429 4xx repeats), escalate once to the
' server with network_error so the server can supply a fallback stream instead of dead-ending.
sub again(prematureFinish = false as boolean)
    if m.session = invalid or m.ended or m.changeInFlight = true then return
    errCode = 0
    errMsg = ""
    errInfo = invalid
    if m.video <> invalid
        errCode = m.video.errorCode
        if m.video.errorMsg <> invalid then errMsg = m.video.errorMsg
        errInfo = m.video.errorInfo
    end if
    classified = classifyVideoError(errCode, errMsg, errInfo, m.hasPlayed = true, prematureFinish)
    persistent4xx = (classified.kind = "network" and classified.httpStatus >= 400 and classified.httpStatus < 500 and classified.httpStatus <> 408 and classified.httpStatus <> 429)
    shouldEscalateNet = (classified.kind = "network" and m.escalatedNetwork <> true and ((persistent4xx and m.tries >= 2) or m.tries >= 6))
    if shouldEscalateNet
        classified.reportToServer = true
        m.escalatedNetwork = true
    else if m.tries >= 6
        if m.live = true then fail("This channel could not be played on this TV.") else fail("This title could not be played on this TV.")
        return
    end if
    m.tries = m.tries + 1
    m.video.control = "stop"
    if classified.kind = "network" and not shouldEscalateNet then busy("Reconnecting…") else busy("Getting ready…")
    api("GET", "/v1/playback/sessions/" + m.session.id, invalid, "onRecheck", {id: m.session.id, failed: true, failure: classified, seq: nextSeq("recheck")})
end sub

function trimText(value as dynamic) as string
    if value = invalid then return ""
    if getInterface(value, "ifString") = invalid then return ""
    return value.trim()
end function

' Extracts an explicit stop reason / owner message if carried directly on an error or payload object.
function explicitStopReason(obj as dynamic) as string
    if obj = invalid or type(obj) <> "roAssociativeArray" then return ""
    for each key in ["stop_reason", "stopReason"]
        s = trimText(obj[key])
        if s <> "" then return s
    end for
    if obj.end <> invalid and type(obj.end) = "roAssociativeArray"
        for each key in ["message", "stop_reason", "stopReason"]
            s = trimText(obj.end[key])
            if s <> "" then return s
        end for
    end if
    if obj.details <> invalid and type(obj.details) = "roAssociativeArray"
        for each key in ["stop_reason", "stopReason", "message"]
            s = trimText(obj.details[key])
            if s <> "" then return s
        end for
    end if
    return ""
end function

' Shared lease/session error classifier for onProgress, onRecheck (GET), onChanged, onSeekAnswer, and onFailureAnswer.
' Returns {action: "none"|"fail"|"restart", title: string, message: string, fetchEnded: boolean}.
function sessionLeaseOutcome(result as object, isLive as boolean) as object
    fallback = "This title could not be played on this TV."
    if isLive then fallback = "This channel could not be played on this TV."
    if result.ok and result.data <> invalid and result.data.state = "ended"
        title = "Playback failed"
        reason = ""
        message = ""
        if result.data.end <> invalid and type(result.data.end) = "roAssociativeArray"
            reason = trimText(result.data.end.reason)
            message = trimText(result.data.end.message)
            if message = "" then message = trimText(result.data.end.stop_reason)
            if message = "" then message = trimText(result.data.end.stopReason)
        end if
        if message = "" then message = explicitStopReason(result.data)
        if reason = "terminated" or (result.data.end <> invalid and (trimText(result.data.end.stop_reason) <> "" or trimText(result.data.end.stopReason) <> ""))
            title = "Playback stopped"
            if message = "" then message = "The server owner stopped this playback."
        else if message = ""
            if isLive then message = "This channel stopped playing." else message = "This playback session ended."
        end if
        return {action: "fail", title: title, message: message, fetchEnded: false}
    end if
    if result.status = 403
        stopMsg = explicitStopReason(result.error)
        if stopMsg = "" then stopMsg = explicitStopReason(result.data)
        if stopMsg <> "" then return {action: "fail", title: "Playback stopped", message: stopMsg, fetchEnded: false}
        message = ""
        if result.error <> invalid then message = trimText(result.error.message)
        if message = "" then message = "You can’t play this right now."
        return {action: "fail", title: "Playback failed", message: message, fetchEnded: false}
    end if
    if result.status = 410
        stopMsg = explicitStopReason(result.error)
        if stopMsg = "" then stopMsg = explicitStopReason(result.data)
        if stopMsg <> "" then return {action: "fail", title: "Playback stopped", message: stopMsg, fetchEnded: false}
        message = ""
        if result.error <> invalid then message = trimText(result.error.message)
        if message = ""
            if isLive then message = "This channel stopped playing." else message = "This playback session ended."
        end if
        return {action: "fail", title: "Playback failed", message: message, fetchEnded: true}
    end if
    if result.status = 404
        return {action: "restart", title: "Playback failed", message: fallback, fetchEnded: false}
    end if
    return {action: "none", title: "", message: "", fetchEnded: false}
end function

function handleSessionLease(result as object, allowEndedFetch = true as boolean) as boolean
    outcome = sessionLeaseOutcome(result, m.live = true)
    if outcome.action = "none" then return false
    if outcome.action = "fail"
        ' HTTP 410 session_ended on PUT /progress or PATCH omits the owner's custom stop message;
        ' read GET /v1/playback/sessions/{id} once to retrieve end.reason and end.message.
        if allowEndedFetch and outcome.fetchEnded = true and m.session <> invalid and m.session.id <> invalid and m.session.id <> ""
            sid = m.session.id
            if m.fetchingEndedId <> sid
                m.fetchingEndedId = sid
                if m.report <> invalid then m.report.control = "stop"
                if m.tick <> invalid then m.tick.control = "stop"
                if m.video <> invalid then m.video.control = "stop"
                api("GET", "/v1/playback/sessions/" + sid, invalid, "onSessionEndedRead", {id: sid, fallback: outcome.message, title: outcome.title})
            end if
            return true
        end if
        m.fetchingEndedId = invalid
        m.session = invalid
        fail(outcome.message, outcome.title)
        return true
    end if
    ' 404: session vanished (e.g. server restarted) — restart cleanly up to 2 times.
    if m.restarts = invalid then m.restarts = 0
    if m.restarts >= 2
        m.fetchingEndedId = invalid
        m.session = invalid
        fail(outcome.message, outcome.title)
        return true
    end if
    m.restarts = m.restarts + 1
    m.report.control = "stop"
    if m.live <> true
        at = m.video.position
        if at <= 0 and m.last > 0 then at = m.last
        m.resumeAt = int(at * 1000)
    end if
    m.fetchingEndedId = invalid
    m.session = invalid
    m.startKey = invalid
    m.video.control = "stop"
    start()
    return true
end function

sub onSessionEndedRead(event as object)
    ctx = eventCtx(event)
    if m.ended or ctx = invalid or m.fetchingEndedId <> ctx.id then return
    m.fetchingEndedId = invalid
    m.session = invalid
    result = event.getData()
    if result.ok and result.data <> invalid and result.data.state = "ended"
        outcome = sessionLeaseOutcome(result, m.live = true)
        fail(outcome.message, outcome.title)
        return
    end if
    title = "Playback failed"
    if ctx.title <> invalid and ctx.title <> "" then title = ctx.title
    fail(ctx.fallback, title)
end sub

' The session as the server has it now. A newer stream than the one loaded is played from where
' the picture was. Otherwise, transient network/HTTP failures retry in place with backoff without
' poisoning the route; media/format/engine failures report their canonical code so the server can
' re-plan (including live channel fallback when supported).
sub onRecheck(event as object)
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    if m.session = invalid or m.ended or ctx.id <> m.session.id then return
    if ctx.seq <> invalid and ctx.seq <> curSeq("recheck") then return
    if handleSessionLease(result, false) then return
    if result.ok and result.data <> invalid and result.data.presentation <> invalid and result.data.presentation.generation <> m.presentation.generation
        m.session = result.data
        m.escalatedNetwork = false
        p = m.session.presentation
        if m.live <> true then p.startPositionMs = int(m.last * 1000)
        load(p)
        return
    end if
    if ctx.failed <> true then return
    failure = ctx.failure
    if failure = invalid
        errInfo = invalid
        if m.video <> invalid then errInfo = m.video.errorInfo
        failure = classifyVideoError(m.video.errorCode, m.video.errorMsg, errInfo, m.hasPlayed = true, false)
    end if
    if failure.reportToServer <> true or not result.ok
        logApp("warn", "playback", "transient retry " + m.tries.toStr() + ": " + failure.code)
        m.retry.duration = retryBackoffSeconds(m.tries)
        m.retry.control = "start"
        return
    end if
    patchBody = {failure: {code: failure.code, detail: failure.detail}}
    if m.live <> true then patchBody.positionMs = int(m.last * 1000)
    api("PATCH", "/v1/playback/sessions/" + m.session.id, patchBody, "onFailureAnswer", {id: m.session.id, seq: curSeq("recheck")})
end sub

sub onFailureAnswer(event as object)
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    if m.session = invalid or m.ended or ctx.id <> m.session.id then return
    if ctx.seq <> invalid and ctx.seq <> curSeq("recheck") then return
    if handleSessionLease(result) then return
    if result.ok and result.data <> invalid and result.data.presentation <> invalid
        nextP = result.data.presentation
        replaced = (nextP.url <> m.presentation.url) or (nextP.generation <> invalid and m.presentation.generation <> invalid and nextP.generation <> m.presentation.generation)
        m.session = result.data
        m.presentation = nextP
        if replaced
            m.escalatedNetwork = false
            reload(false)     ' a replacement stream (VOD or live fallback): play it fresh
            return
        end if
    end if
    if m.tries >= 6
        if m.live = true then fail("This channel could not be played on this TV.") else fail("This title could not be played on this TV.")
        return
    end if
    m.retry.duration = retryBackoffSeconds(m.tries)
    m.retry.control = "start"
end sub

sub reload(keepPlayed = true as boolean)
    if m.session = invalid or m.ended then return
    p = m.presentation
    if m.live <> true then p.startPositionMs = int(m.last * 1000)
    load(p, false, keepPlayed)
end sub

sub load(p as object, chosenSubtitle = false as boolean, keepPlayed = false as boolean)
    nextSeq("recheck")
    stopStall()
    if m.retry <> invalid then m.retry.control = "stop"
    if m.again <> invalid then m.again.control = "stop"
    m.atEof = false
    m.seekInFlight = false
    m.changeInFlight = false
    m.stoppedForChange = false
    content = createObject("roSGNode", "ContentNode")
    content.url = m.global.origin + p.url
    content.streamFormat = streamFormat(p)
    content.title = m.top.findNode("title").text
    if left(lcase(content.url), 8) = "https://" then content.httpCertificatesFile = "common:/certs/ca-bundle.crt"
    ' a live stream with no place asked for starts at its live edge: its lag is measured when it plays
    m.atLiveEdge = (m.live = true and (p.startPositionMs = invalid or p.startPositionMs = 0))
    if p.startPositionMs <> invalid and p.startPositionMs > 0
        startSec = p.startPositionMs / 1000
        if m.live <> true and m.duration <> invalid and m.duration > 4 and startSec > m.duration - 2 then startSec = m.duration - 2
        content.playStart = startSec
        m.last = startSec
        if m.live <> true
            m.seekTarget = startSec
            m.seekFrom = 0.0
            m.seekSettleUntil = UpTime(0) + 12
        end if
    else
        m.seekTarget = -1.0
        m.seekSettleUntil = 0
    end if
    m.loadedAt = m.last
    ' every text subtitle the server offers beside this stream, as WebVTT
    subTracks = buildSubtitleTracks(p)
    m.loadedSubtitleUrls = {}
    for each t in subTracks
        if t.TrackName <> invalid and t.TrackName <> "" then m.loadedSubtitleUrls[t.TrackName] = true
    end for
    content.subtitleTracks = subTracks
    m.presentation = p
    if m.live = true and m.liveWindow <> (streamFormat(p) = "hls")
        m.liveWindow = (streamFormat(p) = "hls")
        makeButtons(false, false)
    end if
    m.loading = true        ' until the picture runs, a wait is "Getting ready", not "Catching up"
    if not keepPlayed then m.hasPlayed = false
    m.video.content = content
    m.video.control = "play"
    drawSubtitle(p, chosenSubtitle)
end sub

' Time spent actually playing (not paused, buffering or jumping), which the server counts as
' viewing time and needs before a play shows in history.
sub clockState()
    playing = (m.video.state = "playing")
    if playing and not m.clockRunning
        m.clock.mark()
    else if not playing and m.clockRunning
        m.playedMs = m.playedMs + m.clock.totalMilliseconds()
    end if
    m.clockRunning = playing
end sub

function playClock() as integer
    total = m.playedMs
    if m.clockRunning then total = total + m.clock.totalMilliseconds()
    return total
end function

' The stop carries the final place and the viewing time with the session's progress token, so the
' server saves both in one step, however the last progress report fared.
function finalReport(positionMs as integer) as object
    body = {positionMs: positionMs}
    if m.session.progressToken <> invalid
        body.progressToken = m.session.progressToken
        body.playClockMs = playClock()
    end if
    return body
end function

function reportedPosition() as float
    if m.atEof = true and m.duration <> invalid and m.duration > 0 then return m.duration
    if m.seekTarget <> invalid and m.seekTarget >= 0 then return m.seekTarget
    at = 0.0
    if m.video <> invalid and m.video.position <> invalid then at = m.video.position
    if (at <= 0 or m.loading = true) and m.last <> invalid and m.last > 0 then return m.last
    return at
end function

function seekSettled(at as float) as boolean
    if m.seekTarget = invalid or m.seekTarget < 0 then return true
    if m.seekInFlight = true then return false
    if m.seekSettleUntil <> invalid and m.seekSettleUntil > 0 and UpTime(0) >= m.seekSettleUntil then return true
    origin = 0.0
    if m.seekFrom <> invalid then origin = m.seekFrom
    tol = abs(m.seekTarget - origin) * 0.4
    if tol < 2.0 then tol = 2.0
    if tol > 15.0 then tol = 15.0
    if abs(at - m.seekTarget) <= tol then return true
    if m.duration <> invalid and m.duration > 0 and m.seekTarget >= m.duration - 10 and at >= m.duration - 15 then return true
    return false
end function

sub sendProgress()
    if m.session = invalid then return
    if m.seekInFlight = true or m.changeInFlight = true then return
    state = "playing"
    if m.video.state = "paused" then state = "paused"
    if m.video.state = "buffering" then state = "buffering"
    if m.atEof = true then state = "paused"      ' the title is over: a card waiting for an answer is not playing
    at = reportedPosition()
    api("PUT", "/v1/playback/sessions/" + m.session.id + "/progress", {state: state, positionMs: int(at * 1000), playClockMs: playClock()}, "onProgress", {id: m.session.id})
end sub

sub onProgress(event as object)
    result = event.getData()
    if m.session = invalid or event.getRoSGNode().ctx.id <> m.session.id then return
    if handleSessionLease(result) then return
    if m.changeInFlight = true then return
    if result.ok and result.data <> invalid and result.data.generation <> invalid and result.data.generation <> m.presentation.generation
        ' the server moved this title to another stream by itself: read the session and play that
        api("GET", "/v1/playback/sessions/" + m.session.id, invalid, "onRecheck", {id: m.session.id, failed: false, seq: nextSeq("recheck")})
    end if
end sub

' Stop the session with where the picture got to, and hand the screen back. `opens` is what the scene
' opens once this player is gone: closing takes the player down before the next line here runs, so
' anything asked for after it would never be heard.
sub leave(tell as boolean, opens = invalid as dynamic)
    if m.ended then return
    m.ended = true
    nextSeq("start")
    nextSeq("caps")
    nextSeq("queue")
    nextSeq("queueCreate")
    nextSeq("groupItem")
    m.sheetOpen = false
    if m.miniGuide <> invalid
        m.miniGuide.visible = false
        m.miniGuide.active = false
    end if
    if m.confirm <> invalid then m.confirm.visible = false
    if m.notice <> invalid
        m.notice.visible = false
        m.notice.active = false
    end if
    if m.prompt <> invalid
        m.prompt.visible = false
        m.prompt.active = false
    end if
    if m.upNext <> invalid then m.upNext.visible = false
    if m.unRow <> invalid then m.unRow.active = false
    if m.undo <> invalid then m.undo.visible = false
    if m.undoRow <> invalid then m.undoRow.active = false
    if m.finished <> invalid then m.finished.visible = false
    if m.finRow <> invalid then m.finRow.active = false
    if m.finStars <> invalid then m.finStars.active = false
    if m.finRelated <> invalid then m.finRelated.active = false
    for each timer in [m.report, m.tick, m.hide, m.settle, m.again, m.retry, m.stall, m.top.findNode("count"), m.top.findNode("sleep"), m.top.findNode("follow"), m.top.findNode("unattended")]
        if timer <> invalid then timer.control = "stop"
    end for
    m.stallArmed = false
    busy(invalid)
    if m.group <> invalid
        ' this member is no longer watching along: the group hears where they stopped
        m.group.report = {state: "paused", positionMs: m.last * 1000}
        stopFollowing()
    end if
    if tell then stopSession()
    restoreCaptionMode()
    m.video.control = "stop"
    releasePlayerResources()
    m.fetchingEndedId = invalid
    m.session = invalid
    publishPlaybackState("ended", false)
    m.top.opensNext = opens
    m.top.stopReply = m.stopReply      ' Home is right only once the server has this place
    m.top.closed = true
end sub

'' Ends the session with where the picture got to and the viewing time.
sub stopSession()
    nextSeq("start")
    nextSeq("change")
    nextSeq("seek")
    nextSeq("recheck")
    m.seekInFlight = false
    m.changeInFlight = false
    m.stoppedForChange = false
    stopStall()
    m.report.control = "stop"
    m.tick.control = "stop"
    m.startKey = invalid
    if m.session = invalid then return
    at = int(reportedPosition() * 1000)
    m.video.control = "stop"
    m.stopReply = api("DELETE", "/v1/playback/sessions/" + m.session.id, finalReport(at), "onStopped")
    m.session = invalid
end sub

sub onStopped()
end sub

sub onVideoState()
    clockState()
    state = m.video.state
    if state = "finished"
        stopStall()
        ' the end of the title, or a stream that stopped short of it: if playback never started
        ' (m.hasPlayed <> true), a finished event is always a premature failure, never completion.
        if m.changeInFlight = true then return
        m.seekInFlight = false
        if m.live <> true and m.hasPlayed = true and (m.duration <= 0 or m.last >= m.duration - 5) then ended() else again(true)
    else if state = "error"
        stopStall()
        again(false)
    else if state = "playing"
        stopStall()
        m.loading = false
        m.hasPlayed = true
        m.restarts = 0
        if m.retry <> invalid then m.retry.control = "stop"
        if m.top.ready <> true then m.top.ready = true
        if m.video.duration > 0 then m.duration = m.video.duration
        ' at the live edge the picture sits a little behind the playlist's end: that much counts as live
        if m.live = true and m.atLiveEdge = true and m.video.duration > 0
            m.liveLag = m.video.duration - m.video.position
            if m.liveLag < 0 then m.liveLag = 0
            m.atLiveEdge = false
        end if
        if m.live <> true and m.presentation <> invalid then drawSubtitle(m.presentation, false)
        busy(invalid)
        if m.controls.visible
            m.hide.control = "stop"
            m.hide.control = "start"
        end if
        publishPlaybackState("playing", false)
        paint()
    else if state = "buffering"
        if m.loading = true then busy("Getting ready…") else busy("Catching up…")
        armStall()
        paint()
    else
        stopStall()
        if state = "paused" then publishPlaybackState("paused", false)
        paint()
    end if
end sub

' Playback failed / stopped (states frame 11): hides the HUD so Try again never overlaps the
' seek bar or timestamps; focus starts on Try again, which picks up at the saved place; Back leaves.
sub fail(message as string, title = "Playback failed" as string)
    busy(invalid)
    stopStall()
    for each timer in [m.report, m.tick, m.hide, m.retry, m.again, m.settle]
        timer.control = "stop"
    end for
    restoreCaptionMode()
    m.video.control = "stop"
    m.failed = true
    m.fetchingEndedId = invalid
    ' an answer still on its way belongs to the play that failed; Try again asks with a new key
    nextSeq("start")
    nextSeq("caps")
    m.startKey = invalid
    closeOptions()
    if m.miniGuide <> invalid
        m.miniGuide.visible = false
        m.miniGuide.active = false
    end if
    if m.tools <> invalid then m.tools.visible = true
    if m.confirm <> invalid then m.confirm.visible = false
    stopCard()
    hidePrompt()
    hideUndo()
    cancelScrub()
    if m.controls <> invalid then m.controls.visible = false
    if m.ring <> invalid then m.ring.visible = false
    ' live has no place to keep: Try again joins the channel live
    if m.last > 0 and m.live <> true
        trimmed = message.trim()
        if trimmed <> ""
            tail = right(trimmed, 1)
            if tail <> "." and tail <> "!" and tail <> "?" then trimmed = trimmed + "."
            message = trimmed + " Your place is saved at " + clockText(m.last) + ", so Try again picks up right there."
        else
            message = "Your place is saved at " + clockText(m.last) + ", so Try again picks up right there."
        end if
    end if
    m.notice.icon = "warning"
    m.notice.title = title
    m.notice.body = message
    logApp("error", "playback", "failed: item " + m.top.item.id + ", Roku Video error " + m.video.errorCode.toStr())
    m.notice.buttons = [{id: "retry", text: "Try again", icon: "refresh"}]
    m.notice.visible = true
    m.notice.active = true
    publishPlaybackState("failed", true)
    if m.top.ready <> true then m.top.ready = true
end sub

sub onNotice(event as object)
    if event.getData() <> "retry" then return
    m.notice.visible = false
    m.notice.active = false
    m.failed = false
    m.fetchingEndedId = invalid
    m.controls.visible = false
    hideTrickplay(false)
    m.tries = 0
    if m.session <> invalid
        ' the failed session is ended with where it got to; a new one starts there
        api("DELETE", "/v1/playback/sessions/" + m.session.id, finalReport(int(m.last * 1000)), "onStopped")
        m.session = invalid
    end if
    if m.last > 0 then m.resumeAt = int(m.last * 1000)
    takeFocus()
    start()
end sub

' --- Skip intro, recap and credits -----------------------------------------------------------

' The segment playing now that the viewer has not put away (the server's markers, from
' playback-options), or invalid. It stops half a second before its end: nothing is left to skip.
function activeMarker(at as float) as dynamic
    if m.options = invalid or m.options.markers = invalid then return invalid
    for each marker in m.options.markers
        if at >= marker.startMs / 1000 and at < marker.endMs / 1000 - 0.5 and m.dismissed[marker.id] <> true and skipMode(marker.type) <> "off" then return marker
    end for
    return invalid
end function

' Shows, changes or puts away the prompt for where the picture is.
sub updatePrompt()
    if m.live = true or m.group <> invalid then return     ' a skip would take one member out of step
    if m.failed or m.ended or m.session = invalid then return
    ' a stream being loaded or a jump not landed yet reads as 0 or the old place: no segment is there
    if m.loading = true or m.seekInFlight = true or (m.seekTarget <> invalid and m.seekTarget >= 0) then return
    at = m.video.position
    if m.cardMode = "end" or m.cardMode = "count" or m.cardMode = "still" then return
    marker = activeMarker(at)
    if marker <> invalid and skipMode(marker.type) = "auto" and marker.automaticSafe = true
        autoSkip(marker)
        return
    end if
    key = ""
    if marker <> invalid then key = marker.id
    ' Up next: during closing credits, or an episode's last 30 seconds when it has none marked
    closing = marker <> invalid and (marker.type = "credits" or marker.type = "outro") and marker.startMs / 1000 >= m.duration / 2
    tail = m.top.item.kind = "episode" and m.duration >= 600 and at >= m.duration - 30 and at < m.duration - 1
    if m.next <> invalid and (closing or (tail and marker = invalid)) and m.dismissed["next"] <> true and not passoutCheckDue() then key = "next"
    if key = "next" and m.cardMode = "offer" and not m.counting then offerWhen(m.duration - at)
    if key = m.promptKey then return
    m.promptKey = key
    if key = "next"
        if not closing then marker = invalid
        showUpNext(marker, "offer")
        offerWhen(m.duration - at)
        ' "Start the next episode during the credits": only credits the server is sure of, and
        ' never when a scene follows them
        if marker <> invalid and pref("playback.autoplayNext") = true and pref("playback.startNextDuringCredits") = true and marker.automaticSafe = true and marker.endMs / 1000 >= m.duration - 3
            countDown(int(pref("playback.upNextCountdownMs") / 1000))
        end if
        focusPrompt()
        return
    end if
    stopCard()
    if marker = invalid
        hidePrompt()
        return
    end if
    words = {intro: "Skip intro", recap: "Skip recap", credits: "Skip credits", outro: "Skip outro", commercial: "Skip ad"}
    text = words[marker.type]
    if text = invalid then text = "Skip"
    m.prompt.buttons = [{id: "skip", text: text, icon: ""}]
    placePrompt()
    m.prompt.visible = true
    focusPrompt()
end sub

' Right-aligned at the frame's prompt place.
sub placePrompt()
    f = frames().player
    width = m.prompt.boundingRect().width
    m.prompt.translation = [m.f.right - width, m.f.promptBottom - 72]
end sub

' The prompt takes focus by itself only while no control or modal overlay has it (the overlay is down).
sub focusPrompt()
    if m.controls.visible or m.failed or m.ended or m.sheetOpen = true then return
    if m.miniGuide <> invalid and m.miniGuide.visible then return
    if m.confirm <> invalid and m.confirm.visible then return
    if m.notice <> invalid and m.notice.visible then return
    if m.finished <> invalid and m.finished.visible then return
    if not playerInFocusChain() then return
    if m.undo <> invalid and m.undo.visible
        if m.unRow <> invalid then m.unRow.active = false
        if m.prompt <> invalid then m.prompt.active = false
        m.undoRow.active = true
    else if m.upNext <> invalid and m.upNext.visible
        if m.undoRow <> invalid then m.undoRow.active = false
        if m.prompt <> invalid then m.prompt.active = false
        m.unRow.active = true
    else if m.prompt <> invalid and m.prompt.visible
        if m.undoRow <> invalid then m.undoRow.active = false
        if m.unRow <> invalid then m.unRow.active = false
        m.prompt.active = true
    end if
end sub

' The card's last line while the credits run: when the next title will start by itself, if it will.
sub offerWhen(left as float)
    if pref("playback.autoplayNext") <> true
        setWhen("", "")
        return
    end if
    setWhen("Starts in", clockText(left + pref("playback.upNextCountdownMs") / 1000))
end sub

' The card's last line: its words in grey and the time after them in white.
sub setWhen(words as string, time as string)
    when = m.top.findNode("unWhen")
    if when.text = words and m.top.findNode("unWhenTime").text = time and not m.counting then return
    when.text = words
    m.top.findNode("unWhenTime").text = time
    layoutCard()
end sub

sub onPrompt(event as object)
    which = event.getData()
    if which = "next" or which = "still"
        advance("next")
        return
    else if which = "credits"
        ' Watch credits: the card goes away for this title
        m.dismissed["next"] = true
        stopCard()
        m.promptKey = ""
        if not hasPlayerFocus() then takeFocus()
        if m.controls <> invalid and m.controls.visible then paint()
        return
    end if
    marker = activeMarker(m.video.position)
    hadControls = (m.controls <> invalid and m.controls.visible)
    stopCard()
    hidePrompt()
    m.promptKey = ""
    if not hasPlayerFocus() then takeFocus()
    if marker = invalid
        if hadControls then paint()
        return
    end if
    skipTo(marker)
    if hadControls
        raise()
    else
        lower()
    end if
end sub

' --- the profile's playback settings --------------------------------------------------------

' What the server's settings are until the profile's own arrive (GET /v1/preferences, the same
' values the other apps and the Settings screen read).
function playbackDefaults() as object
    return {"playback.autoplayNext": true, "playback.upNextCountdownMs": 10000, "playback.startNextDuringCredits": false, "playback.introSkip": "ask", "playback.creditsSkip": "ask", "playback.recapSkip": "ask", "playback.skipBackMs": 10000, "playback.skipForwardMs": 30000}
end function

function pref(key as string) as dynamic
    if m.prefs <> invalid and m.prefs[key] <> invalid then return m.prefs[key]
    return playbackDefaults()[key]
end function

sub onPrefs(event as object)
    result = event.getData()
    if result.ok and result.data.effective <> invalid then m.prefs = result.data.effective
    m.backSeconds = int(pref("playback.skipBackMs") / 1000)
    m.forwardSeconds = int(pref("playback.skipForwardMs") / 1000)
    followQueue()
end sub

' Ask each time, skip automatically, or never, for a kind of segment.
function skipMode(kind as string) as string
    if kind = "intro" then return pref("playback.introSkip")
    if kind = "recap" then return pref("playback.recapSkip")
    if kind = "credits" or kind = "outro" then return pref("playback.creditsSkip")
    return "ask"
end function

' "Still watching?" is the server's decision, sent with the queue (postPlay.passoutCheckDue), as
' the other apps read it; the player keeps no rule of its own for it.
function passoutCheckDue() as boolean
    return m.queue <> invalid and m.queue.postPlay <> invalid and m.queue.postPlay.passoutCheckDue = true
end function

' --- an automatic skip, and its Undo -------------------------------------------------------

sub skipTo(marker as object)
    m.dismissed[marker.id] = true
    ' an intro or recap lands a second before it ends; closing credits land exactly where they end
    target = marker.endMs / 1000
    if marker.type <> "credits" and marker.type <> "outro" then target = target - 1
    if target < marker.startMs / 1000 then target = marker.startMs / 1000
    hidePrompt()
    m.promptKey = ""
    m.pending = target
    applySeek()
end sub

' Skipped by itself (the viewer chose Skip automatically and the server is sure of the segment):
' says so for six seconds with Undo, which goes back to where the segment began.
sub autoSkip(marker as object)
    skipTo(marker)
    m.controls.visible = false
    hideTrickplay(false)
    m.undoMarker = marker
    words = {intro: "Skipped intro", recap: "Skipped recap", credits: "Skipped credits", outro: "Skipped outro"}
    label = m.top.findNode("undoText")
    label.text = words[marker.type]
    if label.text = "" then label.text = "Skipped"
    width = label.boundingRect().width
    m.top.findNode("undoTrack").width = width
    m.undoRow.buttons = [{id: "undo", text: "Undo", icon: "restart"}]
    m.undoRow.translation = [70 + width + 28, 16]
    plateWidth = 70 + width + 28 + m.undoRow.boundingRect().width + 16
    m.top.findNode("undoPlate").width = plateWidth
    m.top.findNode("undoShrink").keyValue = [width * 1.0, 0.0]
    m.undo.translation = [m.f.right - plateWidth, m.f.promptBottom - 104]
    m.undo.visible = true
    m.top.findNode("undoRun").control = "start"
    focusPrompt()
end sub

sub onUndoRun(event as object)
    if event.getData() <> "stopped" then return
    hideUndo(true)
end sub

sub onUndo()
    hadControls = (m.controls <> invalid and m.controls.visible)
    hideUndo()
    if not hasPlayerFocus() then takeFocus()
    if m.undoMarker = invalid
        if hadControls then paint()
        return
    end if
    m.pending = m.undoMarker.startMs / 1000
    m.undoMarker = invalid
    applySeek()
    if hadControls
        raise()
    else
        lower()
    end if
end sub

' --- the wait before the next title --------------------------------------------------------

sub onCount()
    m.countLeft = m.countLeft - 1
    if m.countLeft <= 0
        m.top.findNode("count").control = "stop"
        m.counting = false
        advance("completion")
        return
    end if
    setWhen("Playing in", m.countLeft.toStr() + "s")
end sub

' Puts the Up next card away, and any count it was running.
sub stopCard()
    hadFocus = nodeInFocusChain(m.unRow)
    if m.top <> invalid
        count = m.top.findNode("count")
        if count <> invalid then count.control = "stop"
    end if
    m.counting = false
    m.cardMode = ""
    if m.upNext <> invalid then m.upNext.visible = false
    if m.unRow <> invalid then m.unRow.active = false
    restorePlayerFocus(hadFocus)
end sub

sub countDown(seconds as integer)
    m.countLeft = seconds
    m.countFrom = seconds
    count = m.top.findNode("count")
    count.control = "stop"
    count.control = "start"
    m.counting = true
    setWhen("Playing in", seconds.toStr() + "s")
end sub

' --- Live TV: the normal player with a channel in it ----------------------------------------

' A channel from the guide (tv-player frame 11): the channel's badge, the programme on now, the
' channel's name and number with Live, and the times with what follows; Record and More where the
' clock would be. There is no queue, no versions and no tracks to choose on live.
sub startLive()
    c = colours()
    item = m.top.item
    keepLineup(item)
    m.live = true
    resetTrickplay()
    m.queueAsked = true
    busy("Getting ready…")
    if ensureCapabilitiesBeforePlay(true) then return
    now = createObject("roDateTime").asSeconds()
    m.liveProgramme = invalid
    following = invalid
    if item.programmes <> invalid
        for each p in item.programmes
            if m.liveProgramme <> invalid and following = invalid then following = p
            if isoSeconds(p.startsAt) <= now and now < isoSeconds(p.endsAt) then m.liveProgramme = p
        end for
    end if
    title = item.channel.name
    times = ""
    if m.liveProgramme <> invalid
        title = m.liveProgramme.title
        times = timeOfDay(isoSeconds(m.liveProgramme.startsAt) - now) + " to " + timeOfDay(isoSeconds(m.liveProgramme.endsAt) - now)
        if following <> invalid then times = times + "   Then " + following.title
    end if
    ' the words start after the badge
    mark = m.top.findNode("liveMark")
    mark.size = 64
    mark.channel = item.channel
    mark.translation = [m.f.left, m.f.top - 2]
    mark.visible = true
    x = m.f.liveTextX
    m.top.findNode("title").text = title
    m.top.findNode("title").translation = [x, m.f.top]
    m.top.findNode("title").width = 1300 - (x - m.f.left)
    code = m.top.findNode("code")
    code.text = item.channel.name + "   " + item.channel.number
    code.translation = [x, m.f.top + 54]
    setType(code, "metaStrong", c.text)
    live = m.top.findNode("sub")
    live.text = "Live"
    live.color = c.danger
    live.translation = [x + code.boundingRect().width + 16, m.f.top + 54]
    setType(m.top.findNode("times"), "meta", c.textSecondary)
    m.top.findNode("times").text = times
    m.top.findNode("times").translation = [x, m.f.top + 90]
    m.top.findNode("clock").visible = false
    m.top.findNode("ends").visible = false
    m.liveChannel = item.channel
    m.liveBooking = invalid
    m.liveCanRecord = false
    drawTools()
    ' whether this programme can be recorded here, and whether it already is
    if m.liveProgramme <> invalid then api("GET", "/v1/live/programmes/" + m.liveProgramme.id, invalid, "onLiveProgramme", {id: m.liveProgramme.id})
    m.top.findNode("waitTitle").text = item.channel.name
    setType(m.top.findNode("goLiveText"), "nav", c.text)
    m.top.findNode("goLivePlate").width = m.top.findNode("goLiveText").boundingRect().width + 60
    m.top.findNode("goLive").translation = [m.f.right - m.top.findNode("goLivePlate").width, m.f.timeY - 10]
    makeButtons(false, false)
    busy("Getting ready…")
    if m.startKey = invalid then m.startKey = createObject("roDeviceInfo").getRandomUUID()
    api("POST", "/v1/playback/sessions", {channel: item.channel.id}, "onSession", {seq: nextSeq("start"), key: m.startKey}, false, m.startKey)
end sub

function isoSeconds(iso as string) as integer
    t = createObject("roDateTime")
    t.fromISO8601String(iso)
    return t.asSeconds()
end function

' The guide's lineup and the channels either side of this one, taken once a tune. Reading `item` copies
' the whole lineup with its programmes, so nothing that paints or loops may read it from the field.
sub keepLineup(item as object)
    m.lineup = item.lineup
    m.channelUp = invalid
    m.channelDown = invalid
    if m.lineup = invalid or m.lineup.count() < 2 then return
    count = m.lineup.count()
    id = item.channel.id
    for i = 0 to count - 1
        if m.lineup[i].channel.id = id
            m.channelUp = m.lineup[(i + 1) mod count]
            m.channelDown = m.lineup[(i - 1 + count) mod count]
            return
        end if
    end for
end sub

' The channel beside this one in the guide's lineup: +1 up (the higher number), -1 down.
function neighbour(stepBy as integer) as dynamic
    if stepBy > 0 then return m.channelUp
    return m.channelDown
end function

sub changeChannel(stepBy as integer)
    tune(neighbour(stepBy))
end sub

sub tune(row as dynamic)
    if row = invalid then return
    stopSession()
    m.liveCaptions = false
    m.captionsOn = false
    restoreCaptionMode()
    hideNote()
    m.top.item = {kind: "channel", id: row.channel.id, title: row.channel.name, channel: row.channel, programmes: row.programmes, lineup: m.lineup}
    fresh()
    m.focus = m.playIndex
    startLive()
end sub

' How far behind live the picture is: Roku counts a live stream's duration up to its live edge.
' How far behind live the picture is, less the player's own lag at the live edge (measured when it
' last started playing there), as the native player reads it. While paused Roku may stop reading the
' playlist, so its duration stands still: the time paused that the duration did not count is added
' (walk batch-r6-07 saw "1 min behind live" unchanged after a minute's pause).
function liveBehind() as float
    behind = 0
    if m.video.duration > 0 then behind = m.video.duration - m.video.position
    if m.liveLag <> invalid then behind = behind - m.liveLag
    if m.video.state <> "paused"
        m.pausedAt = invalid
    else if m.pausedAt = invalid
        m.pausedAt = UpTime(0)
        m.pausedDuration = m.video.duration
    else
        unseen = (UpTime(0) - m.pausedAt) - (m.video.duration - m.pausedDuration)
        if unseen > 0 then behind = behind + unseen
    end if
    if behind < 0 then behind = 0
    return behind
end function

' Go to live: Roku's own seek to the playable live edge (its streaming specification: a seek past the
' end lands there), with focus back on Play/Pause.
sub goLive()
    if m.presentation = invalid then return
    m.atLiveEdge = true
    m.video.seek = 999999.0
    m.focus = m.playIndex
    raise()
end sub

' The live bar spans the programme: played up to where the picture is, a red mark at live, and the
' time row says the picture's time and how far behind live it is.
sub paintLive()
    c = colours()
    now = createObject("roDateTime").asSeconds()
    behind = liveBehind()
    ' how far behind, and Go to live, as the native player has them (more than 30 s; more than 5 s),
    ' whether or not the guide knows what is on
    text = timeOfDay(-int(behind))
    minutes = int(behind / 60 + 0.5)
    if minutes < 1 then minutes = 1
    if behind > 30 then text = text + "   " + minutes.toStr() + " min behind live"
    m.top.findNode("at").text = text
    m.top.findNode("left").text = ""
    goLiveNode = m.top.findNode("goLive")
    goLiveNode.visible = behind > 5
    if not goLiveNode.visible and m.focus = -1 then m.focus = m.playIndex
    paintGoLive(c, goLiveNode)
    paintTools()
    if m.liveProgramme = invalid then return
    s = isoSeconds(m.liveProgramme.startsAt)
    e = isoSeconds(m.liveProgramme.endsAt)
    at = now - behind
    m.knobRing.visible = false
    ' a skip waiting to land shows where it will land
    if m.pending >= 0 and m.video.duration > 0 then at = now - (m.video.duration - m.pending)
    x = barX(at - s, e - s)
    m.knob.translation = [x - m.knob.width / 2, m.f.barY + 4 - m.knob.height / 2]
    ' with a window to go back in, the blue stretch runs from the window's oldest moment to the picture
    from = m.f.left
    if m.liveWindow = true and m.video.duration > 0 then from = barX(now - m.video.duration - s, e - s)
    if from > x then from = x
    m.played.translation = [from, m.played.translation[1]]
    m.played.width = x - from
    m.ahead.visible = false
    m.was.visible = false
    edge = m.top.findNode("edge")
    edge.translation = [barX(now - s, e - s) - 2, m.f.barY - 7]
    edge.visible = true
    m.top.findNode("ends").text = "Ends " + timeOfDay(e - now)
end sub

sub paintGoLive(c as object, goLiveNode as object)
    on = (m.focus = -1 and hudHasFocus())
    if on then m.top.findNode("goLivePlate").blendColor = c.glassOn else m.top.findNode("goLivePlate").blendColor = c.glass
    pillRing = m.top.findNode("pillRing")
    if on
        out = metrics().focusSpread + 6
        node = m.top.findNode("goLivePlate")
        pillRing.translation = [goLiveNode.translation[0] - out, m.f.timeY - 10 - out]
        pillRing.width = node.width + out * 2
        pillRing.height = 48 + out * 2
        pillRing.visible = true
    end if
end sub

' Record (Recording once booked) and More, from the right edge on the top line. Recording can be
' pressed only when this profile may cancel or stop it; More always opens the programme's sheet.
sub drawTools()
    m.tools.removeChildrenIndex(m.tools.getChildCount(), 0)
    m.toolSpecs = []
    if m.liveCanRecord
        b = m.liveBooking
        if b = invalid
            m.toolSpecs.push({kind: "record", text: "Record", focusable: true})
        else
            m.toolSpecs.push({kind: "booked", text: "Recording", focusable: (b.state = "scheduled" and b.mayCancel = true) or (b.state = "recording" and b.mayChange = true)})
        end if
    end if
    m.toolSpecs.push({kind: "more", text: "", focusable: true})
    right = m.f.right
    for i = m.toolSpecs.count() - 1 to 0 step -1
        spec = m.toolSpecs[i]
        node = m.tools.createChild("Button")
        if spec.kind = "more" then node.icon = "more" else node.dot = true
        node.text = spec.text
        right = right - node.buttonWidth
        node.translation = [right, m.f.top - 6]
        right = right - 16
        spec.node = node
    end for
    if m.toolFocus >= m.toolSpecs.count() or not m.toolSpecs[m.toolFocus].focusable then m.toolFocus = m.toolSpecs.count() - 1
end sub

sub paintTools()
    hudFocused = hudHasFocus()
    for i = 0 to m.toolSpecs.count() - 1
        m.toolSpecs[i].node.on = (m.focus = -2 and i = m.toolFocus and hudFocused)
    end for
end sub

sub onLiveProgramme(event as object)
    result = event.getData()
    if not result.ok or m.liveProgramme = invalid or event.getRoSGNode().ctx.id <> m.liveProgramme.id then return
    m.liveCanRecord = (result.data.canRecord = true and m.liveChannel.kind = "source")
    m.liveBooking = result.data.recording
    if m.liveBooking <> invalid and m.liveBooking.state <> "scheduled" and m.liveBooking.state <> "recording" then m.liveBooking = invalid
    drawTools()
    paint()
end sub

sub pressTool(kind as string)
    p = m.liveProgramme
    if kind = "record"
        api("POST", "/v1/dvr/recordings", {programme: p.id}, "onLiveRecorded", {id: p.id})
    else if kind = "booked"
        m.hide.control = "stop"       ' the controls stay up under the question
        m.confirm.model = recordingConfirm(p.title, m.liveBooking)
        paint()
    else
        openMore()
    end if
end sub

' Booked (tv-player frame 11, below): the button says Recording and a note drops under it.
sub onLiveRecorded(event as object)
    result = event.getData()
    if m.liveProgramme = invalid or event.getRoSGNode().ctx.id <> m.liveProgramme.id then return
    if not result.ok
        showNote(result.error.message)
        return
    end if
    m.liveBooking = result.data
    drawTools()
    showNote("Recording scheduled: " + m.liveProgramme.title)
    raise()
end sub

sub showNote(text as string)
    note = m.top.findNode("recNote")
    note.text = text
    note.show = true
end sub

sub hideNote()
    m.top.findNode("recNote").show = false
end sub

sub onLiveConfirm()
    if m.confirm <> invalid then m.confirm.visible = false
    takeFocus()
    raise()
    if m.confirm.chosen <> "confirm" or m.liveBooking = invalid then return
    api("DELETE", recordingCancelPath(m.liveBooking), invalid, "onLiveCancelled", {id: m.liveBooking.id})
end sub

sub onLiveCancelled(event as object)
    if not event.getData().ok or m.liveBooking = invalid or event.getRoSGNode().ctx.id <> m.liveBooking.id then return
    m.liveBooking = invalid
    drawTools()
    paint()
end sub

' More (tv-player frame 11): the programme's sheet as the guide opens it, with Record series… and
' the channel's place in Favorites.
sub openMore()
    row = {channel: m.liveChannel, programmes: m.top.item.programmes}
    model = programmeSheet(row, m.liveProgramme, createObject("roDateTime").asSeconds())
    if m.liveCanRecord and m.liveProgramme <> invalid then model.rows.push({id: "series", text: "Record series…", icon: "repeat"})
    model.rows.push(favoriteRow(m.liveChannel))
    openSheet(model)
end sub

' A choice from More: a series rule (its channel choice first), or the channel's Favorites mark.
function liveChoice(id as string) as boolean
    if id = "series"
        api("POST", "/v1/dvr/rules?preview=true", {programme: m.liveProgramme.id}, "onLiveSeries", {id: m.liveProgramme.id})
    else if id = "rule:this" or id = "rule:any"
        api("POST", "/v1/dvr/rules", {programme: m.liveProgramme.id, anyChannel: id = "rule:any"}, "onLiveRule")
    else if id = "favorite"
        api("PUT", "/v1/live/channels/" + m.liveChannel.id + "/state", {favorite: m.liveChannel.favorite <> true, hidden: m.liveChannel.hidden = true}, "onLiveFavorite", {id: m.liveChannel.id})
        raise()
    else if id = "ok"
        raise()
        return true
    else
        return false
    end if
    return true
end function

sub onLiveSeries(event as object)
    result = event.getData()
    if m.liveProgramme = invalid or event.getRoSGNode().ctx.id <> m.liveProgramme.id then return     ' an answer for a programme no longer on
    if result.ok then openSheet(seriesSheet(result.data, m.liveChannel.name, m.liveProgramme.title)) else openSheet(notRecordedSheet(result.error.message))
end sub

sub onLiveRule(event as object)
    result = event.getData()
    if not result.ok
        openSheet(notRecordedSheet(result.error.message))
        return
    end if
    showNote("Series recording set up: " + result.data.title)
    if m.liveProgramme <> invalid then api("GET", "/v1/live/programmes/" + m.liveProgramme.id, invalid, "onLiveProgramme", {id: m.liveProgramme.id})
    raise()
end sub

sub onLiveFavorite(event as object)
    result = event.getData()
    if result.ok and event.getRoSGNode().ctx.id = m.liveChannel.id then m.liveChannel.favorite = result.data.favorite
end sub

' Guide (tv-player frame 11, second): the lineup beside the picture, with player chrome hidden.
sub openMiniGuide()
    m.hide.control = "stop"
    m.controls.visible = false
    hideTrickplay(false)
    deactivatePrompts()
    m.tools.visible = false
    m.miniGuide.lineup = m.lineup
    m.miniGuide.current = ""
    m.miniGuide.current = m.liveChannel.id
    m.miniGuide.visible = true
    m.miniGuide.active = true
end sub

sub hideMiniGuide()
    if m.miniGuide <> invalid
        m.miniGuide.visible = false
        m.miniGuide.active = false
    end if
    if m.tools <> invalid then m.tools.visible = true
    takeFocus()
end sub

sub closeMiniGuide()
    hideMiniGuide()
    if not m.ended and not m.failed and not m.finished.visible then raise()
end sub

' OK on a channel tunes it; Open the full guide leaves the player for the guide.
sub onMiniGuide(event as object)
    id = event.getData()
    if id = "guide"
        hideMiniGuide()
        leave(true)
        return
    end if
    if id = m.liveChannel.id
        closeMiniGuide()
        return
    end if
    hideMiniGuide()
    for each row in m.lineup
        if row.channel.id = id
            tune(row)
            raise()
            return
        end if
    end for
    raise()
end sub

' Roku populates availableSubtitleTracks asynchronously once the stream/container is parsed:
' for Live TV it reveals the Captions toggle; for VOD it re-matches the exact Roku TrackName.
sub onLiveTracks()
    if m.live = true
        has = (m.video.availableSubtitleTracks <> invalid and m.video.availableSubtitleTracks.count() > 0)
        if has = m.liveCaptions then return
        m.liveCaptions = has
        makeButtons(false, false)
        paint()
        return
    end if
    if m.presentation <> invalid and not m.ended then drawSubtitle(m.presentation, false)
end sub

sub toggleCaptions()
    if m.video.availableSubtitleTracks = invalid or m.video.availableSubtitleTracks.count() = 0 then return
    m.captionsOn = not m.captionsOn
    if m.captionsOn
        enableCaptionMode()
        m.video.suppressCaptions = false
        m.video.subtitleTrack = m.video.availableSubtitleTracks[0].TrackName
    else
        m.video.subtitleTrack = ""
        m.video.suppressCaptions = true
        restoreCaptionMode()
    end if
    m.pillValues = ""
    raise()
end sub

' --- the queue: Previous, Next, Up next and the end of a title ------------------------------

sub onQueue(event as object)
    result = event.getData()
    if m.ended then return
    ctx = eventCtx(event)
    if ctx <> invalid and ctx.seq <> invalid and ctx.seq <> curSeq("queueCreate") then return
    if result.ok
        m.queue = result.data.queue
        m.window = result.data.window
        followQueue()
    end if
    if m.failed = true then return
    start()     ' a play the server could not queue still plays; nothing comes after it
end sub

' What comes after (and before) the title now playing, and the transport that goes there.
sub followQueue()
    m.next = invalid
    hasPrevious = false
    if m.queue <> invalid and m.queue.current <> invalid
        m.next = queueEntry(m.window, m.queue.nextEntryId)
        hasPrevious = m.queue.current.position > 0
    end if
    makeButtons(hasPrevious, m.next <> invalid)
    m.pillValues = ""
end sub

' Next, Previous, or "this title ended": the queue moves (naming the entry it moves from, so a
' request sent twice moves once), and the title it lands on starts.
sub advance(reason as string)
    moveQueue(reason, invalid)
end sub

sub moveQueue(reason as string, entryId as dynamic)
    if m.queue = invalid or m.queue.current = invalid then return
    body = {reason: reason, fromEntryId: m.queue.current.entryId}
    if entryId <> invalid then body.entryId = entryId
    if reason = "completion" and m.session <> invalid then body.sessionId = m.session.id
    stopSession()
    hideAll()
    busy("Getting ready…")
    seq = nextSeq("queue")
    api("POST", "/v1/queues/" + m.queue.id + "/advance", body, "onAdvanced", {queueId: m.queue.id, seq: seq})
end sub

sub onAdvanced(event as object)
    result = event.getData()
    if m.ended then return
    ctx = eventCtx(event)
    if ctx <> invalid
        if ctx.seq <> invalid and ctx.seq <> curSeq("queue") then return
        if ctx.queueId <> invalid and (m.queue = invalid or ctx.queueId <> m.queue.id) then return
    end if
    if not result.ok or result.data.current = invalid
        leave(false)
        return
    end if
    m.queue = result.data
    api("GET", "/v1/queues/" + m.queue.id + "/entries?around=current&before=1&after=1", invalid, "onWindow", {queueId: m.queue.id, seq: curSeq("queue"), entryId: m.queue.current.entryId})
end sub

sub onWindow(event as object)
    result = event.getData()
    if m.ended then return
    ctx = eventCtx(event)
    if ctx <> invalid
        if ctx.seq <> invalid and ctx.seq <> curSeq("queue") then return
        if ctx.queueId <> invalid and (m.queue = invalid or ctx.queueId <> m.queue.id) then return
        if ctx.entryId <> invalid and (m.queue = invalid or m.queue.current = invalid or ctx.entryId <> m.queue.current.entryId) then return
    end if
    entry = invalid
    if result.ok and m.queue <> invalid and m.queue.current <> invalid then entry = queueEntry(result.data.items, m.queue.current.entryId)
    if entry = invalid
        leave(false)
        return
    end if
    m.window = result.data.items
    m.top.item = queueItem(entry)
    m.top.startOver = false
    fresh()
    followQueue()
    start()
end sub

' Everything that belonged to the title before.
sub fresh()
    nextSeq("start")
    nextSeq("change")
    nextSeq("seek")
    nextSeq("options")
    nextSeq("recheck")
    m.options = invalid
    m.presentation = invalid
    m.resumeAt = invalid
    m.duration = 0
    m.last = 0
    m.loadedAt = 0
    m.seekTarget = -1.0
    m.seekFrom = 0.0
    m.seekInFlight = false
    m.seekSettleUntil = 0
    m.atEof = false
    m.changeInFlight = false
    m.stoppedForChange = false
    m.tries = 0
    m.hasPlayed = false
    m.capsSyncedThisStart = false
    m.restarts = 0
    m.dismissed = {}
    m.promptKey = ""
    m.startKey = invalid
    m.fetchingEndedId = invalid
    m.handoffApplied = true
    m.handoffRequestId = ""
    resetTrickplay()
end sub

sub hideAll()
    busy(invalid)
    closeOptions()
    if m.miniGuide <> invalid
        m.miniGuide.visible = false
        m.miniGuide.active = false
    end if
    if m.tools <> invalid then m.tools.visible = true
    if m.confirm <> invalid then m.confirm.visible = false
    if m.notice <> invalid
        m.notice.visible = false
        m.notice.active = false
    end if
    if m.finished <> invalid then m.finished.visible = false
    if m.finRow <> invalid then m.finRow.active = false
    if m.finStars <> invalid then m.finStars.active = false
    if m.finRelated <> invalid then m.finRelated.active = false
    if m.top <> invalid
        count = m.top.findNode("count")
        if count <> invalid then count.control = "stop"
        undoRun = m.top.findNode("undoRun")
        if undoRun <> invalid then undoRun.control = "stop"
    end if
    m.counting = false
    m.cardMode = ""
    if m.undo <> invalid then m.undo.visible = false
    if m.undoRow <> invalid then m.undoRow.active = false
    m.controls.visible = false
    hideTrickplay(false)
    if m.prompt <> invalid
        m.prompt.visible = false
        m.prompt.active = false
    end if
    if m.upNext <> invalid then m.upNext.visible = false
    if m.unRow <> invalid then m.unRow.active = false
    m.promptKey = ""
    takeFocus()
end sub

' The Up next card for the entry after this one, with Play now first.
' mode: "offer" during the credits; at the end, "count" (playing after the chosen wait), "end"
' (auto-play off: waits for Play now) or "still" (Still watching?, after the chosen number of episodes).
sub showUpNext(marker as dynamic, mode as string)
    m.cardMode = mode
    entry = m.next
    labels = {offer: "Up next", count: "Up next", end: "Up next", still: "Still watching?"}
    m.top.findNode("unLabel").text = labels[mode]
    whens = {offer: "", count: "", end: "Ready when you are", still: "Playback paused after several episodes. Confirm to keep going."}
    m.top.findNode("unWhen").text = whens[mode]
    m.top.findNode("unWhenTime").text = ""
    still = pick(entry.images, ["thumb", "still", "backdrop"])
    m.top.findNode("unStill").uri = imageUrl(still, 256, 144)
    title = m.top.findNode("unTitle")
    title.text = entry.title
    sub_ = episodeCode(entry)
    if entry.durationMs <> invalid then sub_ = (sub_ + "   " + durationText(entry.durationMs)).trim()
    m.top.findNode("unSub").text = sub_
    buttons = [{id: "next", text: "Play now", icon: "play"}]
    if mode = "still" then buttons = [{id: "still", text: "I’m still watching", icon: "play"}]
    if marker <> invalid and marker.endMs / 1000 < m.duration - 3 then buttons.push({id: "skip", text: "Skip credits", icon: ""})
    if mode = "offer" then buttons.push({id: "credits", text: "Watch credits", icon: ""})
    m.unRow.buttons = buttons
    layoutCard()
    m.upNext.visible = true
    hidePrompt()
end sub

' The frame's card: 26 in from its edges, the words 24 after the 256 wide still and set on its
' middle, then the count's line (18 below, while it counts) and the buttons 24 below. A title wraps
' rather than being cut: the lines under it, and the card, grow to fit.
sub layoutCard()
    label = m.top.findNode("unLabel")
    title = m.top.findNode("unTitle")
    sub_ = m.top.findNode("unSub")
    when = m.top.findNode("unWhen")
    whenTime = m.top.findNode("unWhenTime")
    hasTime = (whenTime.text <> "")
    ' When a countdown time follows ("Starts in 0:20" / "Playing in 5s"), let unWhen size to its
    ' own text so boundingRect().width measures the prefix instead of the 350 px wrap box.
    if hasTime
        when.wrap = false
        when.width = 0
    else
        when.width = 350
        when.wrap = true
        when.maxLines = 2
    end if
    titleHeight = title.boundingRect().height
    whenHeight = 0
    if when.text <> "" or hasTime then whenHeight = 10 + when.boundingRect().height
    if when.text = "" and hasTime then whenHeight = 10 + whenTime.boundingRect().height
    words = 24 + 6 + titleHeight + 4 + 27 + whenHeight
    top = 26
    if words < 144 then top = 26 + (144 - words) / 2
    label.translation = [306, top]
    title.translation = [306, top + 30]
    y = top + 30 + titleHeight + 4
    sub_.translation = [306, y]
    y = y + 27 + 10
    when.translation = [306, y]
    whenTimeX = 306
    if when.text <> "" then whenTimeX = 306 + when.boundingRect().width + 8
    whenTime.translation = [whenTimeX, y]
    bottom = top + words
    if bottom < 26 + 144 then bottom = 26 + 144
    track = m.top.findNode("unTrack")
    bar = m.top.findNode("unBar")
    track.visible = m.counting
    bar.visible = m.counting
    if m.counting
        track.translation = [26, bottom + 18]
        bar.translation = track.translation
        part = 0
        if m.countFrom > 0 then part = (m.countFrom - m.countLeft) / m.countFrom
        bar.width = 628 * part
        bottom = bottom + 18 + 4
    end if
    m.unRow.translation = [26, bottom + 24]
    height = bottom + 24 + 72 + 26
    m.top.findNode("unPlate").height = height
    m.upNext.translation = [m.f.right - 680, m.f.promptBottom - height]
end sub

' The end of the title: the next entry plays; a film with nothing after it gets Finished.
sub ended()
    m.atEof = true
    m.seekInFlight = false
    m.seekTarget = -1.0
    if m.duration <> invalid and m.duration > 0 and (m.last = invalid or m.last < m.duration) then m.last = m.duration
    closeOptions()
    if m.group <> invalid
        ' the group's end of a title: only the host moves it on, to the next in its queue or a pause
        m.atEnd = true
        room = m.group.room
        if room.you.host = true and room.clock.playing = true
            after = entryAfter(room, m.followed)
            if after <> invalid then m.group.ask = {do: "watchEntry", entryId: after.entryId} else m.group.ask = {do: "pause"}
        end if
        return
    end if
    if m.next <> invalid
        m.promptKey = ""
        m.controls.visible = false
        hideTrickplay(false)
        hideUndo()
        hidePrompt()
        if passoutCheckDue()
            showUpNext(invalid, "still")
        else if pref("playback.autoplayNext") <> true
            showUpNext(invalid, "end")
        else if pref("playback.upNextCountdownMs") <= 0
            advance("completion")
            return
        else
            showUpNext(invalid, "count")
            countDown(int(pref("playback.upNextCountdownMs") / 1000))
        end if
        if m.cardMode = "still" or m.cardMode = "end" then waitForAnswer()
        takeFocus()
        focusPrompt()
    else if m.top.item.kind = "movie"
        showFinished()
    else
        leave(true)
    end if
end sub

' A card that waits for the viewer holds a stream on the server. Nobody answering for ten minutes
' (the timer in PlayerScreen.xml) ends the play and goes back to the page it came from.
sub waitForAnswer()
    timer = m.top.findNode("unattended")
    if timer = invalid then return
    timer.control = "stop"
    timer.control = "start"
end sub

sub onUnattended()
    if m.ended or m.failed or m.atEof <> true then return
    if m.cardMode <> "still" and m.cardMode <> "end" then return
    leave(true)
end sub

sub showFinished()
    stopSession()
    restoreCaptionMode()
    busy(invalid)
    hideAll()
    item = m.top.item
    art = pickReal(item, ["backdrop", "still"])
    if m.global <> invalid and m.global.looks <> invalid and m.global.looks.showBackdrops = false then art = ""
    finBack = m.top.findNode("finBack")
    if finBack <> invalid then finBack.art = imageUrl(art, 1344, 756)
    m.top.findNode("finTitle").text = item.title
    meta = []
    if item.year <> invalid then meta.push(item.year.toStr())
    if item.durationMs <> invalid then meta.push(durationText(item.durationMs))
    m.top.findNode("finMeta").text = meta.join("   ")
    m.finRow.buttons = [{id: "replay", text: "Replay", icon: "restart"}, {id: "close", text: "Close", icon: ""}]
    m.finished.visible = true
    m.finRow.active = true
    m.finRelated.visible = false
    m.finStars.visible = false
    api("GET", "/v1/items/" + item.id, invalid, "onFinishedItemRead", {id: item.id})
    api("GET", "/v1/items/" + item.id + "/related", invalid, "onFinishedRelatedRead", {id: item.id})
end sub

' Rate this shows your rating, which the server keeps out of ten; the stars are whole, as the other apps draw them.
sub onFinishedItemRead(event as object)
    result = event.getData()
    if not result.ok or not m.finished.visible or event.getRoSGNode().ctx.id <> m.top.item.id then return
    stars = 0
    if result.data.state <> invalid and result.data.state.rating <> invalid then stars = int(result.data.state.rating / 2 + 0.5)
    m.finStars.stars = stars
    m.finStars.visible = true
end sub

' OK on a star rates it that many; on the star it already has, the rating is cleared.
sub onRate(event as object)
    star = event.getData()
    before = m.finStars.stars
    stars = star
    if star = before then stars = 0
    m.finStars.stars = stars
    rating = invalid
    if stars > 0 then rating = stars * 2
    api("PUT", "/v1/items/" + m.top.item.id + "/state", {rating: rating, madeAgoMs: 0}, "onRated", {before: before})
end sub

sub onRated(event as object)
    if not event.getData().ok then m.finStars.stars = event.getRoSGNode().ctx.before      ' not saved: the stars go back
end sub

' More like this film: the related groups in one row, as the title page reads them.
sub onFinishedRelatedRead(event as object)
    result = event.getData()
    if not result.ok or not m.finished.visible or event.getRoSGNode().ctx.id <> m.top.item.id then return
    items = []
    seen = {}
    seen[m.top.item.id] = true
    for each group in result.data.groups
        for each item in withoutReading(group.items)
            if seen[item.id] <> true
                seen[item.id] = true
                items.push(item)
            end if
        end for
    end for
    m.relatedItems = items
    if items.count() = 0 then return
    cards = createObject("roSGNode", "ContentNode")
    batch = []
    for each item in items
        card = cardFor(item, "poster")
        card.art = imageUrl(card.art, 214, 320)
        node = createObject("roSGNode", "ContentNode")
        node.addFields(card)
        batch.push(node)
    end for
    if batch.count() > 0 then cards.appendChildren(batch)
    m.finRelated.heading = "More like " + m.top.item.title
    m.finRelated.cards = cards
    m.finRelated.visible = true
end sub

' A related title opens its page in place of the player.
sub onFinishedRelated(event as object)
    at = event.getData()
    if m.relatedItems = invalid or at < 0 or at >= m.relatedItems.count() then return
    leave(false, {item: m.relatedItems[at], play: false})
end sub

sub onFinished(event as object)
    if event.getData() = "replay"
        m.finished.visible = false
        finBack = m.top.findNode("finBack")
        if finBack <> invalid and finBack.art <> "" then finBack.art = ""
        if m.finRow <> invalid then m.finRow.active = false
        if m.finStars <> invalid then m.finStars.active = false
        if m.finRelated <> invalid then m.finRelated.active = false
        takeFocus()
        fresh()
        m.top.startOver = true
        start()
    else
        leave(false)
    end if
end sub

' --- the controls ---------------------------------------------------------------------------

sub raise()
    if m.sheetOpen = true or m.miniGuide.visible or m.failed = true or m.ended = true then return
    if m.finished <> invalid and m.finished.visible then return
    if m.notice <> invalid and m.notice.visible then return
    if m.confirm <> invalid and m.confirm.visible then return
    deactivatePrompts()
    if not hasPlayerFocus() then takeFocus()
    m.controls.visible = true
    m.hide.control = "stop"
    if m.video.state <> "paused" then m.hide.control = "start"
    paint()
end sub

' Any key with the controls hidden raises them with focus on Play/Pause, wherever focus was when
' they went: a key never lands on Record or More unseen.
sub showControls()
    m.focus = m.playIndex
    raise()
end sub

sub lower()
    if m.miniGuide.visible or m.sheetOpen = true or m.ended = true then return       ' chrome is already hidden while a sheet or mini-guide is open
    if m.confirm <> invalid and m.confirm.visible then return
    if m.finished <> invalid and m.finished.visible then return
    if m.notice <> invalid and m.notice.visible then return
    if m.video.state = "paused" or m.scrub or m.failed then return     ' paused, a scrub waiting, or failed: the controls stay
    ' still catching up after a jump: the controls stay, and their time runs again once the picture plays
    if m.video.state = "buffering" or m.pending >= 0 then return
    m.controls.visible = false
    hideTrickplay(false)
    m.focus = m.playIndex
    focusPrompt()
end sub

' Captions are Roku's own, drawn at the foot of the picture, where the overlay goes. While it is up
' they are drawn just above it, or above the scrub preview or the Up next card when one stands there.
' Roku OS before 15.3 has no such field, and its captions stay where they are.
sub placeCaptions()
    if m.video = invalid or m.f = invalid then return
    if type(m.video) = "roSGNode" and not m.video.hasField("captionRenderArea") then return
    area = {mode: "fullscreen"}
    key = "fullscreen"
    if m.controls.visible
        foot = m.f.barY
        if m.scrubBox <> invalid and m.scrubBox.visible then foot = earlier(foot, m.f.barY - m.scrubGap - m.scrubCardH)
        if m.upNext <> invalid and m.upNext.visible then foot = earlier(foot, m.upNext.translation[1])
        foot = int(foot - m.f.captionsGap)
        key = foot.toStr()
        area = {mode: "override", x: m.f.captionsX, y: m.f.captionsTop, width: 1920 - m.f.captionsX * 2, height: foot - m.f.captionsTop, scaleFonts: "off"}
    end if
    if key = m.captionsKey then return
    m.captionsKey = key
    m.video.captionRenderArea = area
end sub

function clockText(seconds as float) as string
    total = int(seconds)
    if total < 0 then total = 0
    h = int(total / 3600)
    mins = int((total mod 3600) / 60)
    secs = total mod 60
    two = function(n as integer) as string
        if n < 10 then return "0" + n.toStr()
        return n.toStr()
    end function
    if h > 0 then return h.toStr() + ":" + two(mins) + ":" + two(secs)
    return mins.toStr() + ":" + two(secs)
end function

function timeOfDay(offsetSeconds as integer) as string
    now = createObject("roDateTime")
    now.toLocalTime()
    stamp = createObject("roDateTime")
    stamp.fromSeconds(now.asSeconds() + offsetSeconds)
    h = stamp.getHours()
    suffix = " AM"
    if h >= 12 then suffix = " PM"
    h = h mod 12
    if h = 0 then h = 12
    mins = stamp.getMinutes()
    text = mins.toStr()
    if mins < 10 then text = "0" + text
    return h.toStr() + ":" + text + suffix
end function

sub onPosition()
    at = m.video.position
    if m.seekTarget <> invalid and m.seekTarget >= 0
        if (at > 0 or m.seekTarget <= 2.0) and seekSettled(at)
            m.seekTarget = -1.0
            m.seekSettleUntil = 0
            if at > 0
                if at > m.loadedAt + 8 then m.tries = 0
                if m.pending < 0 then m.last = at
            end if
        end if
    else if at > 0
        ' the picture has run on from where it was last started: it is healthy again
        if at > m.loadedAt + 8 then m.tries = 0
        if m.pending < 0 then m.last = at
    end if
    if m.controls.visible then paint()
    updatePrompt()
end sub

sub ensureHudNodes()
    if m.track = invalid then m.track = m.top.findNode("track")
    if m.at = invalid then m.at = m.top.findNode("at")
    if m.left = invalid then m.left = m.top.findNode("left")
    if m.clockLabel = invalid then m.clockLabel = m.top.findNode("clock")
    if m.ends = invalid then m.ends = m.top.findNode("ends")
    if m.hintsNode = invalid then m.hintsNode = m.top.findNode("hints")
    if m.flab = invalid then m.flab = m.top.findNode("flab")
    if m.pillRing = invalid then m.pillRing = m.top.findNode("pillRing")
end sub

sub paint()
    if not m.controls.visible then return
    if m.track = invalid then ensureHudNodes()
    c = colours()
    duration = m.duration
    if duration <= 0 and m.live <> true and m.top.item.durationMs <> invalid then duration = m.top.item.durationMs / 1000
    now = m.video.position
    if m.seekTarget <> invalid and m.seekTarget >= 0 then now = m.seekTarget
    position = now
    if m.pending >= 0 then position = m.pending
    hudFocused = hudHasFocus()
    seeking = ((m.focus = -1 or m.scrub) and hudFocused)      ' -2 is the Watch Together pill
    ' the seek bar: played, and while a scrub waits the stretch it would skip, lighter, with a tick where the picture is
    trackY = m.f.barY
    height = 8
    if seeking
        trackY = m.f.barY - 2
        height = 12
    end if
    for each bar in [m.track, m.played, m.ahead]
        bar.translation = [m.f.left, trackY]
        bar.height = height
    end for
    m.played.width = barX(earlier(position, now), duration) - m.f.left
    m.ahead.visible = (m.pending >= 0)
    if m.ahead.visible
        m.ahead.translation = [barX(earlier(position, now), duration), trackY]
        m.ahead.width = abs(barX(position, duration) - barX(now, duration))
        m.was.translation = [barX(now, duration) - 2, m.f.barY - 9]
    end if
    m.was.visible = m.ahead.visible
    knob = 22
    if seeking then knob = 30
    x = barX(position, duration)
    m.knob.width = knob
    m.knob.height = knob
    m.knob.translation = [x - knob / 2, m.f.barY + 4 - knob / 2]
    m.knobRing.translation = [x - 40, m.f.barY - 36]
    m.knobRing.width = 80
    m.knobRing.height = 80
    m.knobRing.visible = seeking
    m.at.text = clockText(position)
    m.left.text = "-" + clockText(duration - position)
    m.clockLabel.text = timeOfDay(0)
    m.ends.text = "Ends " + timeOfDay(int(duration - position))
    ' while a scrub waits for OK its key hints stand where the buttons are
    if m.hintsNode = invalid then m.hintsNode = m.top.findNode("hints")
    m.hintsNode.visible = m.scrub
    m.buttons.visible = not m.scrub
    if m.scrub then placeHints(position, now)
    paused = (m.video.state = "paused")
    flab = m.flab
    flab.visible = false
    m.ring.visible = false
    for i = m.firstTransport to m.firstPill - 1
        spot = m.row[i]
        on = (i = m.focus and not m.scrub and hudFocused)
        if spot.kind = "play"
            if paused then spot.icon.uri = "pkg:/images/i-play-40.png" else spot.icon.uri = "pkg:/images/i-pause-40.png"
            spot.plate.blendColor = c.text
            spot.icon.blendColor = c.actionInk
        else
            ' glass, lighter under focus
            if on then spot.plate.blendColor = c.glassOn else spot.plate.blendColor = c.glass
            spot.icon.blendColor = c.text
            if spot.number <> invalid then spot.number.color = c.text
        end if
        if on
            across = spot.size * 296 / 216
            m.ring.width = across
            m.ring.height = across
            m.ring.translation = [spot.x + spot.size / 2 - across / 2, m.f.buttonsY + 44 - across / 2]
            m.ring.visible = true
            names = {back: "Back " + m.backSeconds.toStr() + " seconds", forward: "Forward " + m.forwardSeconds.toStr() + " seconds", play: "Pause", previous: "Previous", next: "Next"}
            if spot.kind = "chup" then names.chup = "Channel up   " + neighbour(1).channel.number + " " + neighbour(1).channel.name
            if spot.kind = "chdown" then names.chdown = "Channel down   " + neighbour(-1).channel.number + " " + neighbour(-1).channel.name
            text = names[spot.kind]
            if spot.kind = "play" and paused then text = "Play"
            showLabel(flab, text, spot.x + spot.size / 2, m.f.buttonsY + (88 - spot.size) / 2 - 12)
        end if
    end for
    ' the three choices
    placePills(currentChoices())
    pillRing = m.pillRing
    pillRing.visible = false
    for i = m.firstPill to m.row.count() - 1
        pill = m.row[i]
        if i = m.focus and not m.scrub and hudFocused
            pill.plate.blendColor = c.glassOn
            pill.value.color = c.text
            out = metrics().focusSpread + 6
            pillRing.translation = [pill.x - out, m.f.buttonsY + 12 - out]
            pillRing.width = pill.width + out * 2
            pillRing.height = 64 + out * 2
            pillRing.visible = true
        else
            pill.plate.blendColor = c.glass
            pill.value.color = c.textSecondary
        end if
        pill.head.color = c.text
    end for
    if m.firstTransport > 0
        episodes = m.row[0]
        if m.focus = 0 and not m.scrub and hudFocused
            episodes.plate.blendColor = c.glassOn
            out = metrics().focusSpread + 6
            pillRing.translation = [episodes.x - out, m.f.buttonsY + 12 - out]
            pillRing.width = episodes.width + out * 2
            pillRing.height = 64 + out * 2
            ' while the guide it opened is beside the picture, focus is in the guide: Guide stays lit, without its ring
            pillRing.visible = not m.miniGuide.visible
        else
            episodes.plate.blendColor = c.glass
        end if
        episodes.icon.blendColor = c.text
        episodes.label.color = c.text
    end if
    ' Playback failed keeps the title and where it stopped; its own buttons are the only ones
    if m.failed
        m.buttons.visible = false
        m.ring.visible = false
        pillRing.visible = false
        flab.visible = false
    end if
    if m.group <> invalid
        paintPill()
        if m.focus = -2 and hudFocused
            out = metrics().focusSpread + 6
            pillRing.translation = [m.top.findNode("pill").translation[0] - out, m.top.findNode("pill").translation[1] - out]
            pillRing.width = m.pillWidth + out * 2
            pillRing.height = 64 + out * 2
            pillRing.visible = true
        end if
        ' a member's Play, Pause or seek, refused: the room's sentence over the transport
        if UpTime(0) < m.refusedUntil then showLabel(flab, "The host controls playback", 960, m.f.buttonsY - 12)
    end if
    paintTrickplay(position, x)
    if m.live = true then paintLive()
end sub

' Where a time falls on the seek bar.
function barX(seconds as float, duration as float) as float
    if duration <= 0 then return m.f.left
    fraction = seconds / duration
    if fraction < 0 then fraction = 0
    if fraction > 1 then fraction = 1
    return m.f.left + (m.f.right - m.f.left) * fraction
end function

function earlier(a as float, b as float) as float
    if a < b then return a
    return b
end function

' The focus label: a dark plate with the button's name, centred over it, its foot at `bottom`.
sub showLabel(flab as object, text as string, centre as float, bottom as float)
    label = m.top.findNode("flabText")
    label.text = text
    label.width = 0
    w = label.boundingRect().width + 32
    m.top.findNode("flabPlate").width = w
    label.translation = [16, 0]
    flab.translation = [centre - w / 2, bottom - 40]
    flab.visible = true
end sub

sub togglePause()
    if m.group <> invalid
        ' Play and Pause are the group's: the player follows once the group has moved
        room = m.group.room
        if room.you.mayControl <> true
            refuse()
        else if roomMoving(room.clock)
            m.group.ask = {do: "pause"}
        else
            m.group.ask = {do: "play"}
        end if
        raise()
        return
    end if
    if m.live = true and m.liveWindow <> true and m.video.state = "paused"
        goLive()        ' nothing was kept while paused: Play rejoins the channel live
        return
    end if
    if m.video.state = "paused"
        m.video.control = "resume"
    else if m.video.state = "playing" or m.video.state = "buffering"
        m.video.control = "pause"
        ' paused before a skip has landed: its place waits for OK, as any move while paused does (the
        ' jump by itself would start the picture again)
        if m.pending >= 0
            m.settle.control = "stop"
            m.scrub = true
        end if
    end if
    sendProgress()
    raise()
end sub

' Move the place the picture will go to. A tap while playing jumps once the presses rest; a held
' key, or any move while paused, is a scrub that waits for OK (Back puts it away).
sub nudge(seconds as float)
    if m.group <> invalid and m.group.room.you.mayControl <> true
        refuse()
        return
    end if
    duration = m.duration
    ' live moves only in its window, which grows as live goes on; a stream without one cannot move
    if m.live = true and m.liveWindow <> true then return
    if m.live = true then duration = m.video.duration
    if duration <= 0 then return
    if m.pending < 0 then m.pending = reportedPosition()
    m.pending = m.pending + seconds
    if m.pending < 0 then m.pending = 0
    if m.pending > duration - 2 then m.pending = duration - 2
    m.scrubCommitted = false
    if m.video.state = "paused" then m.scrub = true
    m.settle.control = "stop"
    if not m.scrub then m.settle.control = "start"
    raise()
end sub

sub cancelScrub()
    m.settle.control = "stop"
    m.pending = -1
    m.scrub = false
    m.scrubCommitted = true
    hideTrickplay(false)
end sub

' A held Left or Right on the seek bar (from Hold.brs): each repeat is a scrub step.
function pressKey(key as string) as boolean
    if m.live = true then return false
    if (m.focus <> -1 and not m.scrub) or not m.controls.visible then return false
    if key <> "left" and key <> "right" then return false
    m.scrub = true
    m.scrubCommitted = false
    if key = "left" then nudge(-10) else nudge(10)
    if m.pending < 0 then m.scrub = false      ' nothing to move (the host controls playback)
    return true
end function

sub applySeek()
    if m.pending < 0 or m.session = invalid then return
    target = m.pending
    m.pending = -1
    m.scrub = false
    m.scrubCommitted = true
    hideTrickplay(false)
    if m.group <> invalid
        ' the group moves, and the player with it
        m.group.ask = {do: "seek", positionMs: target * 1000}
        raise()
        return
    end if
    seekTo(target)
    if m.seekInFlight <> true then sendProgress()
    raise()
end sub

sub seekTo(target as float)
    m.atEof = false
    m.last = target
    m.seekFrom = 0.0
    if m.video <> invalid and m.video.position <> invalid then m.seekFrom = m.video.position
    m.seekTarget = target
    m.seekSettleUntil = UpTime(0) + 12
    stopStall()
    if m.video <> invalid and m.video.state = "buffering" then armStall()
    seq = nextSeq("seek")
    if m.presentation.mode = "direct" or m.presentation.mode = "live"
        m.seekInFlight = false
        m.video.seek = target
    else if m.session <> invalid
        ' A converted stream is the server's: it is told, and answers with where to play from.
        m.seekInFlight = true
        api("PATCH", "/v1/playback/sessions/" + m.session.id, {seek: {positionMs: int(target * 1000), id: createObject("roDeviceInfo").getRandomUUID()}}, "onSeekAnswer", {target: target, sessionId: m.session.id, seq: seq})
    end if
end sub

sub onSeekAnswer(event as object)
    result = event.getData()
    if m.ended or m.session = invalid then return
    ctx = eventCtx(event)
    if ctx <> invalid
        if ctx.sessionId <> invalid and ctx.sessionId <> m.session.id then return
        if ctx.seq <> invalid and ctx.seq <> curSeq("seek") then return
    end if
    m.seekInFlight = false
    if not result.ok
        if handleSessionLease(result) then return
    end if
    target = 0.0
    if ctx <> invalid and ctx.target <> invalid then target = ctx.target
    m.seekTarget = target
    m.seekSettleUntil = UpTime(0) + 12
    if result.ok and result.data.presentation <> invalid and result.data.presentation.url <> m.presentation.url
        m.session = result.data
        p = m.session.presentation
        if (p.startPositionMs = invalid or p.startPositionMs <= 0) and target > 0 then p.startPositionMs = int(target * 1000)
        load(p)
    else
        m.video.seek = target
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    holdKey(key, press and (m.focus = -1 or m.scrub) and m.controls.visible and (key = "left" or key = "right"))
    if not press then return false
    if m.cardMode = "still" or m.cardMode = "end" then waitForAnswer()      ' someone is there
    if m.finished.visible
        if key = "back" then leave(false)
        ' the buttons, then Rate this, then More like this
        if key = "down"
            if m.finRow.isInFocusChain() and m.finStars.visible
                m.finStars.active = true
            else if not m.finRelated.isInFocusChain() and m.finRelated.visible
                m.finRelated.active = true
            end if
        else if key = "up"
            if m.finRelated.isInFocusChain() and m.finStars.visible
                m.finStars.active = true
            else if m.finRelated.isInFocusChain() or m.finStars.isInFocusChain()
                m.finRow.active = true
            end if
        end if
        return true
    end if
    if m.notice.visible
        ' Back from Playback failed leaves the player, as everywhere else in it
        if key = "back" then leave(m.session <> invalid)
        return true
    end if
    if key = "back"
        if m.scrub
            cancelScrub()
            raise()
        else if m.controls.visible and m.video.state <> "paused"
            m.hide.control = "stop"
            m.controls.visible = false
            hideTrickplay(false)
            m.focus = m.playIndex
            focusPrompt()
        else
            leave(true)
        end if
        return true
    end if
    ' a place waits for OK, as the hints in the buttons' stead say: OK or Play goes there and Left and
    ' Right move it, whichever button had focus before
    if m.scrub and m.pending >= 0 and m.controls.visible
        if key = "OK" or key = "play"
            applySeek()
            return true
        else if key = "left" or key = "right"
            if key = "left" then nudge(-m.backSeconds) else nudge(m.forwardSeconds)
            return true
        else if key = "down"
            cancelScrub()
            m.focus = m.playIndex
            raise()
            return true
        end if
    end if
    ' the remote's own transport keys act at once, whatever has focus
    if key = "play"
        togglePause()
        return true
    else if key = "rewind" or key = "replay"
        nudge(-m.backSeconds)
        return true
    else if key = "fastforward"
        nudge(m.forwardSeconds)
        return true
    end if
    if key = "options"
        ' * is the remote's options key: it opens the options panel at Subtitles, as Roku's own does.
        ' On live, More (the programme's sheet) is the options, and like the other controls of the
        ' top row it waits for the controls: with them hidden, * only raises them
        if m.live <> true
            openOptions(0)
            return true
        end if
        if m.controls.visible then openMore() else showControls()
        return true
    end if
    if not m.controls.visible
        showControls()
        return true
    end if
    if m.focus = -2 and m.live = true
        ' Record and More, at the top right (a group never plays live, so its pill is not here)
        if key = "OK"
            pressTool(m.toolSpecs[m.toolFocus].kind)
        else if key = "left" or key = "right"
            stepBy = 1
            if key = "left" then stepBy = -1
            i = m.toolFocus + stepBy
            if i >= 0 and i < m.toolSpecs.count() and m.toolSpecs[i].focusable then m.toolFocus = i
        else if key = "down"
            if m.top.findNode("goLive").visible then m.focus = -1 else m.focus = m.playIndex
        end if
        raise()
        return true
    end if
    if key = "OK" and m.focus = -2
        openGroupSheet()
        return true
    end if
    if (key = "left" or key = "right") and m.focus = -2
        raise()
        return true
    end if
    if key = "OK"
        if m.focus < 0 and m.live = true
            goLive()
            return true
        else if m.focus < 0
            applySeek()
            return true
        end if
        kind = m.row[m.focus].kind
        if kind = "back"
            nudge(-m.backSeconds)
        else if kind = "forward"
            nudge(m.forwardSeconds)
        else if kind = "play"
            togglePause()
        else if kind = "chup" or kind = "chdown"
            if kind = "chup" then changeChannel(1) else changeChannel(-1)
            return true
        else if kind = "previous" or kind = "next"
            advance(kind)
            return true
        else if kind = "episodes"
            openEpisodes()
            return true
        else if kind = "guide"
            openMiniGuide()
            return true
        else
            openOptions(m.focus - m.firstPill)
            return true
        end if
    else if key = "left"
        if m.focus < 0 and m.live = true
            ' Go to live stands alone in its row
        else if m.focus < 0
            nudge(-m.backSeconds)
        else if m.focus > 0
            m.focus = m.focus - 1
        end if
    else if key = "right"
        if m.focus < 0 and m.live = true
            ' Go to live stands alone in its row
        else if m.focus < 0
            nudge(m.forwardSeconds)
        else if m.focus < m.row.count() - 1
            m.focus = m.focus + 1
        end if
    else if key = "up"
        ' on live, Up reaches Go to live when the picture is behind, then Record and More; there is no scrubbing.
        ' In a group (never live: a group's queue holds titles), Up from the seek bar reaches the pill.
        if m.live = true
            if m.focus >= 0 and m.top.findNode("goLive").visible then m.focus = -1 else m.focus = -2
        else if m.focus = -1 and m.top.findNode("pill").visible
            if m.scrub then cancelScrub()
            m.focus = -2
        else if m.focus <> -2
            m.focus = -1
            m.scrubCommitted = false
        end if
    else if key = "down"
        if m.focus = -2
            m.focus = -1
            m.scrubCommitted = false
        else if m.focus < 0
            m.focus = m.playIndex
        end if
    end if
    raise()
    return true
end function

' --- Watch Together: the picture held to the group's clock (tv-more frame 18) ------------------
' As the other apps' follower does (packages/client-core room-session.ts RoomFollower): it plays
' and pauses with the group, leaves a small drift alone and jumps beyond it, lets each jump of its
' own land before judging again, and tells the group how this member is doing. It never commands
' the group, except that the host's player moves it on at the end of a title.

sub startTogether()
    m.group = m.global.together
    m.group.observeFieldScoped("room", "follow")
    m.group.observeFieldScoped("answer", "onGroupAnswer")
    m.pillKey = ""
    m.followed = invalid    ' the group's entry this play is, once the group is on it
    m.switchingEntryId = invalid
    m.offSince = -1         ' since when (UpTime) the picture has been out of step; -1 while in step
    m.jumpedAt = -1         ' when the player last jumped to the group's place; -1 once it has landed
    m.atEnd = false         ' the title ran to its end here
    m.refusedUntil = 0      ' "The host controls playback" shows until then
    follower = m.top.findNode("follow")
    follower.observeField("fire", "follow")
    follower.control = "start"
end sub

' The group ended, or this TV left it: playback carries on by itself, as on the other apps.
sub stopFollowing()
    if m.group = invalid then return
    m.group.unobserveFieldScoped("room")
    m.group.unobserveFieldScoped("answer")
    m.group = invalid
    m.switchingEntryId = invalid
    nextSeq("groupItem")
    m.top.findNode("follow").control = "stop"
    m.top.findNode("pill").visible = false
    if m.focus = -2 then m.focus = -1
end sub

' Watch with group asked the group to put this title on; if that was refused, the player says why.
sub onGroupAnswer()
    answer = m.group.answer
    if answer.ok or m.followed <> invalid then return
    if answer.do = "watch" or answer.do = "watchEntry" or answer.do = "add" then fail(answer.message)
end sub

sub follow()
    if m.ended or m.group = invalid then return
    phase = m.group.phase
    if phase <> "live" and phase <> "reconnecting"
        stopFollowing()
        return
    end if
    room = m.group.room
    if m.controls.visible then paintPill()
    entry = roomEntry(room)
    if entry = invalid then return
    if m.followed = invalid
        if m.switchingEntryId <> invalid
            if entry.entryId <> m.switchingEntryId
                if entry.available = true then switchTo(entry) else m.video.control = "pause"
            end if
            return
        end if
        if entry.itemId = m.top.item.id
            if m.failed <> true then start()     ' Watch with group: the group is on this title now
        else
            ask = m.group.ask
            if ask = invalid or ask.do <> "watch" or ask.itemId <> m.top.item.id
                if entry.available = true then switchTo(entry) else m.video.control = "pause"
            end if
        end if
        return
    end if
    if entry.entryId <> m.followed
        if entry.available = true then switchTo(entry) else m.video.control = "pause"
        return
    end if
    if m.session = invalid or m.presentation = invalid or m.failed then return
    moving = roomMoving(room.clock)
    target = groupPlaceMs(room.clock, (UpTime(0) - room.receivedAt) * 1000) / 1000
    if m.duration > 0 and target > m.duration then target = m.duration
    state = m.video.state
    ' a jump of its own has landed once the picture runs again (or after 20 seconds, whatever it says)
    if m.jumpedAt >= 0 and ((state = "playing" or state = "paused") or UpTime(0) - m.jumpedAt > 20) then m.jumpedAt = -1
    busyHere = m.loading = true or m.jumpedAt >= 0 or m.pending >= 0
    if m.atEnd
        m.group.report = {state: "paused", positionMs: m.duration * 1000}
        return
    end if
    if not busyHere and state <> "buffering"
        if moving and state = "paused" then m.video.control = "resume"
        if not moving and state = "playing" then m.video.control = "pause"
        drift = (target - m.video.position) * 1000
        if abs(drift) < room.inStepMs
            m.offSince = -1
        else if m.offSince < 0
            m.offSince = UpTime(0)
        end if
        off = 0
        if m.offSince >= 0 then off = (UpTime(0) - m.offSince) * 1000
        if keepInStep(moving, drift, room.inStepMs, room.jumpMs, off) = "seek"
            m.offSince = -1
            m.jumpedAt = UpTime(0)
            seekTo(target)
            busyHere = true
        end if
    end if
    m.group.report = {state: reportState(busyHere, state, room.clock.waitUntil <> invalid), positionMs: m.video.position * 1000}
end sub

' The group moved on to another title: it is read, then played from where the group is.
sub switchTo(entry as object)
    m.followed = invalid
    m.switchingEntryId = entry.entryId
    m.failed = false
    if m.notice <> invalid
        m.notice.visible = false
        m.notice.active = false
    end if
    m.atEnd = false
    stopSession()
    hideAll()
    busy("Getting ready…")
    seq = nextSeq("groupItem")
    api("GET", "/v1/items/" + entry.itemId, invalid, "onGroupItem", {seq: seq, entryId: entry.entryId, itemId: entry.itemId})
end sub

sub onGroupItem(event as object)
    result = event.getData()
    if m.ended or m.group = invalid then return
    ctx = eventCtx(event)
    if ctx <> invalid and ctx.seq <> invalid and ctx.seq <> curSeq("groupItem") then return
    currentEntry = roomEntry(m.group.room)
    if ctx <> invalid and ctx.entryId <> invalid and currentEntry <> invalid and currentEntry.entryId <> ctx.entryId
        if currentEntry.available = true then switchTo(currentEntry) else m.video.control = "pause"
        return
    end if
    m.switchingEntryId = invalid
    if not result.ok
        fail("This title could not be played on this TV.")
        return
    end if
    m.top.item = result.data
    m.top.startOver = false
    fresh()
    start()
end sub

' A member's Play, Pause or seek when only the host controls playback: refused with the room's sentence.
sub refuse()
    m.refusedUntil = UpTime(0) + 4
    cancelScrub()
end sub

' The pill: up to three faces, the group's name and whether everyone is in step.
sub paintPill()
    c = colours()
    pill = m.top.findNode("pill")
    room = m.group.room
    pill.visible = (room.members <> invalid)
    if not pill.visible then return
    words = pillText(room, m.group.phase = "reconnecting")
    ' drawn again only when what it says changes (the player paints on every move of the picture)
    key = room.name + "|" + words.text + "|" + room.members.count().toStr() + "|" + m.top.findNode("title").text
    for each member in room.members
        key = key + "|" + memberName(member)
    end for
    if key = m.pillKey then return
    m.pillKey = key
    faces = m.top.findNode("pillFaces")
    faces.removeChildrenIndex(faces.getChildCount(), 0)
    order = ["blue", "violet", "coral"]
    shown = room.members.count()
    if shown > 3 then shown = 3
    for i = 0 to shown - 1
        disc = faces.createChild("Poster")
        disc.uri = "pkg:/images/disc.png"
        disc.width = 42
        disc.height = 42
        disc.blendColor = c.faces[order[i]]
        disc.translation = [10 + i * 31, 11]
        letter = faces.createChild("Label")
        letter.text = ucase(left(memberName(room.members[i]), 1))
        letter.width = 42
        letter.height = 42
        letter.horizAlign = "center"
        letter.vertAlign = "center"
        letter.translation = [10 + i * 31, 11]
        setType(letter, "keycap", c.white)
    end for
    x = 10 + 42 + (shown - 1) * 31 + 14
    name = m.top.findNode("pillName")
    name.text = room.name
    name.width = 0
    nameWidth = name.boundingRect().width
    if nameWidth > 240 then nameWidth = 240
    name.width = nameWidth
    name.translation = [x, 6]
    tint = c.healthy
    if words.wait then tint = c.warning
    state = m.top.findNode("pillState")
    state.text = words.text
    state.color = tint
    state.width = 0
    stateWidth = state.boundingRect().width
    if stateWidth > 240 then stateWidth = 240
    state.width = stateWidth
    state.translation = [x + 17, 33]
    m.top.findNode("pillDot").blendColor = tint
    m.top.findNode("pillDot").translation = [x, 41]
    width = x + 17 + stateWidth + 26
    if x + nameWidth + 26 > width then width = x + nameWidth + 26
    m.top.findNode("pillPlate").width = width
    m.pillWidth = width
    ' beside the title, on the top row's line, clear of the clock at the right: a long title gives way
    title = m.top.findNode("title")
    title.width = 0
    titleWidth = title.boundingRect().width
    most = m.f.right - 520 - width - 28 - m.f.left
    if titleWidth > most then titleWidth = most
    title.width = titleWidth
    pill.translation = [m.f.left + titleWidth + 28, m.f.top + 8]
end sub

' OK on the pill: the group's name, how many are watching and each person with their part or state.
sub openGroupSheet()
    room = m.group.room
    rows = []
    for each member in room.members
        value = ""
        if member.host = true
            value = "Host"
        else if member.status <> "in_step"
            value = memberState(member.status).text
        end if
        rows.push({id: "group:" + member.id, text: memberName(member), icon: "", value: value})
    end for
    count = room.members.count()
    status = count.toStr() + " people watching"
    if count = 1 then status = "1 person watching"
    body = ""
    if room.you.mayControl <> true then body = "The host controls playback"
    openSheet({eyebrow: "Watch Together", title: room.name, status: status, body: body, rows: rows, hints: [{keys: ["Back"], text: "Close"}]})
end sub

' --- Trickplay scrub previews (Roku Channel Store cert 4.7) ----------------------------------

sub ensureTrickplayState()
    if m.scrubMaxW = invalid then m.scrubMaxW = 320
    if m.scrubMaxH = invalid then m.scrubMaxH = 180
    if m.scrubPad = invalid then m.scrubPad = 8
    if m.scrubFooter = invalid then m.scrubFooter = 42
    if m.scrubGap = invalid then m.scrubGap = 44
    if m.scrubDisplayW = invalid then m.scrubDisplayW = m.scrubMaxW
    if m.scrubDisplayH = invalid then m.scrubDisplayH = m.scrubMaxH
    if m.scrubCardW = invalid then m.scrubCardW = m.scrubDisplayW + m.scrubPad * 2
    if m.scrubCardH = invalid then m.scrubCardH = m.scrubPad + m.scrubDisplayH + m.scrubFooter
    if m.scrubReady = invalid then m.scrubReady = false
    if m.scrubCommitted = invalid then m.scrubCommitted = false
    if m.scrubCachedIndex = invalid then m.scrubCachedIndex = -1
    if m.scrubCachedFile = invalid then m.scrubCachedFile = ""
    if m.scrubFetchingIndex = invalid then m.scrubFetchingIndex = -1
    if m.scrubFailedSheets = invalid then m.scrubFailedSheets = {}
    if m.scrubFileCounter = invalid then m.scrubFileCounter = 0
    if m.trickplayKey = invalid then m.trickplayKey = ""
    if m.scrubPrefix = invalid or m.scrubPrefix = "" then m.scrubPrefix = left(createObject("roDeviceInfo").getRandomUUID(), 8)
end sub

function globalServerCaps() as dynamic
    if m.global = invalid then return invalid
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("serverCaps") then return m.global.serverCaps
        return invalid
    end if
    return m.global.serverCaps
end function

sub setGlobalServerCaps(list as object)
    if m.global = invalid then return
    val = {loaded: true, list: list}
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("serverCaps") then m.global.serverCaps = val
    else
        m.global.serverCaps = val
    end if
end sub

' Starts an async scrub-previews lookup for the playing VOD item/version without blocking playback.
sub fetchScrubPreviews()
    if m.ended = true or m.live = true or m.session = invalid then return
    ensureTrickplayState()
    itemId = ""
    if m.session.itemId <> invalid and getInterface(m.session.itemId, "ifString") <> invalid
        itemId = m.session.itemId
    else if m.top <> invalid and m.top.item <> invalid and m.top.item.id <> invalid
        itemId = m.top.item.id
    end if
    versionId = ""
    if m.session.versionId <> invalid and getInterface(m.session.versionId, "ifString") <> invalid then versionId = m.session.versionId
    if itemId = "" or versionId = "" then return
    key = itemId + "|" + versionId
    if m.trickplayKey = key then return
    m.trickplayKey = key
    caps = globalServerCaps()
    if caps <> invalid and caps.loaded = true
        if serverOffersScrubPreviews({capabilities: caps.list})
            requestScrubPreviews(itemId, versionId)
        end if
        return
    end if
    api("GET", "/v1/system", invalid, "onScrubSystem", {seq: nextSeq("scrub"), itemId: itemId, versionId: versionId})
end sub

sub onScrubSystem(event as object)
    ctx = eventCtx(event)
    if m.ended = true or m.live = true then return
    if ctx = invalid or ctx.seq = invalid or ctx.seq <> curSeq("scrub") then return
    result = event.getData()
    if not result.ok or result.data = invalid then return
    list = []
    if type(result.data.capabilities) = "roArray" then list = result.data.capabilities
    setGlobalServerCaps(list)
    if serverOffersScrubPreviews(result.data)
        requestScrubPreviews(ctx.itemId, ctx.versionId)
    end if
end sub

sub requestScrubPreviews(itemId as string, versionId as string)
    path = scrubPreviewsPath(itemId, versionId)
    if path = "" then return
    api("GET", path, invalid, "onScrubPreviews", {seq: nextSeq("scrub"), itemId: itemId, versionId: versionId})
end sub

sub onScrubPreviews(event as object)
    ctx = eventCtx(event)
    if m.ended = true or m.live = true then return
    if ctx = invalid or ctx.seq = invalid or ctx.seq <> curSeq("scrub") then return
    result = event.getData()
    if not result.ok or result.data = invalid then return
    tp = parseScrubPreviews(result.data, ctx.itemId, ctx.versionId)
    if tp = invalid then return
    m.trickplay = tp
    layoutTrickplayBox(tp)
    if isTrickplayActive() then refreshTrickplay()
end sub

sub layoutTrickplayBox(tp as object)
    ensureTrickplayState()
    display = trickplayDisplaySize(tp.frameWidth, tp.frameHeight, m.scrubMaxW, m.scrubMaxH)
    m.scrubDisplayW = display.width
    m.scrubDisplayH = display.height
    m.scrubCardW = display.width + m.scrubPad * 2
    m.scrubCardH = m.scrubPad + display.height + m.scrubFooter
    if m.scrubPlate <> invalid
        m.scrubPlate.width = m.scrubCardW
        m.scrubPlate.height = m.scrubCardH
    end if
    if m.scrubBorder <> invalid
        m.scrubBorder.width = m.scrubCardW
        m.scrubBorder.height = m.scrubCardH
    end if
    if m.scrubBack <> invalid
        m.scrubBack.translation = [m.scrubPad, m.scrubPad]
        m.scrubBack.width = display.width
        m.scrubBack.height = display.height
    end if
    if m.scrubClip <> invalid
        m.scrubClip.translation = [m.scrubPad, m.scrubPad]
        m.scrubClip.clippingRect = [0, 0, display.width, display.height]
    end if
    if m.scrubTime <> invalid
        m.scrubTime.translation = [0, m.scrubPad + display.height + 4]
        m.scrubTime.width = m.scrubCardW
        m.scrubTime.height = m.scrubFooter - 8
    end if
end sub

function isTrickplayActive() as boolean
    if m.ended = true or m.failed = true or m.live = true then return false
    if m.controls = invalid or m.controls.visible <> true then return false
    if m.trickplay = invalid then return false
    if m.group <> invalid and m.group.room <> invalid and m.group.room.you <> invalid and m.group.room.you.mayControl <> true then return false
    if m.scrub = true or m.pending >= 0 then return true
    return m.focus = -1 and m.scrubCommitted <> true
end function

' Releases the GPU texture immediately (Poster.uri = "") whenever scrubbing stops or chrome hides,
' and optionally removes the cached tmp:/ JPEG file on title switch or screen teardown.
sub hideTrickplay(deleteFiles = false as boolean)
    m.scrubReady = false
    if m.scrubBox <> invalid then m.scrubBox.visible = false
    if m.scrubSheet <> invalid and m.scrubSheet.uri <> "" then m.scrubSheet.uri = ""
    if m.scrubFetchingIndex <> invalid and m.scrubFetchingIndex >= 0
        nextSeq("scrubSheet")
        m.scrubFetchingIndex = -1
    end if
    if deleteFiles = true
        if m.scrubCachedFile <> invalid and m.scrubCachedFile <> "" then DeleteFile(m.scrubCachedFile)
        m.scrubCachedFile = ""
        m.scrubCachedIndex = -1
    end if
end sub

sub resetTrickplay()
    nextSeq("scrub")
    nextSeq("scrubSheet")
    m.trickplay = invalid
    m.trickplayKey = ""
    m.scrubFailedSheets = {}
    m.scrubFetchingIndex = -1
    hideTrickplay(true)
end sub

sub refreshTrickplay()
    if not isTrickplayActive()
        hideTrickplay(false)
        return
    end if
    duration = m.duration
    if duration <= 0 and m.live <> true and m.top <> invalid and m.top.item <> invalid and m.top.item.durationMs <> invalid then duration = m.top.item.durationMs / 1000
    position = 0.0
    if m.video <> invalid then position = m.video.position
    if m.pending >= 0 then position = m.pending
    anchorX = 96.0
    if m.f <> invalid then anchorX = barX(position, duration)
    paintTrickplay(position, anchorX)
end sub

sub paintTrickplay(position as float, anchorX as float)
    if not isTrickplayActive()
        hideTrickplay(false)
        return
    end if
    ensureTrickplayState()
    frame = trickplayFrameAtMs(m.trickplay, cdbl(position) * cdbl(1000), m.scrubDisplayW, m.scrubDisplayH)
    if frame = invalid
        hideTrickplay(false)
        return
    end if
    if m.scrubBox <> invalid
        leftEdge = 96.0
        rightEdge = 1824.0
        barY = 828
        if m.f <> invalid
            if m.f.left <> invalid then leftEdge = m.f.left
            if m.f.right <> invalid then rightEdge = m.f.right
            if m.f.barY <> invalid then barY = m.f.barY
        end if
        boxX = trickplayClampX(anchorX, m.scrubCardW, leftEdge, rightEdge)
        boxY = barY - m.scrubGap - m.scrubCardH
        m.scrubBox.translation = [boxX, boxY]
    end if
    if m.scrubTime <> invalid then m.scrubTime.text = clockText(position)
    if m.scrubSheet <> invalid then m.scrubSheet.translation = [frame.offsetX, frame.offsetY]

    if m.scrubCachedIndex = frame.sheetIndex and m.scrubCachedFile <> ""
        if m.scrubSheet <> invalid and m.scrubSheet.uri <> m.scrubCachedFile
            loadSize = trickplaySheetLoadSize(m.trickplay.sheetWidth, m.trickplay.sheetHeight, 1920)
            m.scrubReady = false
            if m.scrubBox <> invalid then m.scrubBox.visible = false
            m.scrubSheet.loadWidth = loadSize.width
            m.scrubSheet.loadHeight = loadSize.height
            m.scrubSheet.width = frame.sheetWidth
            m.scrubSheet.height = frame.sheetHeight
            m.scrubSheet.uri = m.scrubCachedFile
            if m.scrubSheet.loadStatus = "ready" then m.scrubReady = true
        end if
        if m.scrubBox <> invalid then m.scrubBox.visible = (m.scrubReady = true)
        return
    end if

    ' Different sheet needed: hide preview and drop previous sheet texture until the new sheet loads.
    m.scrubReady = false
    if m.scrubBox <> invalid then m.scrubBox.visible = false
    if m.scrubSheet <> invalid and m.scrubSheet.uri <> "" then m.scrubSheet.uri = ""
    sheetKey = frame.sheetIndex.toStr()
    if m.scrubFailedSheets[sheetKey] = true then return
    if m.scrubFetchingIndex = frame.sheetIndex then return
    m.scrubFetchingIndex = frame.sheetIndex
    seq = nextSeq("scrubSheet")
    m.scrubFileCounter = m.scrubFileCounter + 1
    destFile = "tmp:/tp_" + m.scrubPrefix + "_" + m.scrubFileCounter.toStr() + ".jpg"
    api("GET", frame.sheetUrl, invalid, "onScrubSheetDownloaded", {seq: seq, sheetIndex: frame.sheetIndex, destFile: destFile, accept: "image/jpeg", timeoutMs: 10000})
end sub

sub onScrubSheetDownloaded(event as object)
    result = event.getData()
    ctx = eventCtx(event)
    destFile = ""
    if ctx <> invalid and ctx.destFile <> invalid then destFile = ctx.destFile
    stale = (m.ended = true) or (m.live = true) or (m.trickplay = invalid) or (ctx = invalid) or (ctx.seq = invalid) or (ctx.seq <> curSeq("scrubSheet"))
    if stale
        if destFile <> "" then DeleteFile(destFile)
        return
    end if
    m.scrubFetchingIndex = -1
    if not result.ok or destFile = ""
        if destFile <> "" then DeleteFile(destFile)
        if ctx.sheetIndex <> invalid then m.scrubFailedSheets[ctx.sheetIndex.toStr()] = true
        return
    end if
    oldFile = m.scrubCachedFile
    if m.scrubSheet <> invalid and m.scrubSheet.uri <> "" and m.scrubSheet.uri = oldFile then m.scrubSheet.uri = ""
    if oldFile <> "" and oldFile <> destFile then DeleteFile(oldFile)
    m.scrubCachedIndex = ctx.sheetIndex
    m.scrubCachedFile = destFile
    if isTrickplayActive() then refreshTrickplay()
end sub

sub onScrubSheetStatus()
    if m.ended = true or m.live = true or m.trickplay = invalid or m.scrubSheet = invalid
        hideTrickplay(false)
        return
    end if
    if m.scrubSheet.uri = "" or m.scrubSheet.uri <> m.scrubCachedFile
        m.scrubReady = false
        if m.scrubBox <> invalid then m.scrubBox.visible = false
        return
    end if
    status = m.scrubSheet.loadStatus
    if status = "ready"
        m.scrubReady = true
        if isTrickplayActive()
            if m.scrubBox <> invalid then m.scrubBox.visible = true
        else
            hideTrickplay(false)
        end if
    else if status = "failed"
        m.scrubReady = false
        if m.scrubBox <> invalid then m.scrubBox.visible = false
        m.scrubSheet.uri = ""
        if m.scrubCachedFile <> "" then DeleteFile(m.scrubCachedFile)
        if m.scrubCachedIndex >= 0 then m.scrubFailedSheets[m.scrubCachedIndex.toStr()] = true
        m.scrubCachedFile = ""
        m.scrubCachedIndex = -1
    end if
end sub
