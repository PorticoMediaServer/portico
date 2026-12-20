' What this Roku can play, as the capability document the server plans from (API.md, "Device
' capability document"). rokuProfile() builds a declared profile table; deviceProfile() probes
' each video/audio codec, passthrough sink, display mode, and display property independently via
' roDeviceInfo.

function videoEntry(codec as string, fields as object, evidence = "declared" as string) as object
    fields.codec = codec
    fields.evidence = evidence
    return fields
end function

' A list's own copy: one list is never put in two places of the document.
function copyOf(list as object) as object
    out = []
    out.append(list)
    return out
end function

function soundEntry(codec as string, channels as integer, evidence = "declared" as string) as object
    return {codec: codec, maxChannels: channels, evidence: evidence}
end function

' Normalizes Roku GetDisplayProperties() values (boolean true/false, integer 1/0, or string "true"/"1").
function isTruthyFlag(val as dynamic) as boolean
    if val = invalid then return false
    t = type(val)
    if t = "roBoolean" or t = "Boolean" then return val = true
    if t = "roInt" or t = "roInteger" or t = "Integer" or t = "roLongInteger" or t = "LongInteger" or t = "roFloat" or t = "Float" or t = "roDouble" or t = "Double"
        return val <> 0
    end if
    if getInterface(val, "ifString") <> invalid
        s = lcase(val.trim())
        return s = "true" or s = "1" or s = "yes"
    end if
    return false
end function

' Safe case-insensitive display property lookup; missing keys always return false.
function displayFlag(shows as dynamic, key as string) as boolean
    if shows = invalid or type(shows) <> "roAssociativeArray" then return false
    val = shows[key]
    if val <> invalid then return isTruthyFlag(val)
    target = lcase(key)
    for each k in shows
        if lcase(k) = target then return isTruthyFlag(shows[k])
    end for
    return false
end function

' Reads actual negotiated display geometry and frame rate from GetVideoMode() with GetDisplaySize() fallback.
function parseDisplayGeometry(info as object) as object
    mode = ""
    rawMode = info.getVideoMode()
    if rawMode <> invalid and getInterface(rawMode, "ifString") <> invalid then mode = lcase(rawMode.trim())
    if mode <> ""
        fps = 60
        if instr(1, mode, "p30") > 0 or instr(1, mode, "i30") > 0 or instr(1, mode, "30hz") > 0 then fps = 30
        if left(mode, 4) = "2160" then return {width: 3840, height: 2160, maxFrameRate: fps}
        if left(mode, 4) = "1080" then return {width: 1920, height: 1080, maxFrameRate: fps}
        if left(mode, 3) = "720" then return {width: 1280, height: 720, maxFrameRate: fps}
        if left(mode, 3) = "480" then return {width: 720, height: 480, maxFrameRate: fps}
    end if
    size = info.getDisplaySize()
    if size <> invalid and type(size) = "roAssociativeArray"
        w = size.w
        if w = invalid then w = size.width
        h = size.h
        if h = invalid then h = size.height
        if w <> invalid and h <> invalid and w > 0 and h > 0
            return {width: int(w), height: int(h), maxFrameRate: 60}
        end if
    end if
    return {width: 1920, height: 1080, maxFrameRate: 60}
end function

function intersectCodecs(allowed as object, supported as object) as object
    out = []
    seen = {}
    for each name in allowed
        key = lcase(name)
        if supported[key] = true and seen[key] <> true
            seen[key] = true
            out.push(name)
        end if
    end for
    return out
end function

