' Checks of Live TV's pure rules (source/Live.brs) against what the other Portico apps do. Run
' with tools/test.sh (the brs interpreter); nothing here runs on a Roku.

sub main()
    m.failed = 0
    m.passed = 0

    ' Live TV's guide: the grid starts on the half hour before now (a day on for tomorrow), as the
    ' server's own default window does; a programme is placed at 8 px a minute from gridX, less the
    ' 10 px gap, and one that ended, starts past the screen or is a sliver is not drawn
    g = {gridX: 520, perMinute: 8}
    same("guide start", [guideStart(1800 * 1000 + 299, 0).toStr(), guideStart(1800 * 1000 + 299, 1).toStr()], [(1800 * 1000).toStr(), (1800 * 1000 + 86400).toStr()])
    span = guideSpan(-600, 3600, 0, g)
    same("guide span earlier", [span.x.toStr(), span.width.toStr(), span.earlier.toStr()], ["520", "470", "true"])
    span = guideSpan(1800, 2700, 0, g)
    same("guide span later", [span.x.toStr(), span.width.toStr(), span.earlier.toStr()], ["760", "110", "false"])
    same("guide span off", [(guideSpan(-600, 0, 0, g) = invalid).toStr(), (guideSpan(3 * 3600, 4 * 3600, 0, g) = invalid).toStr(), (guideSpan(0, 120, 0, g) = invalid).toStr()], ["true", "true", "true"])
    ' the toolbar offers the channel source only when there is a choice to make
    same("live toolbar", [liveToolbar(1, false).join(","), liveToolbar(2, true).join(",")], ["day,now", "source,day,now,recordings"])
    ' the groups: each once, counted across the sources shown, the biggest first then by name; past
    ' the first few, behind More groups (never a More groups of one)
    sources = [{id: "a", groups: [{name: "News", count: 2}, {name: "Kids", count: 1}, {name: "Sports", count: 3}]}, {id: "b", groups: [{name: "Kids", count: 4}, {name: "Music", count: 1}]}]
    groups = liveGroups(sources, "", 8)
    same("live groups", [groups.shown.join(","), groups.more.count().toStr()], ["Kids,Sports,News,Music", "0"])
    same("live groups of one source", [liveGroups(sources, "a", 8).shown.join(",")], ["Sports,News,Kids"])
    groups = liveGroups(sources, "", 2)
    same("live groups capped", [groups.shown.join(","), groups.more.join(",")], ["Kids,Sports", "News,Music"])
    same("guide empty", [guideEmpty(3, {source: "", group: "News", favorites: false}), guideEmpty(0, {source: "", group: "", favorites: true}), guideEmpty(0, {source: "", group: "", favorites: false})], ["", "filter", "none"])
    same("live groups one over", [liveGroups(sources, "", 3).shown.join(",")], ["Kids,Sports,News,Music"])
    ' the red dot: a booking still to record or recording now, found by channel and start; a recording
    ' whose channel is gone marks nothing
    booked = liveBookings([{channelId: "c1", starts: 100, state: "scheduled"}, {channelId: "c1", starts: 200, state: "recorded"}, {channelId: "c2", starts: 100, state: "recording"}, {channelId: "", starts: 300, state: "scheduled"}])
    same("live bookings", [(booked[bookingKey("c1", 100)] <> invalid).toStr(), (booked[bookingKey("c1", 200)] <> invalid).toStr(), (booked[bookingKey("c2", 100)] <> invalid).toStr(), booked.count().toStr()], ["true", "false", "true", "2"])
    same("recording playable", [recordingPlayable({itemId: "i", state: "recorded"}).toStr(), recordingPlayable({itemId: "i", state: "scheduled"}).toStr(), recordingPlayable({state: "recorded"}).toStr()], ["true", "false", "false"])
    same("recording state", [recordingState({state: "scheduled"}), recordingState({state: "scheduled", conflict: true}), recordingState({state: "recording"}), recordingState({state: "recorded"})], ["", "Tuner conflict", "Recording now", ""])
    same("day word", [dayWord(0, "November 18"), dayWord(1, "November 19"), dayWord(-1, "November 17"), dayWord(5, "November 23")], ["Today", "Tomorrow", "Yesterday", "November 23"])
    ' Record series offers Any channel only when the guide names the series (a rule by title stays on its channel)
    ' a booking still to come is cancelled; one recording now is stopped (and keeps what it has)
    same("cancel or stop", [recordingCancelPath({id: "rec_1", state: "scheduled"}), recordingCancelPath({id: "rec_1", state: "recording"}), recordingConfirm("News", {state: "recording"}).verb], ["/v1/dvr/recordings/rec_1", "/v1/dvr/recordings/rec_1?action=stop", "Stop recording"])
    same("series sheet", [seriesSheet({byTitle: false, preview: {matches: 4}}, "Summit Sports", "Cycling").rows.count().toStr(), seriesSheet({byTitle: true, preview: {matches: 1}}, "Summit Sports", "Cycling").rows.count().toStr(), seriesSheet({byTitle: true, preview: {matches: 1}}, "Summit Sports", "Cycling").status], ["2", "1", "1 airing in the guide now"])
    ' a reminder shows two minutes before its programme, once; an app opened late shows it while the
    ' programme is still on, never once it has ended (definition 11, rule 62)
    rems = [{programme: "a", starts: 1000, ends: 2000, title: "News", channel: "Northwind"}, {programme: "b", starts: 1500, ends: 1800}, {programme: "c", starts: 500, ends: 800}]
    r = reminderDue(rems, 890, {})
    same("reminder due", [r.due.programme, r.wait.toStr()], ["a", "490"])
    r = reminderDue(rems, 890, {a: true})
    same("reminder shown once", [(r.due = invalid).toStr(), r.wait.toStr()], ["true", "490"])
    same("reminder late, still on", [reminderDue(rems, 1200, {}).due.programme], ["a"])
    same("reminder words", [reminderWords(rems[0], 890), reminderWords(rems[0], 1200)], ["News starts in 2 minutes on Northwind", "News is on now on Northwind"])
    same("reminder none", [reminderDue([], 0, {}).wait.toStr()], ["-1"])
    same("size", [recordingSizeText(500), recordingSizeText(640000000), recordingSizeText(1200000000), recordingSizeText(3000000000)], ["under 1 MB", "640 MB", "1.2 GB", "3 GB"])

    ' In-progress cell progress bar ends directly on nowX even for earlier-started programmes, and now-line stops at last visible channel
    gFull = {headerY: 244, rowsY: 296, pitch: 100, cell: 90, gridX: 520, perMinute: 8}
    same("live progress width", [liveProgressWidth(520, 470, 720).toStr(), liveProgressWidth(640, 470, 720).toStr(), liveProgressWidth(800, 200, 720).toStr(), liveProgressWidth(520, 100, 720).toStr()], ["200", "80", "0", "100"])
    same("now line height", [nowLineHeight(0, gFull).toStr(), nowLineHeight(5, gFull).toStr(), nowLineHeight(7, gFull).toStr(), nowLineHeight(12, gFull).toStr()], ["0", "508", "708", "802"])
    ' BUG-034: guide window clips strictly at rowsY (296), below header (244..278) and scrolled-above row bottom (286)
    clip = guideWindowClip(200, gFull)
    same("guide window clip rect", [clip[0].toStr(), clip[1].toStr(), clip[2].toStr(), clip[3].toStr()], ["160", "296", "1760", "784"])
    ' BUG-034: reload scroll clamping keeps scroll stable on channel 102 and keeps focused row visible
    same("clamp guide first", [clampGuideFirst(0, 1, 12, 7).toStr(), clampGuideFirst(3, 8, 12, 7).toStr(), clampGuideFirst(0, 9, 12, 7).toStr(), clampGuideFirst(5, 1, 4, 7).toStr(), clampGuideFirst(2, 0, 0, 7).toStr()], ["0", "3", "3", "0", "0"])
    ' ChannelMark initials preserve short trailing numbers ("Northwind 24" -> "N24")
    same("channel initials", [initialsOfChannel("Northwind 24"), initialsOfChannel("Summit Sports Extra"), initialsOfChannel("Lantern Movies"), initialsOfChannel("Pebble Kids"), initialsOfChannel("Channel 100")], ["N24", "SSE", "LM", "PK", "C1"])

    ' P3a: ChannelMark bounds loadWidth/loadHeight to inset logo size and clears logo.uri when reused for a logo-less channel
    m.global = {origin: "http://tv.example"}
    plateNode = {width: 0, height: 0, blendColor: ""}
    initNode = {width: 0, height: 0, visible: false, text: ""}
    logoNode = {translation: [0, 0], width: 0, height: 0, loadWidth: 0, loadHeight: 0, visible: false, uri: ""}
    m.top = {
        size: 56,
        channel: {name: "Northwind 24", logo: "/v1/images/ch1"},
        plate: plateNode, initials: initNode, logo: logoNode,
        findNode: function(id as string) as object
            if id = "plate" then return m.plate
            if id = "initials" then return m.initials
            return m.logo
        end function
    }
    draw()
    same("ChannelMark logo load bounds and URL", [logoNode.loadWidth.toStr(), logoNode.loadHeight.toStr(), logoNode.uri], ["42", "42", "http://tv.example/v1/images/ch1?w=42&h=42"])
    m.top.channel = {name: "Lantern Movies", logo: ""}
    draw()
    same("ChannelMark clears stale logo.uri when channel has no logo", [logoNode.uri, initNode.text], ["", "LM"])

    print "PASSED " + m.passed.toStr() + " FAILED " + m.failed.toStr()
end sub

function colours() as object
    return {raisedBright: "0x1D3848FF", channelTints: ["0x1", "0x2", "0x3", "0x4", "0x5", "0x6", "0x7", "0x8"]}
end function

function imageUrl(path as dynamic, w as integer, h as integer) as string
    if path = invalid or path = "" then return ""
    return m.global.origin + path + "?w=" + w.toStr() + "&h=" + h.toStr()
end function

sub same(name as string, got as dynamic, want as object)
    ok = got <> invalid and got.count() = want.count()
    if ok
        for i = 0 to want.count() - 1
            if got[i] <> want[i] then ok = false
        end for
    end if
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        print "FAIL " + name
    end if
end sub
