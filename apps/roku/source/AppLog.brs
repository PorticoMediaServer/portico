' The app's own log: a ring of recent lines kept in memory, sent only with a report the viewer chooses
' to send, its box off every time. A line is time, level, area and a short message: the app and system versions, the
' screens opened, playback facts by id, and network failures as status, code and request id.
' Everything is cleaned as it is written, so nothing below can ever be in the ring:
'   passwords, PINs, two-step, recovery, setup, pairing, move and invitation codes, join links,
'   Portico sign-in notes, API keys, tokens, cookies, Authorization headers, addresses (a media
'   request is its route and ids, never its address, and a path's grant is removed), the server's
'   address or IPs, file paths on the device, anything typed, and other people's names.
' The Roku keeps no copy of the last run: it has no private storage that lasts and is its own
' (the registry holds 16 KB in all, and cachefs: is the system's to clear).

' Compiled redaction regexes, built once per component/thread instead of 22 times per log line.
function appLogRules() as object
    if m._appLogRules <> invalid then return m._appLogRules
    rules = [
        [createObject("roRegex", "[a-z][a-z0-9+.-]*://\S*", "i"), "[address]"]
        [createObject("roRegex", "\b(pkg|tmp|cachefs|common|ext\d+):/\S*", "i"), "[path]"]
        [createObject("roRegex", "\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b", ""), "[address]"]
        [createObject("roRegex", "\b[0-9a-f]{0,4}(:[0-9a-f]{0,4}){3,7}\b", "i"), "[address]"]
        [createObject("roRegex", "\b[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?\b", "i"), "[address]"]
        [createObject("roRegex", "/v1/media/[^/\s]+", "i"), "/v1/media/[grant]"]
        [createObject("roRegex", "\?\S*", ""), ""]
    ]
    for each word in ["password", "passcode", "pin", "code", "secret", "token", "bearer", "authorization", "cookie", "key"]
        rules.push([createObject("roRegex", "\b" + word + "\b\s*[:=]?\s*\S+", "i"), word + " [hidden]"])
    end for
    rules.push([createObject("roRegex", "\bnote\b.*", "i"), "note [hidden]"])
    rules.push([createObject("roRegex", "\b[A-Z0-9]{3,8}(-[A-Z0-9]{3,8})+\b", ""), "[code]"])
    rules.push([createObject("roRegex", "\b\d{6,}\b", ""), "[code]"])
    rules.push([createObject("roRegex", "\b(?![a-z]{2,5}_)[A-Za-z0-9_+=.-]{24,}", ""), "[hidden]"])
    m._appLogRules = rules
    return rules
end function

' The words of a line with every kind of private thing replaced by what it was.
function appLogClean(text as string) as string
    out = text
    for each rule in appLogRules()
        out = rule[0].replaceAll(out, rule[1])
    end for
    return out
end function

function appLogLine(at as string, level as string, area as string, message as string) as string
    return at + " " + level + " " + area + " " + appLogClean(message)
end function

' The ring is kept in blocks, so that a line costs the same however long the app has run: m.global
' .appLogOpen is the text of the block being written, and each full block is a node under m.global
' .appLogBlocks, moved once and never copied again. A full ring drops its oldest block whole.
function appLogBlockSize() as integer
    return 8192
end function

' With the block being written, about 256 KB.
function appLogMostBlocks() as integer
    return 31
end function

' Gives the app its log, empty (the scene, once), or starts it again: it goes with a sign-in.
sub startAppLog()
    if not m.global.hasField("appLogOpen")
        m.global.addFields({appLogOpen: ""})
        m.global.addField("appLogBlocks", "node", false)
    end if
    m.global.appLogOpen = ""
    m.global.appLogBlocks = createObject("roSGNode", "ContentNode")
end sub

' `open` with a line at its end. Once that is a full block it goes to `blocks`, and an empty one is begun.
function appLogKeep(open as string, line as string, blocks as object) as string
    open = open + line + chr(10)
    if len(open) < appLogBlockSize() then return open
    block = blocks.createChild("ContentNode")
    block.description = open
    while blocks.getChildCount() > appLogMostBlocks()
        blocks.removeChildIndex(0)
    end while
    return ""
end function

' Adds a line from anywhere in the app.
sub logApp(level as string, area as string, message as string)
    if m.global = invalid or not m.global.hasField("appLogOpen") then return
    now = createObject("roDateTime")
    m.global.appLogOpen = appLogKeep(m.global.appLogOpen, appLogLine(now.toISOString(), level, area, message), m.global.appLogBlocks)
end sub

' The whole log, oldest line first, for a report the viewer sends.
function appLogText() as string
    if m.global = invalid or not m.global.hasField("appLogOpen") then return ""
    parts = []
    blocks = m.global.appLogBlocks
    for i = 0 to blocks.getChildCount() - 1
        parts.push(blocks.getChild(i).description)
    end for
    parts.push(m.global.appLogOpen)
    text = parts.join("")
    if right(text, 1) = chr(10) then text = left(text, len(text) - 1)
    return text
end function