' Container-accurate Roku transports: splits mp4/m4v/mov from mkv so impossible combos (e.g. Opus/DTS in MP4)
' are never advertised, omits raw ts/m2ts direct (Roku Video has no "ts" streamFormat), and omits VP9 from hls_fmp4.
function buildRokuTransports(videoNames as object, decodedAudioNames as object, passthroughAudioNames as object) as object
    vMap = {}
    for each v in videoNames
        vMap[lcase(v)] = true
    end for
    decMap = {}
    allAudioMap = {}
    for each a in decodedAudioNames
        key = lcase(a)
        decMap[key] = true
        allAudioMap[key] = true
    end for
    for each a in passthroughAudioNames
        allAudioMap[lcase(a)] = true
    end for

    transports = []
    mp4Video = intersectCodecs(["h264", "hevc", "av1"], vMap)
    mp4Audio = intersectCodecs(["aac", "mp3", "ac3", "eac3", "alac", "flac", "pcm"], allAudioMap)
    if mp4Video.count() > 0
        transports.push({transport: "direct", containers: ["mp4", "m4v", "mov"], video: mp4Video, audio: mp4Audio})
    end if
    mkvVideo = intersectCodecs(["h264", "hevc", "vp9", "av1"], vMap)
    mkvAudio = intersectCodecs(["aac", "mp3", "ac3", "eac3", "flac", "pcm", "alac", "opus", "vorbis", "dts"], allAudioMap)
    if mkvVideo.count() > 0
        transports.push({transport: "direct", containers: ["mkv"], video: mkvVideo, audio: mkvAudio})
    end if

    audioContainers = []
    if decMap["mp3"] = true then audioContainers.push("mp3")
    if decMap["aac"] = true or decMap["alac"] = true
        audioContainers.push("m4a")
        audioContainers.push("aac")
    end if
    if decMap["flac"] = true then audioContainers.push("flac")
    if decMap["pcm"] = true then audioContainers.push("wav")
    if decMap["vorbis"] = true or decMap["opus"] = true then audioContainers.push("ogg")
    audioFileCodecs = intersectCodecs(["aac", "mp3", "flac", "pcm", "alac", "opus", "vorbis"], decMap)
    if audioContainers.count() > 0 and audioFileCodecs.count() > 0
        transports.push({transport: "direct", containers: audioContainers, video: [], audio: audioFileCodecs})
    end if

    ' MPEG-TS carries H.264/HEVC only; fMP4 HLS omits VP9 on Roku.
    hlsTsVideo = intersectCodecs(["h264", "hevc"], vMap)
    hlsTsAudio = intersectCodecs(["aac", "mp3", "ac3", "eac3"], allAudioMap)
    if hlsTsVideo.count() > 0
        transports.push({transport: "hls_ts", containers: ["mpegts"], video: hlsTsVideo, audio: hlsTsAudio})
    end if
    hlsFmp4Video = intersectCodecs(["h264", "hevc", "av1"], vMap)
    hlsFmp4Audio = intersectCodecs(["aac", "ac3", "eac3"], allAudioMap)
    if hlsFmp4Video.count() > 0
        transports.push({transport: "hls_fmp4", containers: ["fmp4"], video: hlsFmp4Video, audio: hlsFmp4Audio})
    end if
    return transports
end function

' Stable string fingerprint of a capability document for change detection before re-publishing.
function capabilitiesDigest(doc as dynamic) as string
    if doc = invalid then return ""
    return formatJson(doc)
end function

