' Calling the server from a component: api("GET", "/v1/home", invalid, "onHome").
' The callback gets an event whose data is {ok, status, data, error}; event.getRoSGNode().ctx
' is whatever was passed as ctx.
' Pass isPublic for the requests made before anyone is signed in (no sign-in is sent or renewed).
' Pass key to send a POST again as the same request (the server answers a repeat with what the first made).
' Pass origin while signing in: the request then goes to that server and no other, whatever server
' the app has turned to by the time it is sent.
' Pass ifMatch for a change the server asks to name what it changes (a queue's entries take "*").
' Pass token with origin for a sign-in of its own there (Portico Services' for a Portico Account),
' sent as the bearer instead of the app's.
function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string, token = "" as string) as object
    reply = createObject("roSGNode", "ApiReply")
    if ctx <> invalid then reply.ctx = ctx
    ' Scoped observer: a popped or replaced screen is never retained by an in-flight ApiReply
    ' and never receives stale callbacks after teardown.
    reply.observeFieldScoped("result", callback)
    req = {method: method, path: path, body: body, reply: reply, public: isPublic, key: key, origin: origin, ifMatch: ifMatch, token: token}
    if ctx <> invalid and type(ctx) = "roAssociativeArray"
        if ctx.accountId <> invalid then req.accountId = ctx.accountId
        if ctx.probeAddresses <> invalid then req.probeAddresses = ctx.probeAddresses
        if ctx.expectedServerId <> invalid then req.expectedServerId = ctx.expectedServerId
        if ctx.timeoutMs <> invalid then req.timeoutMs = ctx.timeoutMs
        if ctx.fanout <> invalid then req.fanout = ctx.fanout
        if ctx.failoverImmediate <> invalid then req.failoverImmediate = ctx.failoverImmediate
        if ctx.destFile <> invalid then req.destFile = ctx.destFile
        if ctx.accept <> invalid then req.accept = ctx.accept
    end if
    m.global.api.request = req
    if method <> "GET" and method <> "HEAD" then markHomeDirty()
    return reply
end function

' Marks Home stale after state/content mutations so Back-to-Home refreshes only when data changed.
sub markHomeDirty()
    if m.global = invalid then return
    if type(m.global) = "roSGNode" or type(m.global) = "Node"
        if m.global.hasField("homeDirty") then m.global.homeDirty = m.global.homeDirty + 1
    else if m.global.homeDirty <> invalid
        m.global.homeDirty = m.global.homeDirty + 1
    end if
end sub

' Where a picture lives, with the size it will be drawn at so the server can send its small copy.
function imageUrl(path as dynamic, w as integer, h as integer) as string
    if path = invalid or path = "" then return ""
    if left(path, 7) = "http://" or left(path, 8) = "https://" then return path
    return m.global.origin + path + "?w=" + w.toStr() + "&h=" + h.toStr()
end function

' Where a picture lives at one of the server's two sharp tiers ("small" = 500px, "large" = 1920px).
function imageSizeUrl(path as dynamic, size as string) as string
    if path = invalid or path = "" then return ""
    if left(path, 7) = "http://" or left(path, 8) = "https://" then return path
    sep = "?"
    if instr(1, path, "?") > 0 then sep = "&"
    return m.global.origin + path + sep + "size=" + size
end function

' A cover's colour for the room behind it: the server's small preblurred copy (ambient-v2, the
' saturated wash the native apps use), drawn large.
function ambientUrl(path as dynamic) as string
    if path = invalid or path = "" then return ""
    return m.global.origin + path + "?size=ambient-v2"
end function
