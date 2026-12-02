' PlayerScreen + Theme hardening tests:
' - P0 #3b: Theme.brs fontFor() caches Font nodes per role
' - P0 #5c: drawSubtitle() and toggleCaptions() never clobber globalCaptionMode
' - P1 #4: openSheet() and openMiniGuide() hide m.controls; raise() stays suppressed while open
' - P1 #5a: sessionLeaseOutcome() / onProgress / onRecheck handle 403, 410, 404, and state="ended"
' - P1 #5b: matchAudioTrack() matches across omitted codecs and reordered HLS tracks

sub main()
    m._failed = 0
    m._passed = 0

    ' P0 #3b: Font caching in Theme.brs
    m._fonts = invalid
    m.global = invalid
    f1 = fontFor("body")
    f2 = fontFor("body")
    f3 = fontFor("title")
    check("fontFor caches and returns the same Font node for a role", f1.isSameNode(f2))
    check("fontFor returns a distinct Font node for a different role", not f1.isSameNode(f3))

    ' P0 #5c: drawSubtitle & toggleCaptions do not clobber globalCaptionMode
    m.global = {origin: "http://home.example"}
    m.video = {subtitleTrack: "", globalCaptionMode: "Instant replay", availableSubtitleTracks: [{TrackName: "cc1"}], state: "playing", position: 10.0, duration: 100.0, control: "play", errorCode: 0, errorMsg: ""}
    pWithSub = {subtitle: {trackId: "s1"}, subtitles: [{trackId: "s1", format: "vtt", url: "/subs/en.vtt"}]}
    drawSubtitle(pWithSub, false)
    check("drawSubtitle selects subtitleTrack without modifying globalCaptionMode", m.video.subtitleTrack = "http://home.example/subs/en.vtt" and m.video.globalCaptionMode = "Instant replay")
    drawSubtitle({subtitle: invalid, subtitles: []}, true)
    check("drawSubtitle clears subtitleTrack on Off without modifying globalCaptionMode", m.video.subtitleTrack = "" and m.video.globalCaptionMode = "Instant replay")

    m.captionsOn = false
    m.sheetOpen = true ' suppress raise() side effects during unit test
    m.miniGuide = {visible: false}
    m.pillValues = "x"
    toggleCaptions()
    check("Live toggleCaptions turns on via subtitleTrack without modifying globalCaptionMode", m.video.subtitleTrack = "cc1" and m.video.globalCaptionMode = "Instant replay")
    toggleCaptions()
    check("Live toggleCaptions turns off via subtitleTrack without modifying globalCaptionMode", m.video.subtitleTrack = "" and m.video.globalCaptionMode = "Instant replay")

    ' P1 #4: Hide player chrome when side sheet or mini-guide opens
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

    ' P1 #5b: matchAudioTrack handles omitted codecs and reordered HLS tracks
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

    ' P1 #5a: sessionLeaseOutcome handles 403, 410, 404, and state="ended" cleanly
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

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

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
    return ""
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string) as object
    return {}
end function