' options: {uhd, av1, dolbyVision, dolbyVisionProfile8, hdr10Plus, maxAudioChannels, audioRoute, osVersion, model}
function rokuProfile(options as object) as object
    uhd = options.uhd <> false
    width = 1920
    height = 1080
    if uhd
        width = 3840
        height = 2160
    end if
    if options.displayWidth <> invalid and options.displayWidth > 0 then width = options.displayWidth
    if options.displayHeight <> invalid and options.displayHeight > 0 then height = options.displayHeight
    maxFrameRate = 60
    if options.maxFrameRate <> invalid and options.maxFrameRate > 0 then maxFrameRate = options.maxFrameRate

    dolby = uhd and options.dolbyVision = true
    av1 = uhd and options.av1 = true
    hdr10Plus = uhd and options.hdr10Plus = true
    hdr = ["sdr"]
    if uhd
        hdr = ["sdr", "hdr10", "hlg"]
        if hdr10Plus then hdr.push("hdr10plus")
    end if
    ranges = copyOf(hdr)
    if dolby then ranges.push("dolby_vision")

    ' Roku hardware AVC decoders are 8-bit SDR only; never claim unprobed 10-bit H.264 or DV profile 9.
    h264 = {bitDepths: [8], maxWidth: width, maxHeight: height, maxLevel: 42, maxFrameRate: 60, dynamicRanges: ["sdr"], dolbyVisionProfiles: [], codecTags: []}
    if uhd then h264.maxLevel = 51
    video = [videoEntry("h264", h264)]
    names = ["h264"]
    if uhd
        hevc = {bitDepths: [8, 10], maxWidth: width, maxHeight: height, maxLevel: 153, maxFrameRate: 60, dynamicRanges: copyOf(ranges), dolbyVisionProfiles: [], codecTags: []}
        if dolby
            if options.dolbyVisionProfile8 = true
                hevc.dolbyVisionProfiles = [5, 8]
            else
                hevc.dolbyVisionProfiles = [5]
            end if
            hevc.codecTags = ["dvh1", "dvhe", "hev1", "hvc1"]
        end if
        video.push(videoEntry("hevc", hevc))
        vp9Ranges = []
        for each r in hdr
            if r <> "hdr10plus" then vp9Ranges.push(r)
        end for
        video.push(videoEntry("vp9", {bitDepths: [8, 10], maxWidth: width, maxHeight: height, maxFrameRate: 60, dynamicRanges: vp9Ranges}))
        names.push("hevc")
        names.push("vp9")
        if av1
            video.push(videoEntry("av1", {bitDepths: [8, 10], maxWidth: width, maxHeight: height, maxFrameRate: 60, dynamicRanges: copyOf(hdr)}))
            names.push("av1")
        end if
    end if

    client = {family: "roku", form: "tv", platform: "roku", os: "roku", app: "portico-roku"}
    if options.osVersion <> invalid then client.osVersion = options.osVersion
    if options.model <> invalid then client.model = options.model
    maxChannels = 2
    if options.maxAudioChannels <> invalid and options.maxAudioChannels > 2 then maxChannels = options.maxAudioChannels
    route = "hdmi"
    if options.audioRoute <> invalid and options.audioRoute <> "" then route = options.audioRoute

    decodedAudio = [soundEntry("aac", 6), soundEntry("mp3", 2), soundEntry("flac", 2), soundEntry("pcm", 2), soundEntry("alac", 2), soundEntry("opus", 2), soundEntry("vorbis", 2)]
    decodedNames = ["aac", "mp3", "flac", "pcm", "alac", "opus", "vorbis"]
    eac3 = soundEntry("eac3", 8)
    eac3.objectAudio = ["atmos"]
    dts = soundEntry("dts", 8)
    dts.variants = ["dts_core"]
    passthrough = [soundEntry("ac3", 6), eac3, dts]
    passthroughNames = ["ac3", "eac3", "dts"]

    return {
        version: 2, engineSetting: "automatic", client: client,
        display: {width: width, height: height, dynamicRanges: ranges, maxFrameRate: maxFrameRate},
        audioOutput: {route: route, maxChannels: maxChannels},
        engines: {native: {
            name: "roku-video", evidence: "declared", video: video,
            audio: decodedAudio,
            audioPassthrough: passthrough,
            transports: buildRokuTransports(names, decodedNames, passthroughNames),
            subtitleRendering: ["text"],
            ' it cannot pause or go back in a channel's endless stream, so the server sends a channel
            ' as HLS with its rewind stretch
            liveNeedsHls: true
        }}
    }
end function

