' PlayerScreen + Theme hardening tests:
' - Theme.brs fontFor() caches Font nodes per role
' - drawSubtitle() and toggleCaptions() never clobber globalCaptionMode
' - openSheet() and openMiniGuide() hide m.controls; raise() stays suppressed while open
' - sessionLeaseOutcome() / onProgress / onRecheck handle 403, 410, 404, and state="ended"
' - matchAudioTrack() matches across omitted codecs and reordered HLS tracks

sub main()
    m._failed = 0
    m._passed = 0

    ' Font caching in Theme.brs
    m._fonts = invalid
    m.global = invalid
    f1 = fontFor("body")
    f2 = fontFor("body")
    f3 = fontFor("title")
    check("fontFor caches and returns the same Font node for a role", f1.isSameNode(f2))
    check("fontFor returns a distinct Font node for a different role", not f1.isSameNode(f3))

    ' Scoped globalCaptionMode activation for any active text subtitle
    ' (default, preferred, remembered, or picked here) + suppressCaptions & restore on Off / Finished / exit
    m.global = {origin: "http://home.example"}
    m.priorCaptionMode = invalid
    m.captionModeOverridden = false
    m._store = {}
    m.video = {subtitleTrack: "", globalCaptionMode: "Instant replay", suppressCaptions: false, availableSubtitleTracks: [{TrackName: "cc1"}], state: "playing", position: 10.0, duration: 100.0, control: "play", errorCode: 0, errorMsg: ""}
    ' Starting with subtitles Off does not touch globalCaptionMode and suppresses native captions
    drawSubtitle({subtitle: invalid, subtitles: [{trackId: "s1", format: "vtt", url: "/subs/en.vtt"}]}, false)
    check("drawSubtitle(Off) keeps prior globalCaptionMode and suppresses native captions", m.video.subtitleTrack = "" and m.video.globalCaptionMode = "Instant replay" and m.video.suppressCaptions = true and m.captionModeOverridden = false)
    ' Starting/reloading with a default/remembered active text subtitle automatically enters scoped On mode
    pWithSub = {subtitle: {trackId: "s1"}, subtitles: [{trackId: "s1", format: "vtt", url: "/subs/en.vtt"}]}
    drawSubtitle(pWithSub, false)
    check("drawSubtitle(chosenHere=false) with active subtitle enters scoped globalCaptionMode=On and unsuppresses captions", m.video.subtitleTrack = "http://home.example/subs/en.vtt" and m.video.globalCaptionMode = "On" and m.video.suppressCaptions = false and m.priorCaptionMode = "Instant replay" and m.captionModeOverridden = true and storeRead("captionRestore") = "Instant replay")
    ' Turning subtitles Off clears subtitleTrack, suppresses captions, and restores prior globalCaptionMode
    drawSubtitle({subtitle: invalid, subtitles: [{trackId: "s1", format: "vtt", url: "/subs/en.vtt"}]}, true)
    check("drawSubtitle(Off, chosenHere=true) clears subtitleTrack, suppresses captions, and restores prior globalCaptionMode", m.video.subtitleTrack = "" and m.video.suppressCaptions = true and m.video.globalCaptionMode = "Instant replay" and m.captionModeOverridden = false and storeRead("captionRestore") = "")
    ' Burned-in subtitles do not override globalCaptionMode and keep native captions suppressed
    drawSubtitle({subtitle: {trackId: "s1", delivery: "burn"}, subtitles: [{trackId: "s1", format: "vtt", url: "/subs/en.vtt"}]}, false)
    check("drawSubtitle(burn) keeps prior globalCaptionMode and suppresses native captions", m.video.subtitleTrack = "" and m.video.suppressCaptions = true and m.video.globalCaptionMode = "Instant replay" and m.captionModeOverridden = false)

    ' When device starts Off and user picks subtitles then exits via leave() or onCloseNow(), prior Off mode restores
    m.priorCaptionMode = invalid
    m.captionModeOverridden = false
    m.video.globalCaptionMode = "Off"
    drawSubtitle(pWithSub, true)
    check("explicit subtitle pick from Off enables globalCaptionMode=On", m.video.globalCaptionMode = "On" and m.video.suppressCaptions = false and m.priorCaptionMode = "Off" and m.captionModeOverridden = true)
    restoreCaptionMode()
    check("restoreCaptionMode restores Off on player exit", m.video.globalCaptionMode = "Off" and m.captionModeOverridden = false)

    ' When device is already On, active subtitle does not mark overridden; Off keeps system On while suppressing captions
    m.priorCaptionMode = invalid
    m.captionModeOverridden = false
    m.video.globalCaptionMode = "On"
    drawSubtitle(pWithSub, true)
    check("when system caption mode is already On, captionModeOverridden stays false", m.video.globalCaptionMode = "On" and m.video.suppressCaptions = false and m.captionModeOverridden = false)
    drawSubtitle({subtitle: invalid, subtitles: []}, true)
    check("turning subtitles Off when system was already On keeps globalCaptionMode=On and suppresses captions", m.video.subtitleTrack = "" and m.video.suppressCaptions = true and m.video.globalCaptionMode = "On")

    ' Live TV toggleCaptions temporarily activates On and restores prior mode on Off
    m.priorCaptionMode = invalid
    m.captionModeOverridden = false
    m.video.globalCaptionMode = "Instant replay"
    m.captionsOn = false
    m.sheetOpen = true ' suppress raise() side effects during unit test
    m.miniGuide = {visible: false}
    m.pillValues = "x"
    toggleCaptions()
    check("Live toggleCaptions turns on subtitleTrack and temporarily activates globalCaptionMode=On", m.video.subtitleTrack = "cc1" and m.video.globalCaptionMode = "On" and m.captionModeOverridden = true)
    toggleCaptions()
    check("Live toggleCaptions turns off subtitleTrack and restores prior globalCaptionMode", m.video.subtitleTrack = "" and m.video.globalCaptionMode = "Instant replay" and m.captionModeOverridden = false)

    ' Hide player chrome when side sheet or mini-guide opens
    m.sheetOpen = false
    m.controls = {visible: true}
    m.tools = {visible: true}
    m.hide = {control: "start"}
    m.top = {menu: invalid, item: {lineup: []}, hasFocus: function() as boolean : return true : end function, setFocus: sub(v as boolean) : end sub}
    m.miniGuide = {visible: false, active: false, lineup: invalid, current: ""}
    m.liveChannel = {id: "ch1"}
    m.ended = false
    m.failed = false
    m.finished = {visible: false}
    openSheet({title: "Playback options", rows: []})
    check("openSheet hides controls and stops hide timer", m.controls.visible = false and m.hide.control = "stop" and m.sheetOpen = true)
    raise()
    check("raise() keeps controls hidden while a side sheet is open", m.controls.visible = false)
    m.sheetOpen = false
    m.controls.visible = true
    openMiniGuide()
    check("openMiniGuide hides controls and shows miniGuide", m.controls.visible = false and m.miniGuide.visible = true and m.miniGuide.active = true)
    raise()
    check("raise() keeps controls hidden while miniGuide is open", m.controls.visible = false)

    ' matchAudioTrack handles omitted codecs and reordered HLS tracks
    versionAudio = [
        {id: "a1", language: "en", codec: "truehd", channels: 8},
        {id: "a2", language: "en", codec: "ac3", channels: 6},
        {id: "a3", language: "fr", codec: "aac", channels: 2}
    ]
    rokuTracks = [
        {Track: "1", Language: "eng", Format: "ac3", Channels: 6},
        {Track: "2", Language: "fra", Format: "aac", Channels: 2}
    ]
    check("matchAudioTrack finds French track even when Roku omitted TrueHD track 0", matchAudioTrack(versionAudio[2], 2, versionAudio, rokuTracks) = "2")
    hlsTracks = [
        {Track: "eng_comm", Language: "en", Name: "Director Commentary"},
        {Track: "eng_main", Language: "en", Name: "Main Audio"}
    ]
    hlsVersion = [
        {id: "v0", language: "en", title: "Main Audio"},
        {id: "v1", language: "en", title: "Director Commentary"}
    ]
    check("matchAudioTrack matches reordered HLS track by title", matchAudioTrack(hlsVersion[1], 1, hlsVersion, hlsTracks) = "eng_comm")
    check("matchAudioTrack matches exact Track id directly", matchAudioTrack({id: "eng_main"}, 0, hlsVersion, hlsTracks) = "eng_main")

    ' sessionLeaseOutcome handles 403, 410, 404, and state="ended" cleanly
    oEndedLive = sessionLeaseOutcome({ok: true, status: 200, data: {state: "ended", end: {message: "Tuner busy"}}}, true)
    check("state=ended with end.message fails with server message", oEndedLive.action = "fail" and oEndedLive.message = "Tuner busy")
    oEndedNoMsg = sessionLeaseOutcome({ok: true, status: 200, data: {state: "ended"}}, false)
    check("state=ended without end object fails cleanly", oEndedNoMsg.action = "fail" and oEndedNoMsg.message <> "")
    o403 = sessionLeaseOutcome({ok: false, status: 403, error: {message: "Outside viewing hours."}}, false)
    check("403 fails with server error message", o403.action = "fail" and o403.message = "Outside viewing hours.")
    o410 = sessionLeaseOutcome({ok: false, status: 410, error: {message: "Stopped from another device."}}, true)
    check("410 fails with server error message", o410.action = "fail" and o410.message = "Stopped from another device.")
    o404 = sessionLeaseOutcome({ok: false, status: 404, error: {}}, false)
    check("404 requests clean session restart", o404.action = "restart")

    ' Out-of-order onChanged, onSeekAnswer, onSession, onAdvanced/onWindow are fenced
    m.sent = []
    m._seq = {}
    m.ended = false
    m.failed = false
    m.sheetOpen = true
    m.miniGuide = {visible: false}
    m.report = {control: "stop", duration: 10}
    m.tick = {control: "stop"}
    m.hide = {control: "stop"}
    m.settle = {control: "stop"}
    m.again = {control: "stop", duration: 1}
    m.retry = {control: "stop"}
    m.wait = {visible: false}
    m.undo = {visible: false}
    m.prompt = {visible: false}
    m.upNext = {visible: false}
    m.finished = {visible: false}
    m.controls = {visible: false}
    m.notice = {visible: false, active: false}
    m.video = {subtitleTrack: "", audioTrack: "", state: "playing", position: 10.0, duration: 100.0, control: "play", seek: 0.0, content: invalid, errorCode: 0, errorMsg: "", availableAudioTracks: []}
    m.session = {id: "ses_1"}
    m.presentation = {url: "/s/v1.m3u8", mode: "transcode", audioTrackId: "a1"}
    m.options = {versions: [{id: "v1", audio: [{id: "a1"}, {id: "a2"}]}], qualities: [{mode: "fixed", id: "q1"}, {mode: "fixed", id: "q2"}]}
    m.top = {
        menu: invalid, item: {id: "item_1", kind: "movie", title: "Film 1", lineup: []}, startOver: false, together: false, closed: false,
        hasFocus: function() as boolean : return true : end function,
        setFocus: sub(v as boolean) : end sub,
        findNode: function(id as string) as dynamic
            if id = "waitText" or id = "waitTitle" or id = "title" or id = "code" or id = "sub" then return {text: "", width: 0, translation: [0, 0], boundingRect: function() as object : return {width: 10, height: 10} : end function}
            if id = "spin" or id = "count" or id = "sleep" or id = "unattended" or id = "follow" or id = "undoRun" then return {control: "stop"}
            return invalid
        end function
    }
    ' Two back-to-back quality picks -> seq 1 then seq 2; stale seq 1 arriving after seq 2 is dropped
    onMenuChosen({getData: function() as string : return "qua:0" : end function})
    onMenuChosen({getData: function() as string : return "qua:1" : end function})
    check("onMenuChosen assigns increasing change seqs", m.sent.count() = 2 and m.sent[0].ctx.seq = 1 and m.sent[1].ctx.seq = 2 and m.sent[1].ctx.sessionId = "ses_1")
    m.sheetOpen = true ' suppress raise() paint side effects in headless test
    onChanged(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode", audioTrackId: "a2"}}}, m.sent[1].ctx))
    onChanged(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode", audioTrackId: "a1"}}}, m.sent[0].ctx))
    check("stale onChanged seq 1 does not clobber newer seq 2 presentation", m.presentation.audioTrackId = "a2")

    ' Two back-to-back transcoded seeks -> stale target 600 arriving after 1200 is ignored
    m.sent = []
    seekTo(600.0)
    seekTo(1200.0)
    check("seekTo assigns increasing seek seqs", m.sent.count() = 2 and m.sent[0].ctx.seq = 1 and m.sent[1].ctx.seq = 2)
    onSeekAnswer(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode"}}}, m.sent[1].ctx))
    onSeekAnswer(ev({ok: true, data: {id: "ses_1", presentation: {url: "/s/v1.m3u8", mode: "transcode"}}}, m.sent[0].ctx))
    check("stale onSeekAnswer does not snap video.seek back to earlier target", m.video.seek = 1200.0)

    ' Stale onSession after session switch / leave is ignored AND stops orphaned server session
    m.sent = []
    staleStartSeq = nextSeq("start")
    newerStartSeq = nextSeq("start")
    m.session = invalid
    onSession(ev({ok: true, status: 201, data: {id: "ses_orphan", presentation: {url: "/s/old.m3u8"}}}, {seq: staleStartSeq}))
    check("stale onSession does not adopt old session and sends DELETE to clean up orphan", m.session = invalid and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/playback/sessions/ses_orphan")

    ' Rapid double moveQueue: stale onAdvanced failure does not call leave(false) or clobber queue
    m.sent = []
    m.ended = false
    m.queue = {id: "q_1", current: {entryId: "e_1"}}
    moveQueue("next", invalid)
    moveQueue("next", invalid)
    check("double moveQueue stamps distinct queue seqs", m.sent.count() = 2 and m.sent[0].ctx.seq < m.sent[1].ctx.seq)
    onAdvanced(ev({ok: false, status: 500, data: invalid}, m.sent[0].ctx))
    check("stale onAdvanced error does not exit player", m.ended = false and m.queue.id = "q_1")

    ' Watch Together rapid title switch A -> B -> C while B is in flight
    m.sent = []
    m.ended = false
    m.failed = false
    m.f = {left: 80, top: 60, right: 1840}
    m.group = {
        phase: "live",
        ask: invalid,
        room: {
            queue: [{entryId: "e_B", itemId: "item_B", available: true}, {entryId: "e_C", itemId: "item_C", available: true}],
            clock: {entryId: "e_B", playing: true, positionMs: 0, at: 0},
            receivedAt: 0,
            inStepMs: 1500,
            jumpMs: 3000
        }
    }
    m.followed = "e_A"
    m.switchingEntryId = invalid
    follow()
    check("A -> B initiates switchTo(B)", m.sent.count() = 1 and m.sent[0].path = "/v1/items/item_B" and m.switchingEntryId = "e_B")
    ctxB = m.sent[0].ctx
    ' Before item_B responds, host switches B -> C!
    m.group.room.clock.entryId = "e_C"
    follow()
    check("rapid B -> C during in-flight B immediately switches to C instead of ignoring", m.sent.count() = 2 and m.sent[1].path = "/v1/items/item_C" and m.switchingEntryId = "e_C")
    ctxC = m.sent[1].ctx
    ' Stale B failure arrives after C started -> must NOT fail or overwrite C!
    onGroupItem(ev({ok: false, status: 500, data: invalid}, ctxB))
    check("stale B failure is ignored while switching to C", m.failed = false and m.switchingEntryId = "e_C")
    ' Now C succeeds -> adopts item_C and starts playback session
    m.queueAsked = true
    m.queue = invalid
    m.options = {versions: []}
    m.prefs = {}
    onGroupItem(ev({ok: true, status: 200, data: {id: "item_C", kind: "movie", title: "Movie C"}}, ctxC))
    check("C response adopts item_C, sets m.followed=e_C, and starts playback", m.top.item.id = "item_C" and m.followed = "e_C" and m.switchingEntryId = invalid and m.sent.count() >= 3 and m.sent[2].path = "/v1/playback/sessions")

    ' --- Roku cert 4.7: Trickplay scrub previews lifecycle, rendering & texture release ---
    m.sent = []
    m._seq = {}
    m.ended = false
    m.failed = false
    m.live = false
    m.group = invalid
    m.sheetOpen = false
    m.miniGuide = {visible: false}
    m.controls = {visible: true}
    m.f = {left: 96, right: 1824, top: 80, barY: 828, scrubWidth: 320, scrubHeight: 180, scrubGap: 44, scrubPad: 8, scrubFooter: 42}
    m.scrubBox = {visible: false, translation: [0, 0]}
    m.scrubPlate = {width: 0, height: 0, blendColor: ""}
    m.scrubBorder = {width: 0, height: 0, blendColor: ""}
    m.scrubBack = {width: 0, height: 0, translation: [0, 0], color: ""}
    m.scrubClip = {translation: [0, 0], clippingRect: [0, 0, 0, 0]}
    m.scrubSheet = {uri: "", width: 0, height: 0, loadWidth: 0, loadHeight: 0, translation: [0, 0], loadStatus: "none"}
    m.scrubTime = {text: "", translation: [0, 0], width: 0, height: 0}
    m.scrubMaxW = 320
    m.scrubMaxH = 180
    m.scrubPad = 8
    m.scrubFooter = 42
    m.scrubGap = 44
    m.scrubPrefix = "testpref"
    resetTrickplay()

    ' 1. Server WITHOUT scrub-previews capability sends no scrub-previews request
    m.global = {origin: "http://home.example", serverCaps: {loaded: true, list: ["queue-transitions"]}}
    m.session = {id: "ses_tp1", itemId: "mv_42", versionId: "ver_1"}
    m.top.item = {id: "mv_42", kind: "movie", title: "Long Film", durationMs: 1500000}
    fetchScrubPreviews()
    check("server without scrub-previews capability skips scrub-previews fetch", m.sent.count() = 0)

    ' 2. Server with unknown caps queries /v1/system first, then fetches scrub-previews
    m.sent = []
    resetTrickplay()
    m.global = {origin: "http://home.example", serverCaps: {loaded: false, list: []}}
    fetchScrubPreviews()
    check("unloaded serverCaps asks /v1/system before scrub-previews", m.sent.count() = 1 and m.sent[0].path = "/v1/system")
    onScrubSystem(ev({ok: true, status: 200, data: {capabilities: ["scrub-previews"]}}, m.sent[0].ctx))
    check("onScrubSystem caches capabilities and requests item scrub-previews", m.global.serverCaps.loaded = true and m.sent.count() = 2 and m.sent[1].path = "/v1/items/mv_42/scrub-previews?version=ver_1")

    ' 3. 404 or available=false falls back gracefully with box hidden
    onScrubPreviews(ev({ok: false, status: 404, data: invalid}, m.sent[1].ctx))
    check("404 scrub-previews leaves m.trickplay invalid and box hidden", m.trickplay = invalid and m.scrubBox.visible = false)

    m.sent = []
    resetTrickplay()
    fetchScrubPreviews()
    check("cached scrub-previews capability requests scrub-previews directly", m.sent.count() = 1 and m.sent[0].path = "/v1/items/mv_42/scrub-previews?version=ver_1")
    onScrubPreviews(ev({ok: true, status: 200, data: {version: "ver_1", available: false}}, m.sent[0].ctx))
    check("available=false keeps plain scrubber with box hidden", m.trickplay = invalid and m.scrubBox.visible = false)

    ' 4. Valid ScrubPreviews downloads active sheet only while scrubbing, stays hidden until loadStatus=ready
    m.sent = []
    resetTrickplay()
    fetchScrubPreviews()
    tpResp = {
        version: "ver_1", available: true, durationMs: 1500000, intervalMs: 10000,
        frameWidth: 320, frameHeight: 180, columns: 10, rows: 10, frameCount: 150,
        sheets: ["/v1/items/mv_42/scrub-previews?version=ver_1&sheet=0", "/v1/items/mv_42/scrub-previews?version=ver_1&sheet=1"]
    }
    m.focus = 1
    m.pending = -1
    m.scrub = false
    onScrubPreviews(ev({ok: true, status: 200, data: tpResp}, m.sent[0].ctx))
    check("valid ScrubPreviews parsed and laid out without downloading sheet while not scrubbing", m.trickplay <> invalid and m.sent.count() = 1 and m.scrubSheet.uri = "" and m.scrubBox.visible = false and m.scrubClip.clippingRect[2] = 320 and m.scrubClip.clippingRect[3] = 180)

    ' Start scrubbing at 1234s (sheet 1, col 3, row 2) near right edge
    m.duration = 1500.0
    m.pending = 1234.0
    m.scrub = true
    m.scrubCommitted = false
    paintTrickplay(1234.0, 1780.0)
    check("active scrub requests authenticated sheet 1 JPEG to tmp:/ and stays hidden before download completes", m.sent.count() = 2 and m.sent[1].path = "/v1/items/mv_42/scrub-previews?version=ver_1&sheet=1" and m.sent[1].ctx.accept = "image/jpeg" and left(m.sent[1].ctx.destFile, 8) = "tmp:/tp_" and m.scrubBox.visible = false)
    check("preview box clamps cleanly inside right margin (1824 - 336 = 1488) and sets frame translation", m.scrubBox.translation[0] = 1488.0 and m.scrubSheet.translation[0] = -960 and m.scrubSheet.translation[1] = -360 and m.scrubTime.text = "20:34")

    ' Sheet download finishes -> Poster.uri assigned with capped loadWidth/loadHeight, still hidden until loadStatus="ready"
    m.scrubSheet.loadStatus = "loading"
    dlFile = m.sent[1].ctx.destFile
    onScrubSheetDownloaded(ev({ok: true, status: 200, data: {file: dlFile}}, m.sent[1].ctx))
    check("sheet download assigns bounded loadWidth/loadHeight before uri and stays hidden while Poster decodes", m.scrubSheet.uri = dlFile and m.scrubSheet.loadWidth = 1920 and m.scrubSheet.loadHeight = 1080 and m.scrubSheet.width = 3200 and m.scrubSheet.height = 1800 and m.scrubBox.visible = false)

    ' Poster loadStatus becomes ready -> box appears!
    m.scrubSheet.loadStatus = "ready"
    onScrubSheetStatus()
    check("box becomes visible only once Poster loadStatus reaches ready", m.scrubReady = true and m.scrubBox.visible = true)

    ' Scrubbing to another frame on the SAME sheet updates translation with zero extra download
    paintTrickplay(1050.0, 1300.0)
    check("same-sheet scrub updates offset instantaneously without re-downloading", m.sent.count() = 2 and m.scrubSheet.translation[0] = -1600 and m.scrubSheet.translation[1] = 0 and m.scrubBox.visible = true)

    ' Stopping scrub / hiding HUD / applying seek releases Poster.uri = "" immediately (zero texture RAM leak)
    m.playedMs = 0
    m.clockRunning = false
    m.sheetOpen = true ' suppress full-chrome paint inside raise() after hideTrickplay()
    m.pending = 1050.0
    m.presentation = {mode: "direct"}
    applySeek()
    check("applySeek hides trickplay box and releases Poster.uri immediately", m.scrubBox.visible = false and m.scrubSheet.uri = "")

    ' Re-entering scrub on the same sheet reuses the cached tmp:/ file with zero extra network request
    m.sheetOpen = false
    m.pending = 1100.0
    m.scrub = true
    m.scrubCommitted = false
    m.scrubSheet.loadStatus = "ready"
    paintTrickplay(1100.0, 1400.0)
    check("re-scrubbing same sheet reuses cached tmp file without re-downloading", m.sent.count() = 3 and m.scrubSheet.uri = dlFile and m.scrubBox.visible = true)

    ' Hiding chrome via openSheet or lower releases Poster.uri = "" immediately
    openSheet({title: "Playback options", rows: []})
    check("openSheet hides trickplay box and clears Poster.uri", m.scrubBox.visible = false and m.scrubSheet.uri = "")
    m.sheetOpen = false
    m.controls.visible = true
    m.scrubSheet.loadStatus = "ready"
    paintTrickplay(1100.0, 1400.0)
    check("trickplay restores cleanly after closing sheet while scrubbing", m.scrubBox.visible = true and m.scrubSheet.uri = dlFile)
    cancelScrub()
    check("cancelScrub hides trickplay box and releases Poster.uri", m.scrubBox.visible = false and m.scrubSheet.uri = "")

    ' Sheet rollover (sheet 1 -> sheet 0): hides box, releases old texture, downloads sheet 0, swaps cleanly
    m.pending = 50.0
    m.scrub = true
    m.scrubCommitted = false
    m.scrubSheet.loadStatus = "loading"
    paintTrickplay(50.0, 120.0)
    check("sheet rollover requests sheet 0 and clamps card to left safe margin (96)", m.sent.count() = 4 and m.sent[3].path = "/v1/items/mv_42/scrub-previews?version=ver_1&sheet=0" and m.scrubBox.translation[0] = 96.0 and m.scrubBox.visible = false and m.scrubSheet.uri = "")
    dlFile0 = m.sent[3].ctx.destFile
    m.scrubSheet.loadStatus = "ready"
    onScrubSheetDownloaded(ev({ok: true, status: 200, data: {file: dlFile0}}, m.sent[3].ctx))
    check("sheet 0 completion swaps cache to sheet 0 and displays frame 5 (col 5, row 0)", m.scrubCachedIndex = 0 and m.scrubCachedFile = dlFile0 and m.scrubSheet.uri = dlFile0 and m.scrubSheet.translation[0] = -1600 and m.scrubSheet.translation[1] = 0 and m.scrubBox.visible = true)

    ' Poster decode failure falls back cleanly without breaking playback
    m.scrubSheet.loadStatus = "failed"
    onScrubSheetStatus()
    check("Poster loadStatus=failed hides box, clears uri, and marks sheet failed", m.scrubBox.visible = false and m.scrubSheet.uri = "" and m.scrubFailedSheets["0"] = true)

    ' Live TV never fetches or displays trickplay
    m.sent = []
    m.live = true
    m.pending = 60.0
    m.scrub = true
    fetchScrubPreviews()
    paintTrickplay(60.0, 500.0)
    check("Live TV never fetches or shows trickplay preview", m.sent.count() = 0 and m.scrubBox.visible = false and m.scrubSheet.uri = "")

    ' releasePlayerResources clears trickplay state, Poster URI, and cached file
    m.live = false
    m.scrubSheet.uri = "tmp:/leftover.jpg"
    m.scrubCachedFile = "tmp:/leftover.jpg"
    releasePlayerResources()
    check("releasePlayerResources clears trickplay sheet URI and cached file", m.trickplay = invalid and m.scrubSheet.uri = "" and m.scrubCachedFile = "" and m.scrubBox.visible = false)

    ' Hidden MiniGuide and child overlays must never retain focus in PlayerScreen ---
    focusState = {holder: "miniGuide"}
    makeStop = function(state as object, name as string) as object
        return {
            _state: state, _name: name,
            hasFocus: function() as boolean : return m._state.holder = m._name : end function,
            setFocus: sub(v as boolean)
                if v then m._state.holder = m._name
            end sub
        }
    end function
    m.focusStop = makeStop(focusState, "undoStop")
    ' Simulate real Roku SceneGraph: m.top.setFocus(true) is a NO-OP while a child of m.top holds focus!
    m.top = {
        _state: focusState,
        menu: invalid, closed: false, startOver: false, together: false, ready: false,
        item: {
            kind: "channel", id: "ch102", title: "Channel 102",
            channel: {id: "ch102", name: "Channel 102", number: "102", kind: "source"},
            programmes: [],
            lineup: [
                {channel: {id: "ch102", name: "Channel 102", number: "102", kind: "source"}, programmes: []},
                {channel: {id: "ch201", name: "Channel 201", number: "201", kind: "source"}, programmes: []}
            ]
        },
        hasFocus: function() as boolean : return m._state.holder = "playerTop" : end function,
        isInFocusChain: function() as boolean : return true : end function,
        setFocus: sub(v as boolean)
            ' Real Roku OS: calling setFocus(true) on an ancestor does not move focus off a focused child.
            if v and m._state.holder = "" then m._state.holder = "playerTop"
        end sub,
        findNode: function(id as string) as dynamic
            if id = "undoStop" then return m._stop
            if id = "waitText" or id = "waitTitle" or id = "title" or id = "code" or id = "sub" or id = "times" or id = "goLiveText" or id = "at" or id = "left" or id = "clock" or id = "ends" or id = "flabText"
                return {text: "", color: "", width: 0, translation: [0, 0], visible: true, boundingRect: function() as object : return {width: 40, height: 24} : end function}
            end if
            if id = "liveMark" then return {size: 0, channel: invalid, translation: [0, 0], visible: false}
            if id = "goLivePlate" or id = "goLive" or id = "pillRing" or id = "pill" or id = "edge" or id = "flab" or id = "flabPlate" or id = "hints" or id = "track"
                return {width: 0, height: 0, translation: [0, 0], visible: false, blendColor: ""}
            end if
            if id = "recNote" then return {text: "", show: false}
            if id = "spin" or id = "count" or id = "sleep" or id = "unattended" or id = "follow" or id = "undoRun" then return {control: "stop"}
            return invalid
        end function
    }
    m.top._stop = m.focusStop
    m.f = {left: 96, right: 1824, top: 80, liveTextX: 184, barY: 828, timeY: 862, buttonsY: 912, scrubWidth: 320, scrubHeight: 180, scrubGap: 44, scrubPad: 8, scrubFooter: 42}
    m.sent = []
    m.ended = false
    m.failed = false
    m.live = true
    m.liveWindow = false
    m.liveCaptions = false
    m.liveChannel = m.top.item.channel
    m.sheetOpen = false
    m.scrub = false
    m.pending = -1
    m.controls = {visible: false}
    m.tools = {visible: false, getChildCount: function() as integer : return 0 : end function, removeChildrenIndex: sub(c as integer, i as integer) : end sub, createChild: function(t as string) as object : return {icon: "", dot: false, text: "", buttonWidth: 64, translation: [0, 0], on: false} : end function}
    m.buttons = {visible: true, getChildCount: function() as integer : return 0 : end function, removeChildrenIndex: sub(c as integer, i as integer) : end sub, createChild: function(t as string) as object : return {uri: "", width: 0, height: 0, translation: [0, 0], text: "", horizAlign: "", vertAlign: "", blendColor: "", color: "", font: invalid, lineSpacing: 0, boundingRect: function() as object : return {width: 60, height: 30} : end function} : end function}
    m.ring = {visible: false, width: 0, height: 0, translation: [0, 0]}
    m.knob = {width: 22, height: 22, translation: [0, 0]}
    m.knobRing = {visible: false, width: 80, height: 80, translation: [0, 0]}
    m.played = {width: 0, height: 8, translation: [0, 0]}
    m.ahead = {visible: false, width: 0, height: 8, translation: [0, 0]}
    m.was = {visible: false, translation: [0, 0]}
    m.hide = {control: "stop"}
    m.report = {control: "stop"}
    m.tick = {control: "stop"}
    m.settle = {control: "stop"}
    m.again = {control: "stop"}
    m.retry = {control: "stop"}
    m.wait = {visible: false}
    m.prompt = {visible: false, active: false}
    m.undo = {visible: false}
    m.undoRow = {active: false, isInFocusChain: function() as boolean : return true : end function}
    m.upNext = {visible: false}
    m.unRow = {active: false}
    m.finished = {visible: false}
    m.finRow = {active: false}
    m.finStars = {active: false}
    m.finRelated = {active: false, cards: invalid}
    m.notice = {visible: false, active: false}
    m.confirm = {visible: false, chosen: "cancel"}
    m.miniGuide = {visible: false, active: false, lineup: invalid, current: ""}
    m.video = {state: "playing", position: 10.0, duration: 100.0, control: "play", seek: 0.0, content: invalid, errorCode: 0, errorMsg: "", subtitleTrack: "", audioTrack: "", availableAudioTracks: [], availableSubtitleTracks: []}
    m.row = []
    m.firstTransport = 0
    m.firstPill = 0
    m.playIndex = 0
    m.focus = 0
    m.backSeconds = 10
    m.forwardSeconds = 30
    m.toolSpecs = []
    m.toolFocus = 0
    m.group = invalid
    m.session = {id: "ses_live_102"}
    keepLineup(m.top.item)

    ' 1. Open MiniGuide -> select channel 201 -> MiniGuide closes, focus transfers to undoStop, Back hides HUD then exits
    openMiniGuide()
    focusState.holder = "miniGuide"
    check("openMiniGuide activates miniGuide and hides controls", m.miniGuide.visible = true and m.miniGuide.active = true and m.controls.visible = false)
    onMiniGuide({getData: function() as string : return "ch201" : end function})
    check("onMiniGuide channel switch hides and deactivates miniGuide and transfers focus to focusStop", m.miniGuide.visible = false and m.miniGuide.active = false and m.tools.visible = true and focusState.holder = "undoStop" and m.liveChannel.id = "ch201")
    check("after channel switch, Back hides HUD instead of trapping in MiniGuide", onKeyEvent("back", true) = true and m.controls.visible = false and m.ended = false)
    check("second Back with HUD hidden leaves Live TV player cleanly", onKeyEvent("back", true) = true and m.ended = true and m.top.closed = true)

    ' 2. Dismissing MiniGuide via Back (closeMiniGuide) clears active/visible and transfers focus to focusStop
    m.ended = false
    m.top.closed = false
    m.controls.visible = false
    openMiniGuide()
    focusState.holder = "miniGuide"
    closeMiniGuide()
    check("closeMiniGuide clears active/visible, raises HUD, and transfers focus to focusStop", m.miniGuide.visible = false and m.miniGuide.active = false and m.controls.visible = true and focusState.holder = "undoStop")

    ' 3. Selecting "guide" in MiniGuide clears miniGuide and leaves player without raising HUD
    m.ended = false
    m.top.closed = false
    m.controls.visible = false
    openMiniGuide()
    focusState.holder = "miniGuide"
    onMiniGuide({getData: function() as string : return "guide" : end function})
    check("onMiniGuide(guide) hides/deactivates miniGuide, focuses focusStop, and exits player", m.miniGuide.visible = false and m.miniGuide.active = false and focusState.holder = "undoStop" and m.ended = true and m.top.closed = true and m.controls.visible = false)

    ' 4. onCloseNow while MiniGuide is open clears visible and active
    m.ended = false
    openMiniGuide()
    onCloseNow()
    check("onCloseNow clears open MiniGuide visible and active state", m.miniGuide.visible = false and m.miniGuide.active = false and m.ended = true)

    ' 5. Systemic child-overlay focus handoff: Confirm, Notice (Playback failed), Up Next, Undo, Finished, hideAll, raise
    m.ended = false
    m.failed = false
    m.liveBooking = invalid
    m.confirm.visible = true
    m.confirm.chosen = "cancel"
    focusState.holder = "confirm"
    onLiveConfirm()
    check("onLiveConfirm hides confirm and transfers focus to focusStop", m.confirm.visible = false and focusState.holder = "undoStop")

    m.notice.visible = true
    m.notice.active = true
    m.failed = true
    focusState.holder = "notice"
    onNotice({getData: function() as string : return "retry" : end function})
    check("onNotice(retry) clears notice visible/active and transfers focus to focusStop", m.notice.visible = false and m.notice.active = false and focusState.holder = "undoStop")

    m.upNext.visible = true
    m.unRow.active = true
    m.dismissed = {}
    focusState.holder = "unRow"
    onPrompt({getData: function() as string : return "credits" : end function})
    check("onPrompt(credits) hides Up Next, clears unRow.active, and transfers focus to focusStop", m.upNext.visible = false and m.unRow.active = false and focusState.holder = "undoStop")

    m.undo.visible = true
    m.undoRow.active = true
    m.undoMarker = invalid
    focusState.holder = "undoRow"
    onUndo()
    check("onUndo hides undo, clears undoRow.active, and transfers focus to focusStop", m.undo.visible = false and m.undoRow.active = false and focusState.holder = "undoStop")

    m.finished.visible = true
    m.finRow.active = true
    m.finStars.active = true
    m.finRelated.active = true
    focusState.holder = "finRow"
    onFinished({getData: function() as string : return "replay" : end function})
    check("onFinished(replay) hides finished, clears child active flags, and transfers focus to focusStop", m.finished.visible = false and m.finRow.active = false and m.finStars.active = false and m.finRelated.active = false and focusState.holder = "undoStop")

    m.controls.visible = false
    m.prompt.visible = true
    m.prompt.active = true
    focusState.holder = "prompt"
    raise()
    check("raise() pulls focus from a focused child prompt back to focusStop", m.controls.visible = true and focusState.holder = "undoStop")

    m.miniGuide.visible = true
    m.miniGuide.active = true
    m.confirm.visible = true
    m.notice.visible = true
    m.notice.active = true
    focusState.holder = "miniGuide"
    hideAll()
    check("hideAll clears all child overlays and transfers focus to focusStop", m.miniGuide.visible = false and m.miniGuide.active = false and m.confirm.visible = false and m.notice.visible = false and m.notice.active = false and m.prompt.active = false and focusState.holder = "undoStop")

    ' Systemic m.prompt / HUD / Up Next / Undo focus handoffs & single focus ring ---
    makeFocusChild = function(state as object, name as string) as object
        return {
            _state: state, _name: name, visible: false, active: false, buttons: [], translation: [0, 0],
            hasFocus: function() as boolean : return m._state.holder = m._name : end function,
            isInFocusChain: function() as boolean : return m._state.holder = m._name : end function,
            setFocus: sub(v as boolean)
                if v
                    m._state.holder = m._name
                else if m._state.holder = m._name
                    m._state.holder = ""
                end if
            end sub,
            boundingRect: function() as object : return {width: 180, height: 72} : end function
        }
    end function

    m.live = false
    m.ended = false
    m.failed = false
    m.sheetOpen = false
    m.group = invalid
    m.scrub = false
    m.pending = -1
    m.duration = 1400.0
    m.playedMs = 0
    m.clockRunning = false
    m.dismissed = {}
    m.promptKey = ""
    m.cardMode = ""
    m.counting = false
    m.prefs = invalid
    m.next = invalid
    m.f = {left: 96, right: 1824, top: 80, liveTextX: 184, barY: 828, timeY: 862, buttonsY: 912, promptBottom: 790, scrubWidth: 320, scrubHeight: 180, scrubGap: 44, scrubPad: 8, scrubFooter: 42}
    m.top.item = {id: "ep_2", kind: "episode", title: "The First Day", rootTitle: "Fullmetal Alchemist", durationMs: 1400000}
    m.queue = {id: "q_fma", current: {entryId: "e_2", position: 1}}
    m.session = {id: "ses_fma"}
    m.loading = false
    m.seekInFlight = false
    m.seekTarget = -1.0
    m.presentation = {url: "/s/fma.mp4", mode: "direct", audioTrackId: "a1", subtitle: invalid, quality: {mode: "original"}}
    m.options = {
        versions: [{id: "v1", audio: [{id: "a1", language: "en"}], subtitles: []}],
        qualities: [{mode: "original"}],
        markers: [{id: "m_intro", type: "intro", startMs: 10000, endMs: 90000, automaticSafe: false}]
    }
    m.video = {state: "playing", position: 32.0, duration: 1400.0, control: "play", seek: 0.0, content: invalid, errorCode: 0, errorMsg: "", subtitleTrack: "", audioTrack: "", availableAudioTracks: [], availableSubtitleTracks: []}
    m.prompt = makeFocusChild(focusState, "prompt")
    m.unRow = makeFocusChild(focusState, "unRow")
    m.undoRow = makeFocusChild(focusState, "undoRow")
    m.confirm = makeFocusChild(focusState, "confirm")
    m.confirm.chosen = "cancel"
    m.undo = {visible: false, translation: [0, 0]}
    m.upNext = {visible: false, translation: [0, 0]}
    m.controls = {visible: false}
    m.miniGuide = {visible: false, active: false, lineup: invalid, current: ""}
    m.notice = {visible: false, active: false, icon: "", title: "", body: "", buttons: []}
    m.finished = {visible: false}
    m.finRow = {active: false}
    m.finStars = {active: false}
    m.finRelated = {active: false, cards: invalid}
    makeButtons(true, true)

    ' 1. Entering intro with HUD hidden focuses Skip intro; pressing Down wakes HUD, deactivates Skip intro (no dual ring), and lets Right move across HUD
    focusState.holder = "undoStop"
    updatePrompt()
    if m.prompt.active then focusState.holder = "prompt"
    check("updatePrompt shows and activates Skip intro while HUD is hidden", m.prompt.visible = true and m.prompt.active = true and focusState.holder = "prompt")

    check("pressing Down while Skip intro is focused wakes HUD, clears prompt.active, transfers focus to focusStop, and lights Pause ring", onKeyEvent("down", true) = true and m.controls.visible = true and m.prompt.visible = true and m.prompt.active = false and focusState.holder = "undoStop" and m.focus = m.playIndex and m.ring.visible = true)
    check("Right on woken HUD moves focus from Pause to Skip Forward", onKeyEvent("right", true) = true and m.focus = m.playIndex + 1)
    check("subsequent Right moves further across HUD transport/pills without deadlock", onKeyEvent("right", true) = true and m.focus = m.playIndex + 2)
    check("Back while playing hides HUD and hands focus cleanly back to Skip intro", onKeyEvent("back", true) = true and m.controls.visible = false and m.prompt.active = true)

    ' 2. repro: Activating Skip intro while HUD is visible hides prompt, transfers focus to focusStop, seeks past intro, and keeps HUD D-pad unlocked
    m.controls.visible = true
    m.prompt.visible = true
    m.prompt.active = true
    focusState.holder = "prompt"
    m.focus = m.playIndex
    m.video.position = 32.0
    m.dismissed = {}
    onPrompt({getData: function() as string : return "skip" : end function})
    check("clicking Skip intro while HUD is visible hides/deactivates prompt, restores focusStop, seeks past intro, and keeps HUD ring active", m.prompt.visible = false and m.prompt.active = false and focusState.holder = "undoStop" and m.controls.visible = true and m.video.seek = 89.0 and m.ring.visible = true)
    check("HUD Right moves cleanly from Pause to Skip Forward after Skip intro", onKeyEvent("right", true) = true and m.focus = m.playIndex + 1)
    check("HUD Left moves cleanly back to Pause after Skip intro", onKeyEvent("left", true) = true and m.focus = m.playIndex)

    ' 3. Activating Skip intro right as marker expires (activeMarker=invalid) still hides prompt and restores focus
    m.controls.visible = true
    m.prompt.visible = true
    m.prompt.active = true
    focusState.holder = "prompt"
    m.video.position = 95.0
    onPrompt({getData: function() as string : return "skip" : end function})
    check("onPrompt with expired marker still hides/deactivates prompt and transfers focus to focusStop", m.prompt.visible = false and m.prompt.active = false and focusState.holder = "undoStop" and m.ring.visible = true)

    ' 4. Natural intro expiry (updatePrompt sees marker=invalid) restores focus whether controls are hidden OR visible
    m.seekTarget = -1.0      ' the skip's jump has landed
    m.controls.visible = false
    m.prompt.visible = true
    m.prompt.active = true
    m.promptKey = "m_intro"
    focusState.holder = "prompt"
    m.video.position = 95.0
    updatePrompt()
    check("updatePrompt hides expired prompt and restores focusStop when HUD is hidden", m.prompt.visible = false and m.prompt.active = false and focusState.holder = "undoStop")

    m.controls.visible = true
    m.prompt.visible = true
    m.prompt.active = true
    m.promptKey = "m_intro"
    focusState.holder = "prompt"
    m.ring.visible = false
    updatePrompt()
    check("updatePrompt hides expired prompt and restores focusStop + HUD ring when HUD is visible", m.prompt.visible = false and m.prompt.active = false and focusState.holder = "undoStop" and m.ring.visible = true)

    ' 5. Natural intro expiry while side Sheet is open or Undo toast holds focus does NOT steal focus!
    m.sheetOpen = true
    m.controls.visible = false
    m.prompt.visible = true
    m.prompt.active = false
    m.promptKey = "m_intro"
    focusState.holder = "sheet"
    updatePrompt()
    check("updatePrompt hiding expired prompt does not steal focus from an open side Sheet", m.prompt.visible = false and focusState.holder = "sheet")

    m.sheetOpen = false
    m.undo.visible = true
    m.undoRow.active = true
    m.prompt.visible = true
    m.promptKey = "m_intro"
    focusState.holder = "undoRow"
    updatePrompt()
    check("updatePrompt hiding expired prompt does not steal focus from focused Undo toast", m.prompt.visible = false and focusState.holder = "undoRow")

    ' 6. Up Next card: Skip credits clears upNext + unRow.active and restores focus; stopCard restores focus when unRow held focus
    m.undo.visible = false
    m.undoRow.active = false
    m.controls.visible = false
    m.options.markers = [{id: "m_cred", type: "credits", startMs: 1200000, endMs: 1380000, automaticSafe: false}]
    m.dismissed = {}
    m.video.position = 1210.0
    m.upNext.visible = true
    m.unRow.active = true
    focusState.holder = "unRow"
    onPrompt({getData: function() as string : return "skip" : end function})
    check("Skip credits from Up Next hides upNext, clears unRow.active, and restores focusStop", m.upNext.visible = false and m.unRow.active = false and focusState.holder = "undoStop" and m.video.seek = 1380.0)

    m.controls.visible = true
    m.upNext.visible = true
    m.unRow.active = true
    focusState.holder = "unRow"
    stopCard()
    check("stopCard transfers focus back to focusStop when unRow held focus", m.upNext.visible = false and m.unRow.active = false and focusState.holder = "undoStop")

    ' 7. Undo toast natural stop (onUndoRun) captures focus before clearing active and hands focus cleanly back to focusStop
    m.controls.visible = false
    m.prompt.visible = false
    m.upNext.visible = false
    m.undo.visible = true
    m.undoRow.active = true
    focusState.holder = "undoRow"
    onUndoRun({getData: function() as string : return "stopped" : end function})
    check("onUndoRun(stopped) hides undo, clears undoRow.active, and restores focusStop", m.undo.visible = false and m.undoRow.active = false and focusState.holder = "undoStop")

    ' 8. paint() suppresses HUD focus ring whenever a child prompt or Confirm dialog holds focus (zero dual focus rings)
    m.controls.visible = true
    m.focus = m.playIndex
    focusState.holder = "prompt"
    paint()
    check("paint hides HUD focus ring while prompt holds focus", m.ring.visible = false)

    m.confirm.visible = true
    focusState.holder = "confirm"
    paint()
    check("paint hides HUD focus ring while Confirm dialog is open", m.ring.visible = false)

    m.confirm.visible = false
    focusState.holder = "undoStop"
    paint()
    check("paint shows HUD focus ring once focus returns to focusStop", m.ring.visible = true)

    ' 9. openSheet deactivates visible prompt rows; fail() clears all prompts and sheet before focusing notice
    m.prompt.visible = true
    m.prompt.active = true
    m.unRow.active = true
    m.undoRow.active = true
    openSheet({title: "Playback options", rows: []})
    check("openSheet deactivates all prompt rows while sheet is open", m.prompt.active = false and m.unRow.active = false and m.undoRow.active = false)

    m.controls.visible = true
    m.ring.visible = true
    m.prompt.visible = true
    m.prompt.active = true
    m.upNext.visible = true
    m.unRow.active = true
    m.undo.visible = true
    m.undoRow.active = true
    fail("Stream unavailable")
    check("fail() hides HUD controls/ring, clears prompts/sheet, and activates notice without overlap", m.controls.visible = false and m.ring.visible = false and m.prompt.visible = false and m.prompt.active = false and m.upNext.visible = false and m.unRow.active = false and m.undo.visible = false and m.undoRow.active = false and m.sheetOpen = false and m.notice.visible = true and m.notice.active = true)

    ' Up Next countdown time sits right beside "Starts in" (not +350px to the right) ---
    unNodes = {
        unLabel: {text: "Up next", translation: [0, 0]},
        unTitle: {text: "The First Day", translation: [0, 0], boundingRect: function() as object : return {width: 200, height: 42} : end function},
        unSub: {text: "S1 E2   24 min", translation: [0, 0]},
        unWhen: {
            text: "Starts in", width: 350, wrap: true, maxLines: 2, translation: [0, 0],
            boundingRect: function() as object
                if m.width > 0 then return {width: m.width, height: 24}
                return {width: len(m.text) * 9, height: 24}
            end function
        },
        unWhenTime: {text: "0:20", translation: [0, 0], boundingRect: function() as object : return {width: 44, height: 24} : end function},
        unTrack: {visible: false, translation: [0, 0]},
        unBar: {visible: false, translation: [0, 0], width: 0},
        unPlate: {height: 0}
    }
    savedTop = m.top
    m.top = {
        _un: unNodes,
        findNode: function(id as string) as dynamic : return m._un[id] : end function
    }
    m.counting = false
    layoutCard()
    check("layoutCard sizes unWhen to its text when time is shown so countdown sits cleanly beside Starts in", unNodes.unWhen.width = 0 and unNodes.unWhen.wrap = false and unNodes.unWhenTime.translation[0] = 306 + 81 + 8)
    unNodes.unWhen.text = "Playback paused after several episodes. Confirm to keep going."
    unNodes.unWhenTime.text = ""
    layoutCard()
    check("layoutCard restores 350px wrap box on unWhen when no countdown time follows", unNodes.unWhen.width = 350 and unNodes.unWhen.wrap = true)
    m.top = savedTop

    ' Owner Stop stream custom reason message surfaced in PlayerScreen fail ---
    oTerm = sessionLeaseOutcome({ok: true, status: 200, data: {state: "ended", end: {reason: "terminated", message: "Server going down for maintenance"}}}, false)
    check("sessionLeaseOutcome surfaces owner stop message and Playback stopped title", oTerm.action = "fail" and oTerm.title = "Playback stopped" and oTerm.message = "Server going down for maintenance")
    oTermEmpty = sessionLeaseOutcome({ok: true, status: 200, data: {state: "ended", end: {reason: "terminated", message: "  "}}}, false)
    check("sessionLeaseOutcome uses owner-stopped fallback when terminated message is blank", oTermEmpty.action = "fail" and oTermEmpty.title = "Playback stopped" and oTermEmpty.message = "The server owner stopped this playback.")
    oStopReason = sessionLeaseOutcome({ok: false, status: 410, error: {code: "session_ended", message: "This playback has ended.", stop_reason: "Bedtime!"}}, false)
    check("sessionLeaseOutcome extracts explicit stop_reason directly from 410 error payload", oStopReason.action = "fail" and oStopReason.title = "Playback stopped" and oStopReason.message = "Bedtime!" and oStopReason.fetchEnded = false)

    ' End-to-end: PUT /progress gets 410 session_ended -> fetches GET /v1/playback/sessions/{id} -> shows owner message & hides HUD
    m.sent = []
    m.ended = false
    m.failed = false
    m.live = false
    m.last = 71.0
    m.fetchingEndedId = invalid
    m.session = {id: "ses_owner_stop"}
    m.controls.visible = true
    m.notice = {visible: false, active: false, icon: "", title: "", body: "", buttons: []}
    onProgress(ev({ok: false, status: 410, error: {code: "session_ended", message: "This playback has ended."}}, {id: "ses_owner_stop"}))
    check("onProgress 410 session_ended fetches session details before failing", m.sent.count() = 1 and m.sent[0].method = "GET" and m.sent[0].path = "/v1/playback/sessions/ses_owner_stop" and m.sent[0].callback = "onSessionEndedRead" and m.video.control = "stop")
    onSessionEndedRead(ev({ok: true, status: 200, data: {id: "ses_owner_stop", state: "ended", end: {reason: "terminated", message: "Dinner is ready!"}}}, m.sent[0].ctx))
    check("onSessionEndedRead surfaces owner custom message with Playback stopped title and hidden HUD", m.notice.visible = true and m.notice.title = "Playback stopped" and instr(1, m.notice.body, "Dinner is ready!") > 0 and m.controls.visible = false)

    ' --- Error classification — network retries never poison routes, media errors use canonical codes ---
    cNet1 = classifyVideoError(-1, "HTTP connect error", {category: "http", errcode: 503, dbgmsg: "503 Service Unavailable"}, false, false)
    check("errorCode -1 / category=http classifies as transient network_error with reportToServer=false", cNet1.code = "network_error" and cNet1.reportToServer = false and instr(1, cNet1.detail, "code=-1") > 0 and instr(1, cNet1.detail, "cat=http") > 0)
    cNet2 = classifyVideoError(-2, "Connection timed out", invalid, true, false)
    check("errorCode -2 timeout classifies as transient network_error with reportToServer=false", cNet2.code = "network_error" and cNet2.reportToServer = false)
    cHttpStatus = classifyVideoError(-3, "Segment fetch failed", {httpStatus: 404, dbgmsg: "segment preparing"}, true, false)
    check("errorInfo.httpStatus=404 classifies as transient network_error with reportToServer=false", cHttpStatus.code = "network_error" and cHttpStatus.reportToServer = false and instr(1, cHttpStatus.detail, "http=404") > 0)
    cEmptyManifest = classifyVideoError(-4, "Empty stream list", invalid, false, false)
    check("errorCode -4 empty manifest classifies as manifest_incompatible with reportToServer=true", cEmptyManifest.code = "manifest_incompatible" and cEmptyManifest.reportToServer = true)
    cEmptyManifestNet = classifyVideoError(-4, "HTTP 503 preparing playlist", invalid, false, false)
    check("errorCode -4 caused by HTTP 503 classifies as transient network_error", cEmptyManifestNet.code = "network_error" and cEmptyManifestNet.reportToServer = false)
    cMediaPre = classifyVideoError(-5, "Unsupported codec", {category: "mediaerror", dbgmsg: "hevc 10bit failed"}, false, false)
    check("errorCode -5 pre-first-frame classifies as source_not_supported", cMediaPre.code = "source_not_supported" and cMediaPre.reportToServer = true and instr(1, cMediaPre.detail, "cat=mediaerror") > 0)
    cMediaPost = classifyVideoError(-5, "Decoder error", {category: "mediaerror"}, true, false)
    check("errorCode -5 post-first-frame classifies as decode_error", cMediaPost.code = "decode_error" and cMediaPost.reportToServer = true)
    cAudioDec = classifyVideoError(-5, "Audio codec unsupported", {category: "mediaerror", dbgmsg: "audio decode failed"}, false, false)
    check("errorCode -5 audio decode classifies as audio_decode_error", cAudioDec.code = "audio_decode_error" and cAudioDec.reportToServer = true)
    cDrm = classifyVideoError(-6, "License failed", {category: "drm"}, false, false)
    check("errorCode -6 DRM classifies as source_not_supported", cDrm.code = "source_not_supported" and cDrm.reportToServer = true)
    cUnknown = classifyVideoError(-3, "Unknown error", invalid, true, false)
    check("errorCode -3 unknown classifies as engine_error (never legacy player_error)", cUnknown.code = "engine_error" and cUnknown.reportToServer = true)
    cPremature = classifyVideoError(0, "", invalid, true, true)
    check("premature finished classifies as engine_error (never legacy player_error)", cPremature.code = "engine_error" and cPremature.reportToServer = true and cPremature.detail = "premature_finish")

    ' End-to-end again() -> onRecheck() for network blip (-1): retries in place, sends ZERO PATCH failure!
    m.sent = []
    m.ended = false
    m.failed = false
    m.live = false
    m.tries = 0
    m.escalatedNetwork = false
    m.hasPlayed = true
    m.last = 45.0
    m.session = {id: "ses_net"}
    m.presentation = {url: "/s/movie.mp4", mode: "direct", generation: 1}
    m.retry = {control: "stop", duration: 0}
    m.video = {state: "error", position: 45.0, duration: 1000.0, control: "play", errorCode: -1, errorMsg: "Network lost", errorInfo: {category: "http", errcode: 503}, subtitleTrack: "", globalCaptionMode: "Off"}
    again(false)
    check("network error again() rechecks session first with network classification and errcode=503", m.sent.count() = 1 and m.sent[0].method = "GET" and m.sent[0].path = "/v1/playback/sessions/ses_net" and m.sent[0].ctx.failure.reportToServer = false and m.sent[0].ctx.failure.httpStatus = 503)
    onRecheck(ev({ok: true, status: 200, data: {id: "ses_net", state: "active", presentation: {url: "/s/movie.mp4", mode: "direct", generation: 1}}}, m.sent[0].ctx))
    check("network error onRecheck schedules backoff retry and sends ZERO PATCH failure", m.sent.count() = 1 and m.retry.control = "start" and m.retry.duration = 1)
    ' Transient reload preserves m.hasPlayed so subsequent media error is decode_error, not source_not_supported
    reload()
    check("transient reload preserves m.hasPlayed=true", m.hasPlayed = true)

    ' Persistent HTTP 404 (via errorInfo.errcode) escalates once to server after 2 tries instead of dead-ending
    m.sent = []
    m.tries = 2
    m.escalatedNetwork = false
    m.video.errorCode = -1
    m.video.errorMsg = "HTTP 404"
    m.video.errorInfo = {category: "http", errcode: 404}
    again(false)
    onRecheck(ev({ok: true, status: 200, data: {id: "ses_net", state: "active", presentation: {url: "/s/movie.mp4", mode: "direct", generation: 1}}}, m.sent[0].ctx))
    check("persistent HTTP 404 escalates once with network_error after 2 retries", m.sent.count() = 2 and m.sent[1].method = "PATCH" and m.sent[1].body.failure.code = "network_error" and m.escalatedNetwork = true)

    ' End-to-end again() -> onRecheck() for media error (-5 pre-first-frame): sends PATCH with source_not_supported!
    m.sent = []
    m.tries = 0
    m.hasPlayed = false
    m.video.errorCode = -5
    m.video.errorMsg = "Unsupported video profile"
    m.video.errorInfo = {category: "mediaerror", dbgmsg: "h264 10bit"}
    again(false)
    onRecheck(ev({ok: true, status: 200, data: {id: "ses_net", state: "active", presentation: {url: "/s/movie.mp4", mode: "direct", generation: 1}}}, m.sent[0].ctx))
    check("media error onRecheck sends PATCH failure with canonical source_not_supported code", m.sent.count() = 2 and m.sent[1].method = "PATCH" and m.sent[1].body.failure.code = "source_not_supported" and instr(1, m.sent[1].body.failure.detail, "code=-5") > 0)

    ' --- Live TV error escalation & fallback reload without stale startPositionMs ---
    m.sent = []
    m.ended = false
    m.failed = false
    m.live = true
    m.liveWindow = true
    m.tries = 0
    m.hasPlayed = false
    m.last = 90.0
    m.session = {id: "ses_live_fb"}
    m.presentation = {url: "/v1/live/ch1/master.m3u8", mode: "live", generation: 1}
    m.video = {state: "error", position: 90.0, duration: 120.0, control: "play", content: invalid, errorCode: -5, errorMsg: "Codec error", errorInfo: {category: "mediaerror"}, subtitleTrack: "", globalCaptionMode: "Off"}
    again(false)
    onRecheck(ev({ok: true, status: 200, data: {id: "ses_live_fb", state: "active", presentation: {url: "/v1/live/ch1/master.m3u8", mode: "live", generation: 1}}}, m.sent[0].ctx))
    check("live TV media error sends PATCH failure without bogus positionMs", m.sent.count() = 2 and m.sent[1].method = "PATCH" and m.sent[1].body.failure.code = "source_not_supported" and m.sent[1].body.positionMs = invalid)
    ' Server answers with bumped generation (same URL, transcoded fallback rung) -> reloads at live edge!
    onFailureAnswer(ev({ok: true, status: 200, data: {id: "ses_live_fb", state: "active", presentation: {url: "/v1/live/ch1/master.m3u8", mode: "live", generation: 2}}}, m.sent[1].ctx))
    check("live TV onFailureAnswer adopts new generation fallback and reloads at live edge", m.presentation.generation = 2 and m.atLiveEdge = true and m.video.content <> invalid and m.video.content.streamFormat = "hls")

    ' --- streamFormat() never returns invalid "ts" ---
    check("streamFormat never returns invalid ts for live or direct ts/m2ts", streamFormat({url: "/live/ch1", mode: "live"}) = "hls" and streamFormat({url: "/media/clip.ts", mode: "direct", container: "ts"}) = "hls" and streamFormat({url: "/media/disc.m2ts", mode: "direct", container: "m2ts"}) = "hls" and streamFormat({url: "/media/film.mkv", mode: "direct", container: "mkv"}) = "mkv" and streamFormat({url: "/media/film.mp4", mode: "direct", container: "mp4"}) = "mp4")

    ' --- HTTPS ContentNode sets common:/certs/ca-bundle.crt ---
    m.live = false
    m.global = {origin: "https://demo.getportico.tv"}
    load({url: "/v1/media/s1/master.m3u8", mode: "transcode"})
    check("load() sets httpCertificatesFile=common:/certs/ca-bundle.crt on HTTPS streams", m.video.content <> invalid and m.video.content.httpCertificatesFile = "common:/certs/ca-bundle.crt")
    m.global = {origin: "http://192.168.1.20:32500"}
    load({url: "/v1/media/s1/master.m3u8", mode: "transcode"})
    check("load() leaves httpCertificatesFile unset on plain HTTP streams", m.video.content <> invalid and (m.video.content.httpCertificatesFile = invalid or m.video.content.httpCertificatesFile = ""))

    ' --- Pre-play capability dirty check before POST /v1/playback/sessions ---
    m.sent = []
    m.ended = false
    m.live = false
    m.capsSyncedThisStart = false
    m.global = {origin: "http://home.example", capsState: {published: false, digest: ""}}
    m.queueAsked = true
    m.queue = invalid
    m.options = {versions: []}
    m.prefs = {}
    m.top.item = {id: "mv_cap_test", kind: "movie", title: "Cap Film"}
    start()
    check("unpublished capsState triggers PUT /v1/devices/current/capabilities before POST /v1/playback/sessions", m.sent.count() = 1 and m.sent[0].method = "PUT" and m.sent[0].path = "/v1/devices/current/capabilities")
    onPrePlayCaps(ev({ok: true, status: 200, data: {}}, m.sent[0].ctx))
    check("onPrePlayCaps updates global capsState and proceeds to POST /v1/playback/sessions", m.global.capsState.published = true and m.sent.count() = 2 and m.sent[1].method = "POST" and m.sent[1].path = "/v1/playback/sessions")
    ' Second start with matching published digest skips PUT completely!
    m.sent = []
    m.capsSyncedThisStart = false
    start()
    check("matching published capsState skips PUT and goes directly to POST /v1/playback/sessions", m.sent.count() = 1 and m.sent[0].method = "POST" and m.sent[0].path = "/v1/playback/sessions")

    ' Rejected capsState with matching digest also skips redundant pre-play PUT!
    m.sent = []
    m.capsSyncedThisStart = false
    m.global.capsState = {published: false, rejected: true, digest: m.global.capsState.digest}
    start()
    check("matching rejected capsState skips PUT and goes directly to POST /v1/playback/sessions", m.sent.count() = 1 and m.sent[0].method = "POST" and m.sent[0].path = "/v1/playback/sessions")

    ' enableCaptionMode writes captionRestore to registry; leave() restores only if still "On" and clears registry
    m.ended = false
    m.session = invalid
    m.group = invalid
    m._store = {}
    m.priorCaptionMode = invalid
    m.captionModeOverridden = false
    m.video.globalCaptionMode = "Off"
    enableCaptionMode()
    check("enableCaptionMode persists captionRestore=Off in registry", m.video.globalCaptionMode = "On" and m.captionModeOverridden = true and storeRead("captionRestore") = "Off")
    leave(false)
    check("leave() restores prior globalCaptionMode and clears captionRestore registry key", m.video.globalCaptionMode = "Off" and m.captionModeOverridden = false and storeRead("captionRestore") = "")

    ' If user changed captions via * button during playback, restoreCaptionMode does not overwrite their choice
    m.priorCaptionMode = "Off"
    m.captionModeOverridden = true
    m.video.globalCaptionMode = "Instant replay"
    restoreCaptionMode()
    check("restoreCaptionMode preserves user * button caption change", m.video.globalCaptionMode = "Instant replay" and m.captionModeOverridden = false)

    ' Finished screen ambient backdrop: layers media art via Backdrop.art when present, leaves empty when absent or backdrops disabled, and clears on replay/teardown
    finNodes = {
        finBack: {art: "stale"},
        finTitle: {text: ""},
        finMeta: {text: ""},
        unStill: {uri: ""},
        undoRun: {control: "stop"},
        spin: {control: "stop"},
        waitText: {text: ""},
        waitTitle: {text: ""},
        title: {text: ""},
        code: {text: "", boundingRect: function() as object : return {width: 0, height: 0} : end function},
        sub: {text: "", translation: [0, 0], width: 0}
    }
    m._finNodes = finNodes
    m.sent = []
    m.f = frames().player
    m.global = {looks: {showBackdrops: true}, together: {phase: "idle"}}
    m.finRow = {buttons: [], active: false}
    m.finStars = {visible: true, active: false, stars: 0}
    m.finRelated = {visible: true, active: false, cards: invalid}
    m.finished = {visible: false}
    m.wait = {visible: false}
    m.controls = {visible: false}
    m.prompt = {visible: false, active: false}
    m.undo = {visible: false}
    m.undoRow = {active: false}
    m.upNext = {visible: false}
    m.unRow = {active: false}
    m.miniGuide = {visible: false, active: false}
    m.confirm = {visible: false}
    m.notice = {visible: false, active: false}
    m.top = {
        item: {id: "m1", kind: "movie", title: "Timecode AV1 1080p", images: {}},
        startOver: false,
        together: false,
        findNode: function(id as string) as dynamic
            if m._nodes.doesExist(id) then return m._nodes[id]
            return invalid
        end function,
        _nodes: finNodes
    }
    showFinished()
    check("showFinished without artwork leaves finBack.art empty so standard ambient backdrop shows", finNodes.finBack.art = "" and m.finished.visible = true and finNodes.finTitle.text = "Timecode AV1 1080p")

    m.top.item = {id: "m2", kind: "movie", title: "Arrival", year: 2016, durationMs: 6960000, images: {backdrop: "/v1/images/arrival-bd"}}
    showFinished()
    check("showFinished with artwork sets finBack.art to 1344x756 imageUrl", finNodes.finBack.art = "/v1/images/arrival-bd?w=1344&h=756")

    releasePlayerResources()
    check("releasePlayerResources clears finBack.art", finNodes.finBack.art = "")

    m.global.looks.showBackdrops = false
    showFinished()
    check("showFinished respects showBackdrops=false by clearing finBack.art", finNodes.finBack.art = "")

    m.global.looks.showBackdrops = true
    showFinished()
    onFinished({getData: function() as string : return "replay" : end function})
    check("onFinished(replay) clears finBack.art to free texture memory", finNodes.finBack.art = "")

    ' --- Stale pre-seek progress suppression & clean EOF reporting ---
    m.sent = []
    m._seq = {}
    m.ended = false
    m.failed = false
    m.live = false
    m.group = invalid
    m.sheetOpen = true
    m.controls = {visible: false}
    m.miniGuide = {visible: false}
    m.prompt = {visible: false, active: false}
    m.undo = {visible: false}
    m.undoRow = {active: false}
    m.upNext = {visible: false}
    m.unRow = {active: false}
    m.finished = {visible: false}
    m.finRow = {buttons: [], active: false}
    m.finStars = {visible: false, active: false, stars: 0}
    m.finRelated = {visible: false, active: false, cards: invalid}
    m.notice = {visible: false, active: false}
    m.wait = {visible: false}
    m.report = {control: "start", duration: 10}
    m.tick = {control: "start"}
    m.hide = {control: "stop"}
    m.settle = {control: "stop"}
    m.again = {control: "stop"}
    m.retry = {control: "stop"}
    m.playedMs = 120000
    m.clockRunning = false
    m.hasPlayed = true
    m.loading = false
    m.atEof = false
    m.seekInFlight = false
    m.seekTarget = -1.0
    m.seekFrom = 0.0
    m.seekSettleUntil = 0
    m.changeInFlight = false
    m.stoppedForChange = false
    m.duration = 7665.0
    m.last = 1853.143
    m.loadedAt = 0
    m.pending = 7566.0
    m.scrub = false
    m.session = {id: "ses_lala", progressToken: "tok_lala"}
    m.presentation = {url: "/v1/media/lala/master.m3u8", mode: "transcode", generation: 1}
    m.video = {state: "playing", position: 1853.143, duration: 7665.0, control: "play", seek: 0.0, content: invalid, errorCode: 0, errorMsg: "", subtitleTrack: "", audioTrack: "", globalCaptionMode: "Instant replay", suppressCaptions: true, availableAudioTracks: [], availableSubtitleTracks: []}
    m.global = {origin: "http://home.example", looks: {showBackdrops: true}, together: {phase: "idle"}}
    m.top = {
        item: {id: "mv_lala", kind: "movie", title: "La La Land", durationMs: 7665000, images: {}},
        startOver: false, together: false, ready: true, closed: false, menu: invalid,
        findNode: function(id as string) as dynamic
            if m._nodes.doesExist(id) then return m._nodes[id]
            return invalid
        end function,
        _nodes: finNodes
    }

    ' Seeking on a converted stream sends PATCH seek and ZERO stale pre-seek PUT /progress
    applySeek()
    check("converted applySeek sends only PATCH seek (no stale pre-seek PUT /progress)", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].body.seek.positionMs = 7566000 and m.seekInFlight = true and m.seekTarget = 7566.0)
    ' Periodic progress timer while seek PATCH is in flight is suppressed
    sendProgress()
    check("sendProgress suppressed while seek PATCH is in flight", m.sent.count() = 1)
    ' Stale pre-seek onPosition tick must NOT clobber m.last
    m.video.position = 1854.0
    onPosition()
    check("stale pre-seek onPosition tick does not overwrite m.last", m.last = 7566.0 and m.seekTarget = 7566.0)
    ' Seek answer arrives; before video jumps, sendProgress reports target seek position (never 1854s)
    onSeekAnswer(ev({ok: true, data: {id: "ses_lala", presentation: {url: "/v1/media/lala/master.m3u8", mode: "transcode", generation: 1}}}, m.sent[0].ctx))
    check("onSeekAnswer clears seekInFlight and applies video.seek", m.seekInFlight = false and m.video.seek = 7566.0 and m.seekTarget = 7566.0)
    sendProgress()
    check("pre-settle sendProgress reports target seek position instead of stale video.position", m.sent.count() = 2 and m.sent[1].method = "PUT" and m.sent[1].body.positionMs = 7566000)
    ' Video settles near target -> clears m.seekTarget and tracks normal playback
    m.video.position = 7562.0
    onPosition()
    check("onPosition near seekTarget clears m.seekTarget and updates m.last", m.seekTarget = -1.0 and m.last = 7562.0)
    ' Advance to natural EOF with caption override active -> showFinished sends clean EOF position and restores caption mode
    m.priorCaptionMode = "Instant replay"
    m.captionModeOverridden = true
    m.video.globalCaptionMode = "On"
    m.video.position = 7664.0
    onPosition()
    m.video.position = 0.0
    m.video.state = "finished"
    onVideoState()
    check("natural EOF sends clean end-of-item DELETE positionMs=7665000 (not 0 or stale pre-seek) and restores caption mode at Finished", m.sent.count() >= 3 and m.sent[2].method = "DELETE" and m.sent[2].body.positionMs = 7665000 and m.video.globalCaptionMode = "Instant replay" and m.captionModeOverridden = false and m.finished.visible = true)

    ' Direct-play applySeek reports target seek positionMs (never stale pre-seek video.position)
    m.sent = []
    m.ended = false
    m.sheetOpen = true
    m.finished.visible = false
    m.atEof = false
    m.seekTarget = -1.0
    m.seekInFlight = false
    m.session = {id: "ses_dp"}
    m.presentation = {url: "/v1/media/dp.mp4", mode: "direct", generation: 1}
    m.video.state = "playing"
    m.video.position = 400.0
    m.duration = 1800.0
    m.last = 400.0
    m.pending = 1200.0
    applySeek()
    check("direct-play applySeek reports target seek positionMs=1200000 instead of stale 400000", m.sent.count() = 1 and m.sent[0].method = "PUT" and m.sent[0].body.positionMs = 1200000 and m.video.seek = 1200.0)

    ' --- Subtitle track matching, live in-place switching, default activation, and Off ---
    m.sent = []
    m._seq = {}
    m._store = {}
    m.ended = false
    m.live = false
    m.sheetOpen = true
    m.priorCaptionMode = "Instant replay"
    m.captionModeOverridden = false
    m.global = {origin: "http://home.example"}
    m.session = {id: "ses_sub", versionId: "v1"}
    m.options = {
        versions: [{
            id: "v1",
            audio: [{id: "a1", language: "en"}],
            subtitles: [
                {id: "sub_en", language: "en", format: "srt"},
                {id: "sub_fr", language: "fr", format: "srt"},
                {id: "sub_es", language: "es", format: "srt"}
            ]
        }],
        qualities: [{mode: "original"}, {mode: "fixed", id: "1080p-high"}]
    }
    subFiles = [
        {trackId: "sub_fr", format: "vtt", url: "/v1/media/subtitles/g1/sub_fr/1.vtt"},
        {trackId: "sub_en", format: "vtt", url: "/v1/media/subtitles/g1/sub_en/1.vtt"},
        {trackId: "sub_es", format: "vtt", url: "/v1/media/subtitles/g1/sub_es/1.vtt"}
    ]
    ' (b) Initial load with remembered/default active subtitle (French) enters scoped On mode & puts active track first
    m.video = {
        state: "playing", position: 15.0, duration: 180.0, control: "play", content: invalid,
        subtitleTrack: "", audioTrack: "", globalCaptionMode: "Instant replay", suppressCaptions: false,
        availableAudioTracks: [], availableSubtitleTracks: []
    }
    pMp4Fr = {url: "/v1/media/h264.mp4", mode: "direct", container: "mp4", generation: 1, audioTrackId: "a1", subtitle: {trackId: "sub_fr", delivery: "sidecar"}, subtitles: subFiles, quality: {mode: "original"}}
    builtTracks = buildSubtitleTracks(pMp4Fr)
    load(pMp4Fr)
    check("load() with default/remembered subtitle activates scoped globalCaptionMode=On and orders active track first", m.video.globalCaptionMode = "On" and m.video.suppressCaptions = false and m.captionModeOverridden = true and builtTracks[0].TrackName = "http://home.example/v1/media/subtitles/g1/sub_fr/1.vtt" and builtTracks[0].Language = "fr")

    ' (a) Roku populates availableSubtitleTracks with webvtt/ prefixed TrackNames; onLiveTracks syncs exact TrackName
    m.video.availableSubtitleTracks = [
        {TrackName: "webvtt/http://home.example/v1/media/subtitles/g1/sub_fr/1.vtt", Language: "fr", Description: "French"},
        {TrackName: "webvtt/http://home.example/v1/media/subtitles/g1/sub_en/1.vtt", Language: "en", Description: "English"},
        {TrackName: "webvtt/http://home.example/v1/media/subtitles/g1/sub_es/1.vtt", Language: "es", Description: "Spanish"}
    ]
    onLiveTracks()
    check("onLiveTracks in VOD mode matches Roku-prefixed webvtt/ TrackName", m.video.subtitleTrack = "webvtt/http://home.example/v1/media/subtitles/g1/sub_fr/1.vtt")

    ' (a) In-place switch from French -> English on direct-play MP4 swaps subtitleTrack to exact Roku TrackName without reload
    prevContent = m.video.content
    onMenuChosen({getData: function() as string : return "sub:sub_en" : end function})
    m.sheetOpen = true
    pMp4En = {url: "/v1/media/h264.mp4", mode: "direct", container: "mp4", generation: 1, audioTrackId: "a1", subtitle: {trackId: "sub_en", delivery: "sidecar"}, subtitles: subFiles, quality: {mode: "original"}}
    onChanged(ev({ok: true, data: {id: "ses_sub", versionId: "v1", presentation: pMp4En}}, m.sent[0].ctx))
    check("in-place sidecar switch updates video.subtitleTrack to English webvtt/ TrackName without reload", m.video.subtitleTrack = "webvtt/http://home.example/v1/media/subtitles/g1/sub_en/1.vtt" and m.video.suppressCaptions = false and m.video.content.isSameNode(prevContent))

    ' (a) Embedded MKV SRT tracks (no sidecar URL in availableSubtitleTracks) match Spanish by language & description
    mkvTracks = [
        {TrackName: "srt/0", Language: "eng", Description: "English"},
        {TrackName: "srt/1", Language: "spa", Description: "Spanish"}
    ]
    pMkvEs = {url: "/v1/media/remux.mkv", mode: "direct", container: "mkv", generation: 1, subtitle: {trackId: "sub_es", delivery: "sidecar"}, subtitles: subFiles}
    check("matchSubtitleTrack matches embedded MKV Spanish SRT track when Roku omits sidecar URLs", matchSubtitleTrack(pMkvEs, mkvTracks, m.options.versions[0].subtitles, "http://home.example") = "srt/1")

    ' (c) Turning Subtitles Off on a converted 1080p HLS stream dispatches PATCH trackId=invalid, clears subtitleTrack, suppresses captions, and restores caption mode
    m.sent = []
    m.presentation = {url: "/v1/media/conv/master.m3u8", mode: "transcode", generation: 2, audioTrackId: "a1", subtitle: {trackId: "sub_en", delivery: "sidecar"}, subtitles: subFiles, quality: {mode: "fixed", id: "1080p-high"}}
    m.video.availableSubtitleTracks = [
        {TrackName: "webvtt/0", Language: "eng", Description: "English"},
        {TrackName: "webvtt/1", Language: "spa", Description: "Spanish"}
    ]
    drawSubtitle(m.presentation, false)
    check("converted HLS active English selects webvtt/0 with captions unsuppressed", m.video.subtitleTrack = "webvtt/0" and m.video.suppressCaptions = false and m.video.globalCaptionMode = "On")
    onMenuChosen({getData: function() as string : return "sub:" : end function})
    check("Subtitles Off dispatches PATCH with subtitles.trackId=invalid", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].body.subtitles <> invalid and m.sent[0].body.subtitles.trackId = invalid)
    m.sheetOpen = true
    pHlsOff = {url: "/v1/media/conv/master.m3u8", mode: "transcode", generation: 2, audioTrackId: "a1", subtitle: invalid, subtitles: subFiles, quality: {mode: "fixed", id: "1080p-high"}}
    onChanged(ev({ok: true, data: {id: "ses_sub", versionId: "v1", presentation: pHlsOff}}, m.sent[0].ctx))
    check("Subtitles Off clears subtitleTrack, sets suppressCaptions=true, and restores prior caption mode", m.video.subtitleTrack = "" and m.video.suppressCaptions = true and m.video.globalCaptionMode = "Instant replay" and m.captionModeOverridden = false)
    ' Subsequent reload while Subtitles Off (e.g. quality switch) keeps suppressCaptions=true even when HLS exposes webvtt/0
    pHlsOffReload = {url: "/v1/media/conv2/master.m3u8", mode: "transcode", generation: 3, audioTrackId: "a1", subtitle: invalid, subtitles: subFiles, quality: {mode: "fixed", id: "1080p-high"}}
    load(pHlsOffReload)
    onLiveTracks()
    check("reload with Subtitles Off keeps suppressCaptions=true and subtitleTrack empty", m.video.subtitleTrack = "" and m.video.suppressCaptions = true and m.video.globalCaptionMode = "Instant replay")

    ' --- Quality switch past 85% preserves position & eliminates double-load / 410 race ---
    m.sent = []
    m._seq = {}
    m.ended = false
    m.live = false
    m.sheetOpen = true
    m.loading = false
    m.atEof = false
    m.seekTarget = -1.0
    m.seekInFlight = false
    m.changeInFlight = false
    m.stoppedForChange = false
    m.duration = 180.0
    m.last = 170.0
    m.hasPlayed = true
    m.tries = 0
    m.retry = {control: "stop", duration: 0}
    m.again = {control: "stop", duration: 0}
    m.session = {id: "ses_q", versionId: "v1"}
    m.presentation = {url: "/v1/media/240p/master.m3u8", mode: "transcode", generation: 3, quality: {mode: "fixed", id: "240p"}}
    m.options = {versions: [{id: "v1", audio: [], subtitles: []}], qualities: [{mode: "original"}, {mode: "fixed", id: "720p-high"}, {mode: "fixed", id: "240p"}]}
    m.video = {state: "playing", position: 170.0, duration: 180.0, control: "play", content: invalid, errorCode: 0, errorMsg: "", errorInfo: invalid, subtitleTrack: "", globalCaptionMode: "Off", suppressCaptions: true, availableSubtitleTracks: []}
    ' Switch back to Original at 2:50 of 3:00 (94% watched, past 85%)
    onMenuChosen({getData: function() as string : return "qua:0" : end function})
    check("quality switch stops old stream immediately and sends explicit positionMs=170000", m.sent.count() = 1 and m.sent[0].method = "PATCH" and m.sent[0].body.positionMs = 170000 and m.video.control = "stop" and m.changeInFlight = true)
    ' Simulate transient HTTP 410 video error & periodic progress while PATCH is in flight -> BOTH must be ignored!
    m.video.errorCode = -1
    m.video.errorInfo = {category: "http", errcode: 410}
    again(false)
    sendProgress()
    check("transient 410 error and sendProgress during in-flight quality switch trigger zero extra requests", m.sent.count() = 1 and m.retry.control = "stop")
    ' Even if server answers Original with startPositionMs=0 (past 85%), Roku preserves playStart=170!
    m.sheetOpen = true
    pOrig = {url: "/v1/media/orig.mp4", mode: "direct", container: "mp4", generation: 4, startPositionMs: 0, quality: {mode: "original"}}
    onChanged(ev({ok: true, data: {id: "ses_q", versionId: "v1", presentation: pOrig}}, m.sent[0].ctx))
    check("quality switch back to Original past 85% preserves playStart=170 instead of restarting at 0:00", m.video.content <> invalid and m.video.content.playStart = 170.0 and m.last = 170.0 and m.changeInFlight = false and m.retry.control = "stop")

    ' Stale onRecheck from BEFORE a quality switch is fenced by recheck seq and never schedules a second reload
    m.sent = []
    m.tries = 0
    m.changeInFlight = false
    m.video.errorCode = -1
    m.video.errorInfo = {category: "http", errcode: 503}
    again(false)
    staleRecheckCtx = m.sent[0].ctx
    ' Now quality switch loads generation 5 -> bumps recheck seq
    load({url: "/v1/media/orig2.mp4", mode: "direct", container: "mp4", generation: 5, startPositionMs: 60000, quality: {mode: "original"}})
    ' Stale onRecheck from before load arrives -> must be dropped so m.retry stays stopped (no double-load!)
    onRecheck(ev({ok: true, status: 200, data: {id: "ses_q", state: "active", presentation: {url: "/v1/media/orig2.mp4", mode: "direct", generation: 5}}}, staleRecheckCtx))
    check("stale onRecheck arriving after quality switch load is dropped and never triggers double-load retry", m.retry.control = "stop")

    ' Quality switch at 179.5s of 180s clamps playStart to 178s so Roku MP4 does not wrap to 0:00
    m.sent = []
    m.video.position = 179.5
    m.last = 179.5
    m.seekTarget = -1.0
    m.presentation = {url: "/v1/media/240p/master.m3u8", mode: "transcode", generation: 5, quality: {mode: "fixed", id: "240p"}}
    onMenuChosen({getData: function() as string : return "qua:0" : end function})
    check("quality switch at 179.5s/180s clamps positionMs to 178000 to avoid EOF wrap to 0:00", m.sent.count() = 1 and m.sent[0].body.positionMs = 178000)

    ' PlayerScreen init() caches and positions m.hintsNode before makeHints() populates m.hints
    initNodes = {}
    for each id in [
        "undoStop", "video", "controls", "notice", "buttons", "ring", "knob", "knobRing",
        "played", "ahead", "was", "track", "at", "left", "clock", "ends", "hints", "flab",
        "pillRing", "hide", "report", "tick", "settle", "again", "title", "code", "sub",
        "flabText", "retry", "stall", "wait", "spinner", "spin", "waitTitle", "waitText", "prompt", "upNext",
        "unRow", "finished", "finRow", "unLabel", "unTitle", "unSub", "unWhen", "unWhenTime",
        "unTrack", "unBar", "finLabel", "finTitle", "finMeta", "undo", "undoRow", "undoRun",
        "undoText", "count", "sleep", "unattended", "follow", "times", "edge", "liveDot", "flabPlate", "undoPlate",
        "undoTick", "undoTrack", "undoLeft", "unPlate", "unBack", "unStill", "finStars",
        "finRelated", "pillPlate", "pillName", "pillState", "tools", "miniGuide", "confirm",
        "scrubBox", "scrubPlate", "scrubBack", "scrubClip", "scrubSheet", "scrubTime", "scrubBorder"
    ]
        initNodes[id] = mkPlayerNode(id)
    end for
    m.top = {
        item: invalid,
        nodes: initNodes,
        findNode: function(id as string) as dynamic : return m.nodes[id] : end function
    }
    m.hints = invalid
    m.hintsNode = invalid
    init()
    fPlayer = frames().player
    check("PlayerScreen init() positions m.hintsNode and builds 4 scrub hints without crashing", m.hintsNode <> invalid and m.hintsNode.id = "hints" and m.hintsNode.translation[0] = fPlayer.left and m.hintsNode.translation[1] = fPlayer.buttonsY + 26 and m.hints <> invalid and m.hints.count() = 4 and m.hintsNode.getChildCount() = 12)

    ' Buffering stall watchdog: arms on buffering, stops on playing/paused, surfaces Playback failed on timeout
    m.sent = []
    m.ended = false
    m.failed = false
    m.live = false
    m.loading = false
    m.hasPlayed = true
    m.last = 42.0
    m.duration = 600.0
    m.session = {id: "ses_stall"}
    m.presentation = {url: "/s/transcode.m3u8", mode: "transcode", generation: 1}
    m.top.item = {id: "mv_stall", kind: "movie", title: "Stalled Film"}
    m.top.menu = invalid
    m.top.ready = false
    m.controls.visible = false
    m.notice.visible = false
    m.notice.active = false
    m.video.state = "buffering"
    m.video.position = 42.0
    m.video.duration = 600.0
    m.video.errorCode = 0
    m.video.control = "play"
    m.stall.control = "stop"
    m.stallArmed = false
    onVideoState()
    check("entering buffering arms stall watchdog and shows Catching up spinner", m.stall.control = "start" and m.stallArmed = true and m.wait.visible = true and initNodes["waitText"].text = "Catching up…")
    m.video.state = "playing"
    onVideoState()
    check("transitioning to playing disarms stall watchdog and clears spinner", m.stall.control = "stop" and m.stallArmed = false and m.wait.visible = false)
    ' Stale timer fire after resuming playback is a safe no-op
    onBufferStall()
    check("onBufferStall is ignored once video left buffering state", m.failed = false and m.notice.visible = false)
    ' Continuous buffering until stall deadline fails cleanly with saved position and zero engine_error PATCH
    m.video.state = "buffering"
    onVideoState()
    check("re-entering buffering re-arms stall watchdog", m.stall.control = "start" and m.stallArmed = true)
    onBufferStall()
    check("onBufferStall surfaces Playback failed notice with saved place, stops video, and never sends error PATCH", m.failed = true and m.notice.visible = true and m.notice.active = true and m.notice.title = "Playback failed" and instr(1, m.notice.body, "0:42") > 0 and m.wait.visible = false and m.video.control = "stop" and m.stall.control = "stop" and m.sent.count() = 0)

    ' The play begins once. Focus coming back to the player never begins another
    init()
    m.top.active = true
    m.top.together = false
    m.top.startOver = false
    m.top.item = {id: "mv_1", kind: "movie", title: "Film", versionId: "v1"}
    m.top.closed = false
    m.top.hasFocus = function() as boolean : return true : end function
    m.top.setFocus = sub(v as boolean) : end sub
    m.top.isInFocusChain = function() as boolean : return true : end function
    m.sent = []
    m.queueAsked = true
    m.options = {versions: [{id: "v1", audio: [], subtitles: []}], qualities: [], markers: [{id: "m_intro", type: "intro", startMs: 0, endMs: 90000, automaticSafe: false}]}
    m.prefs = {}
    m.finished.visible = false
    m.notice.visible = false
    m.controls.visible = false
    m.miniGuide.visible = false
    m.confirm.visible = false
    onActive()
    check("the player begins the play when it is first shown", sentTo("POST", "/v1/playback/sessions") = 1)
    firstStart = lastTo("POST", "/v1/playback/sessions")
    onActive()
    check("focus coming back while the start is on its way asks for no second session", sentTo("POST", "/v1/playback/sessions") = 1)

    ' A start answered after the play failed is not taken up, and its session does not stay open
    fail("The stream could not be started.")
    m.sent = []
    onSession(ev({ok: true, status: 201, data: {id: "ses_late", presentation: {url: "/s/late.mp4", mode: "direct"}}}, firstStart.ctx))
    check("a start answered after the failure leaves Try again in place and ends the late session", m.failed = true and m.session = invalid and m.notice.visible = true and m.sent.count() = 1 and m.sent[0].method = "DELETE" and m.sent[0].path = "/v1/playback/sessions/ses_late")
    m.sent = []
    onActive()
    check("focus coming back to a failed play does not start it behind the notice", m.sent.count() = 0 and m.notice.active = true)

    ' Two answers to one start (asked twice under one key) name the same session: the second is no orphan
    m.failed = false
    m.notice.visible = false
    m.startKey = "key-1"
    m.sent = []
    onSession(ev({ok: true, status: 201, data: {id: "ses_same", presentation: {url: "/s/a.mp4", mode: "direct"}}}, {seq: curSeq("start") - 1, key: "key-1"}))
    check("an overtaken answer to the same start is not ended as an orphan", m.sent.count() = 0)

    ' Closing hands over what opens next, and the answer that says the place is saved
    m.session = {id: "ses_1"}
    m.ended = false
    m.presentation = {url: "/s/a.mp4", mode: "direct", generation: 1}
    m.relatedItems = [{id: "mv_2", kind: "movie", title: "Another film"}]
    m.sent = []
    m.top.opensNext = invalid
    onFinishedRelated({getData: function() as integer : return 0 : end function})
    check("a title picked under More like this goes over with the close", m.top.closed = true and m.top.opensNext.item.id = "mv_2" and m.top.opensNext.play = false)
    freshPlay()
    leave(true)
    check("leaving gives the scene the save it is to wait for", m.top.closed = true and m.top.opensNext = invalid and m.top.stopReply <> invalid and m.sent[0].method = "DELETE")

    ' The lineup is read from the field once a tune: what paints or loops uses the kept channels
    lineup = []
    for i = 1 to 3
        lineup.push({channel: {id: "ch" + i.toStr(), name: "Channel", number: i.toStr()}, programmes: []})
    end for
    keepLineup({kind: "channel", channel: {id: "ch3"}, lineup: lineup})
    check("the channels either side are kept, going round at the ends", neighbour(1).channel.id = "ch1" and neighbour(-1).channel.id = "ch2" and m.lineup.count() = 3)
    keepLineup({kind: "channel", channel: {id: "ch9"}, lineup: lineup})
    check("a channel that is not in the lineup has no neighbours", neighbour(1) = invalid and neighbour(-1) = invalid)

    ' While a stream loads or a jump lands, the position is not where the picture is: no prompt
    freshPlay()
    m.video.position = 0.0
    m.loading = true
    updatePrompt()
    check("no Skip intro while a stream is being loaded", m.prompt.visible = false)
    m.loading = false
    m.seekTarget = 600.0
    updatePrompt()
    check("no Skip intro while a jump has not landed", m.prompt.visible = false)
    m.seekTarget = -1.0
    updatePrompt()
    check("Skip intro once the picture is there", m.prompt.visible = true)

    ' An error left alone while a change was with the server is dealt with when the stream stays
    freshPlay()
    m.video.state = "error"
    m.video.errorCode = -1
    m.video.errorInfo = {category: "http", errcode: 503}
    m.changeInFlight = true
    onVideoState()
    check("an error during a change waits for its answer", m.sent.count() = 0)
    m.sent = []
    m.changeInFlight = false
    settleVideo()
    check("and is recovered once the same stream stays", m.sent.count() = 1 and m.sent[0].method = "GET")

    ' A card at the end of a title is not playing, and does not hold its stream for ever
    freshPlay()
    m.atEof = true
    m.cardMode = "still"
    sendProgress()
    check("a card waiting at the end reports paused", m.sent[0].body.state = "paused")
    waitForAnswer()
    check("and is given a limited time", m.top.findNode("unattended").control = "start")
    onUnattended()
    check("nobody answering ends the play", m.top.closed = true and m.ended = true)
    freshPlay()
    m.atEof = false
    m.cardMode = "end"
    onUnattended()
    check("a play that went on is not ended by that timer", m.ended = false)

    ' The sleep timer stops what would start by itself
    freshPlay()
    m.next = {entryId: "e2", itemId: "ep_2", title: "Next"}
    m.atEof = true
    m.cardMode = "count"
    m.counting = true
    m.top.findNode("count").control = "start"
    onSleep()
    check("sleep during the countdown stops it, and the next title waits for Play now", m.counting = false and m.top.findNode("count").control = "stop" and m.cardMode = "end" and m.ended = false)
    freshPlay()
    m.session = invalid
    onSleep()
    check("sleep while the next title is being made ready ends the play", m.ended = true)
    freshPlay()
    onSleep()
    check("sleep during a title pauses it", m.video.control = "pause" and m.ended = false)

    seekWhilePaused()
    captionsClearOfControls()

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

' A place chosen while paused waits for OK or Play, whichever button had focus when it was chosen.
sub seekWhilePaused()
    paused = {state: "paused", position: 100.0, duration: 1000.0, control: "", seek: 0.0}
    for each confirm in ["OK", "play"]
        readySeek(paused)
        onKeyEvent("OK", true)
        check("Forward while paused marks a place and does not move the picture", m.scrub and m.pending = 130.0 and m.video.seek = 0.0)
        onKeyEvent("right", true)
        onKeyEvent("left", true)
        onKeyEvent("left", true)
        check("Left and Right then move the mark, not the focus behind the hints", m.pending = 140.0 and m.focus = 2)
        onKeyEvent(confirm, true)
        check(confirm + " goes to the mark without adding another skip", m.video.seek = 140.0 and m.pending = -1 and not m.scrub and m.video.control = "")
    end for
    readySeek(paused)
    onKeyEvent("fastforward", true)
    onKeyEvent("down", true)
    check("Down puts the mark away", m.pending = -1 and not m.scrub and m.video.seek = 0.0)

    ' while playing, taps still add up and land by themselves
    readySeek({state: "playing", position: 100.0, duration: 1000.0, control: "", seek: 0.0})
    onKeyEvent("OK", true)
    onKeyEvent("OK", true)
    check("two taps on Forward while playing add up", m.pending = 160.0 and not m.scrub and m.settle.control = "start")
    onKeyEvent("play", true)
    check("Pause before they land leaves the mark waiting for OK", m.video.control = "pause" and m.scrub and m.pending = 160.0 and m.settle.control = "stop")

    ' live: the seek bar's line is Go to live there, which a waiting place comes before
    readySeek(paused)
    m.live = true
    m.liveWindow = true
    m.presentation = {mode: "live"}
    onKeyEvent("rewind", true)
    onKeyEvent("OK", true)
    check("a place chosen in a live window is honoured too", m.video.seek = 90.0 and not m.scrub)
    m.live = false
end sub

sub readySeek(video as object)
    m.video = {}
    m.video.append(video)
    m.sent = []
    m.live = false
    m.liveWindow = false
    m.group = invalid
    m.ended = false
    m.failed = false
    m.cardMode = ""
    m.sheetOpen = true       ' raise() draws nothing: only the keys are under test
    m.controls = {visible: true}
    m.finished = {visible: false}
    m.notice = {visible: false}
    m.settle = {control: "stop"}
    m.session = {id: "s"}
    m.presentation = {mode: "direct"}
    m.duration = 1000.0
    m.pending = -1
    m.scrub = false
    m.seekTarget = -1.0
    m.last = 100.0
    m.backSeconds = 10
    m.forwardSeconds = 30
    m.playIndex = 1
    m.row = [{kind: "back"}, {kind: "play"}, {kind: "forward"}]
    m.focus = 2
end sub

' Captions stand above whatever covers the foot of the picture, and go back when it leaves.
sub captionsClearOfControls()
    m.f = frames().player
    m.video = {captionRenderArea: invalid}
    m.captionsKey = ""
    m.controls = {visible: true}
    m.scrubBox = {visible: false}
    m.upNext = {visible: false, translation: [1144, 500]}
    placeCaptions()
    area = m.video.captionRenderArea
    check("captions end above the seek bar while the controls show", area.mode = "override" and area.y + area.height < m.f.barY)
    m.scrubGap = m.f.scrubGap
    m.scrubCardH = 230
    m.scrubBox.visible = true
    placeCaptions()
    area = m.video.captionRenderArea
    check("and above the scrub preview while it shows", area.y + area.height < m.f.barY - m.f.scrubGap - 230)
    m.upNext.visible = true
    placeCaptions()
    area = m.video.captionRenderArea
    check("and above the Up next card", area.y + area.height < 500 and area.height > 200)
    m.controls.visible = false
    placeCaptions()
    check("with the controls away captions are where the file and Roku put them", m.video.captionRenderArea.mode = "fullscreen")
end sub

sub freshPlay()
    m.sent = []
    m._seq = {}
    m.top.closed = false
    m.top.opensNext = invalid
    m.ended = false
    m.failed = false
    m.live = false
    m.group = invalid
    m.loading = false
    m.atEof = false
    m.hasPlayed = true
    m.seekInFlight = false
    m.changeInFlight = false
    m.seekTarget = -1.0
    m.counting = false
    m.cardMode = ""
    m.promptKey = ""
    m.next = invalid
    m.queue = invalid
    m.sheetOpen = false
    m.duration = 7200.0
    m.last = 60.0
    m.session = {id: "ses_1"}
    m.presentation = {url: "/s/a.mp4", mode: "direct", generation: 1}
    m.video.state = "playing"
    m.video.control = "play"
    m.video.position = 60.0
    m.video.duration = 7200.0
    m.video.errorCode = 0
    m.video.errorInfo = invalid
    m.prompt.visible = false
    m.upNext.visible = false
    m.notice.visible = false
    m.finished.visible = false
    m.controls.visible = false
    m.undo.visible = false
end sub

function lastTo(method as string, path as string) as dynamic
    found = invalid
    for each req in m.sent
        if req.method = method and req.path = path then found = req
    end for
    return found
end function

function sentTo(method as string, path as string) as integer
    count = 0
    for each req in m.sent
        if req.method = method and req.path = path then count = count + 1
    end for
    return count
end function

function mkPlayerNode(id as string) as object
    return {
        id: id, visible: true, opacity: 1.0, width: 0, height: 0, translation: [0, 0],
        scaleRotateCenter: [0, 0], color: "", blendColor: "", text: "", font: invalid,
        lineSpacing: 0, horizAlign: "", vertAlign: "", uri: "", slotX: 0, globalCaptionMode: "Off",
        children: [],
        observeField: sub(f as string, cb as string) : end sub,
        isInFocusChain: function() as boolean : return m.active = true : end function,
        setFocus: function(on as boolean) as boolean : return true : end function,
        hasFocus: function() as boolean : return false : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(i as integer) as object : return m.children[i] : end function,
        removeChildrenIndex: sub(count as integer, idx as integer) : m.children = [] : end sub,
        createChild: function(kind as string) as object
            child = mkPlayerNode(kind)
            m.children.push(child)
            return child
        end function,
        boundingRect: function() as object : return {width: 80, height: 30} : end function
    }
end function

sub storeWrite(values as object)
    if m._store = invalid then m._store = {}
    for each k in values
        if values[k] = invalid or values[k] = ""
            m._store.delete(lcase(k))
        else
            m._store[lcase(k)] = values[k]
        end if
    end for
end sub

function storeRead(key as string) as string
    if m._store = invalid then return ""
    v = m._store[lcase(key)]
    if v = invalid then return ""
    return v
end function

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub

sub logApp(level as string, area as string, message as string)
end sub

function imageUrl(path as dynamic, w as integer, h as integer) as string
    if path = invalid or path = "" then return ""
    return path + "?w=" + w.toStr() + "&h=" + h.toStr()
end function

function UpTime(dummy as integer) as integer
    return 0
end function

function ev(data as object, ctx as dynamic) as object
    return {
        data: data, node: {ctx: ctx},
        getData: function() as object : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function
    }
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string) as object
    if m.sent <> invalid then m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, key: key})
    return {}
end function