' Probes this Roku device directly via roDeviceInfo: every video codec, every decoded audio codec,
' HDMI/ARC passthrough (PassThru: 1), real negotiated display size/mode, and normalized display HDR flags.
function deviceProfile(info = invalid as dynamic) as object
    if info = invalid then info = createObject("roDeviceInfo")

    canVid = function(dev as object, codec as string, profile as string, level as string) as boolean
        ask = {Codec: codec}
        if profile <> "" then ask.Profile = profile
        if level <> "" then ask.Level = level
        answer = dev.canDecodeVideo(ask)
        return answer <> invalid and answer.result = true
    end function

    canAud = function(dev as object, codec as string, chCnt as integer, passThru as boolean) as boolean
        ask = {Codec: codec}
        if chCnt > 0 then ask.ChCnt = chCnt
        if passThru then ask.PassThru = 1
        answer = dev.canDecodeAudio(ask)
        return answer <> invalid and answer.result = true
    end function

    shows = info.getDisplayProperties()
    showsHdr10 = displayFlag(shows, "Hdr10")
    showsHdr10Plus = displayFlag(shows, "Hdr10Plus")
    showsHlg = displayFlag(shows, "HLG")
    showsDolby = displayFlag(shows, "DolbyVision")
    isInternalTv = displayFlag(shows, "internal")

    geom = parseDisplayGeometry(info)
    displayRanges = ["sdr"]
    if showsHdr10 then displayRanges.push("hdr10")
    if showsHlg then displayRanges.push("hlg")
    if showsHdr10Plus then displayRanges.push("hdr10plus")
    if showsDolby then displayRanges.push("dolby_vision")

    usedDeclaredFallback = false
    video = []
    videoNames = []

    ' 1. H.264 / MPEG-4 AVC (8-bit SDR only; never infer DV profile 9 or 10-bit H.264)
    avc51 = canVid(info, "mpeg4 avc", "high", "5.1") or canVid(info, "mpeg4 avc", "main", "5.1") or canVid(info, "h264", "high", "5.1") or canVid(info, "h264", "main", "5.1")
    avc41 = avc51 or canVid(info, "mpeg4 avc", "high", "4.1") or canVid(info, "mpeg4 avc", "main", "4.1") or canVid(info, "h264", "high", "4.1") or canVid(info, "h264", "main", "4.1") or canVid(info, "mpeg4 avc", "", "") or canVid(info, "h264", "", "")
    avcEvidence = "probed"
    if not avc41
        avcEvidence = "declared"
        usedDeclaredFallback = true
    end if
    avcW = 1920
    avcH = 1080
    avcLevel = 42
    if avc51
        avcW = 3840
        avcH = 2160
        avcLevel = 51
    end if
    video.push(videoEntry("h264", {bitDepths: [8], maxWidth: avcW, maxHeight: avcH, maxLevel: avcLevel, maxFrameRate: 60, dynamicRanges: ["sdr"], dolbyVisionProfiles: [], codecTags: []}, avcEvidence))
    videoNames.push("h264")

    ' 2. HEVC (probed independently at 4.1 and 5.1, Main and Main 10 — works on 1080p HEVC Rokus too)
    hevcMain51 = canVid(info, "hevc", "main", "5.1")
    hevc10_51 = canVid(info, "hevc", "main 10", "5.1")
    hevcMain41 = hevcMain51 or canVid(info, "hevc", "main", "4.1") or canVid(info, "hevc", "main", "")
    hevc10_41 = hevc10_51 or canVid(info, "hevc", "main 10", "4.1") or canVid(info, "hevc", "main 10", "")
    if hevcMain41 or hevc10_41
        hevc4k = hevcMain51 or hevc10_51
        hevc10 = hevc10_41
        hevcDepths = [8]
        if hevc10 then hevcDepths = [8, 10]
        hevcW = 1920
        hevcH = 1080
        hevcLevel = 123
        if hevc4k
            hevcW = 3840
            hevcH = 2160
            hevcLevel = 153
        end if
        hevcRanges = ["sdr"]
        hevcDv = []
        hevcTags = []
        if hevc10
            if showsHdr10 then hevcRanges.push("hdr10")
            if showsHlg then hevcRanges.push("hlg")
            if showsHdr10Plus then hevcRanges.push("hdr10plus")
            if showsDolby
                hevcRanges.push("dolby_vision")
                hevcDv.push(5)
                ' Roku's GetDisplayProperties() does not expose a separate DolbyVisionProfile8 key;
                ' Roku 4K/Ultra devices with 10-bit HEVC + DolbyVision + Hdr10 play DV Profile 8.1 natively.
                if showsHdr10 or displayFlag(shows, "DolbyVisionProfile8") or canVid(info, "dolby vision", "profile 8", "")
                    hevcDv.push(8)
                end if
                hevcTags = ["dvh1", "dvhe", "hev1", "hvc1"]
            end if
        end if
        video.push(videoEntry("hevc", {bitDepths: hevcDepths, maxWidth: hevcW, maxHeight: hevcH, maxLevel: hevcLevel, maxFrameRate: 60, dynamicRanges: hevcRanges, dolbyVisionProfiles: hevcDv, codecTags: hevcTags}, "probed"))
        videoNames.push("hevc")
    end if

    ' 3. VP9 (probed independently: Profile 0 8-bit, Profile 2 10-bit)
    vp9p0 = canVid(info, "vp9", "profile 0", "")
    vp9p2 = canVid(info, "vp9", "profile 2", "")
    if vp9p0 or vp9p2 or canVid(info, "vp9", "", "")
        vp9Depths = [8]
        if vp9p2 then vp9Depths = [8, 10]
        vp9_4k = canVid(info, "vp9", "profile 0", "5.0") or canVid(info, "vp9", "profile 2", "5.0") or canVid(info, "vp9", "profile 0", "5.1") or canVid(info, "vp9", "", "5.0")
        vp9W = 1920
        vp9H = 1080
        if vp9_4k
            vp9W = 3840
            vp9H = 2160
        end if
        vp9Ranges = ["sdr"]
        if vp9p2
            if showsHdr10 then vp9Ranges.push("hdr10")
            if showsHlg then vp9Ranges.push("hlg")
        end if
        video.push(videoEntry("vp9", {bitDepths: vp9Depths, maxWidth: vp9W, maxHeight: vp9H, maxFrameRate: 60, dynamicRanges: vp9Ranges}, "probed"))
        videoNames.push("vp9")
    end if

    ' 4. AV1 (probed independently; HDR10+ comes from GetDisplayProperties().Hdr10Plus, not AV1 decode)
    av1_51 = canVid(info, "av1", "main", "5.1") or canVid(info, "av1", "", "5.1")
    av1_41_explicit = canVid(info, "av1", "main", "4.1")
    av1Any = av1_51 or av1_41_explicit or canVid(info, "av1", "main", "") or canVid(info, "av1", "", "")
    if av1Any
        av1W = 1920
        av1H = 1080
        if av1_51
            av1W = 3840
            av1H = 2160
        end if
        av1Ranges = ["sdr"]
        if showsHdr10 then av1Ranges.push("hdr10")
        if showsHlg then av1Ranges.push("hlg")
        if showsHdr10Plus then av1Ranges.push("hdr10plus")
        video.push(videoEntry("av1", {bitDepths: [8, 10], maxWidth: av1W, maxHeight: av1H, maxFrameRate: 60, dynamicRanges: av1Ranges}, "probed"))
        videoNames.push("av1")
    end if

    ' 5. Audio output channels: strictly from GetAudioOutputChannel() — never inflated by decoder probes.
    maxChannels = 2
    audioChannel = info.getAudioOutputChannel()
    if audioChannel <> invalid and getInterface(audioChannel, "ifString") <> invalid
        chLower = lcase(audioChannel)
        if instr(1, chLower, "7.1") > 0
            maxChannels = 8
        else if instr(1, chLower, "5.1") > 0 or instr(1, chLower, "surround") > 0
            maxChannels = 6
        end if
    end if

    ' 6. Decoded audio codecs: probed individually via CanDecodeAudio (without PassThru).
    audio = []
    decodedNames = []
    if canAud(info, "aac", 6, false)
        audio.push(soundEntry("aac", 6, "probed"))
    else if canAud(info, "aac", 2, false) or canAud(info, "aac", 0, false)
        audio.push(soundEntry("aac", 2, "probed"))
    else
        audio.push(soundEntry("aac", 2, "declared"))
        usedDeclaredFallback = true
    end if
    decodedNames.push("aac")

    if canAud(info, "mp3", 2, false) or canAud(info, "mp3", 0, false)
        audio.push(soundEntry("mp3", 2, "probed"))
        decodedNames.push("mp3")
    end if
    if canAud(info, "flac", 6, false)
        audio.push(soundEntry("flac", 6, "probed"))
        decodedNames.push("flac")
    else if canAud(info, "flac", 2, false) or canAud(info, "flac", 0, false)
        audio.push(soundEntry("flac", 2, "probed"))
        decodedNames.push("flac")
    end if
    if canAud(info, "pcm", 6, false)
        audio.push(soundEntry("pcm", 6, "probed"))
        decodedNames.push("pcm")
    else if canAud(info, "pcm", 2, false) or canAud(info, "pcm", 0, false)
        audio.push(soundEntry("pcm", 2, "probed"))
        decodedNames.push("pcm")
    end if
    if canAud(info, "alac", 2, false) or canAud(info, "alac", 0, false)
        audio.push(soundEntry("alac", 2, "probed"))
        decodedNames.push("alac")
    end if
    if canAud(info, "opus", 6, false)
        audio.push(soundEntry("opus", 6, "probed"))
        decodedNames.push("opus")
    else if canAud(info, "opus", 2, false) or canAud(info, "opus", 0, false)
        audio.push(soundEntry("opus", 2, "probed"))
        decodedNames.push("opus")
    end if
    if canAud(info, "vorbis", 2, false) or canAud(info, "vorbis", 0, false)
        audio.push(soundEntry("vorbis", 2, "probed"))
        decodedNames.push("vorbis")
    end if

    ' 7. Audio passthrough: probed explicitly with PassThru: 1 and bounded by output channels.
    passed = []
    passedNames = []
    if canAud(info, "ac3", 6, true) or canAud(info, "ac3", 0, true)
        ac3Ch = 6
        if ac3Ch > maxChannels then ac3Ch = maxChannels
        passed.push(soundEntry("ac3", ac3Ch, "probed"))
        passedNames.push("ac3")
    end if
    eac3_8 = canAud(info, "eac3", 8, true)
    if eac3_8 or canAud(info, "eac3", 6, true) or canAud(info, "eac3", 0, true)
        eac3Ch = 6
        if eac3_8 then eac3Ch = 8
        if eac3Ch > maxChannels then eac3Ch = maxChannels
        eac3Entry = soundEntry("eac3", eac3Ch, "probed")
        if eac3Ch >= 6 then eac3Entry.objectAudio = ["atmos"]
        passed.push(eac3Entry)
        passedNames.push("eac3")
    end if
    dts_8 = canAud(info, "dts", 8, true)
    if dts_8 or canAud(info, "dts", 6, true) or canAud(info, "dts", 0, true)
        dtsCh = 6
        if dts_8 then dtsCh = 8
        if dtsCh > maxChannels then dtsCh = maxChannels
        dtsEntry = soundEntry("dts", dtsCh, "probed")
        dtsEntry.variants = ["dts_core"]
        passed.push(dtsEntry)
        passedNames.push("dts")
    end if

    ' Internal Roku TV speakers with no external surround passthrough -> "speaker"; otherwise "hdmi".
    route = "hdmi"
    if isInternalTv and passed.count() = 0 and maxChannels <= 2 then route = "speaker"

    client = {family: "roku", form: "tv", platform: "roku", os: "roku", app: "portico-roku"}
    osVer = info.getOSVersion()
    if osVer <> invalid and type(osVer) = "roAssociativeArray" and osVer.major <> invalid and osVer.minor <> invalid and osVer.revision <> invalid
        client.osVersion = osVer.major + "." + osVer.minor + "." + osVer.revision
    end if
    model = info.getModel()
    if model <> invalid and getInterface(model, "ifString") <> invalid and model <> "" then client.model = model

    engineEvidence = "probed"
    if usedDeclaredFallback then engineEvidence = "mixed"

    return {
        version: 2, engineSetting: "automatic", client: client,
        display: {width: geom.width, height: geom.height, dynamicRanges: displayRanges, maxFrameRate: geom.maxFrameRate},
        audioOutput: {route: route, maxChannels: maxChannels},
        engines: {native: {
            name: "roku-video", evidence: engineEvidence, video: video,
            audio: audio,
            audioPassthrough: passed,
            transports: buildRokuTransports(videoNames, decodedNames, passedNames),
            subtitleRendering: ["text"],
            liveNeedsHls: true
        }}
    }
end function
