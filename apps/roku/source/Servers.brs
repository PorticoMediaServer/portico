' The servers this TV is signed in to, for Switch server (connect.html frame 24), and the account's
' server list from Portico Services. Kept in the store as "servers": a list of
' {origin, serverId, name, kind ("local" or "portico"), refreshToken, profileId}. The server in use
' is the store's "origin"; its own sign-in stays in the store's refreshToken and profileId, which the
' renewals keep current, and is copied into its entry only when the TV switches away from it.

' Portico Services, where a Portico Account lives (the native apps' hostedUrl).
function services() as string
    return "https://web.getportico.tv"
end function

function rememberedServers(text as string) as object
    if text = "" then return []
    list = parseJson(text)
    if type(list) <> "roArray" then return []
    return list
end function

' The list with this server in it: its entry replaced (the fields given win), or added at the end.
function withServer(list as object, entry as object) as object
    out = []
    found = false
    for each server in list
        if server.origin = entry.origin
            merged = {}
            merged.append(server)
            merged.append(entry)
            out.push(merged)
            found = true
        else
            out.push(server)
        end if
    end for
    if not found then out.push(entry)
    return out
end function

function withoutServer(list as object, origin as string) as object
    out = []
    for each server in list
        if server.origin <> origin then out.push(server)
    end for
    return out
end function

function serverAt(list as object, origin as string) as dynamic
    for each server in list
        if server.origin = origin then return server
    end for
    return invalid
end function

' The servers of Services' list (GET /v1/servers): its signed payload is base64url JSON.
function listedServers(payload as dynamic) as object
    if payload = invalid then return []
    text = payload.replace("-", "+").replace("_", "/")
    while len(text) mod 4 <> 0
        text = text + "="
    end while
    bytes = createObject("roByteArray")
    bytes.fromBase64String(text)
    list = parseJson(bytes.toAsciiString())
    if list = invalid or list.servers = invalid then return []
    return list.servers
end function

' --- Portico Services' list, checked a second time on a Roku (owner ruling 16; _scratch/roku/ACCOUNT-SIGNATURE.md) ---

' The keys this app carries for the list's RSA signature (source/services-list-<keyId>.pem).
function listKeyIds() as object
    return ["eSciPMCuwQAE"]
end function

function isKnownListKey(keyId as dynamic) as boolean
    if not isText(keyId) or keyId = "" then return false
    for each id in listKeyIds()
        if keyId = id then return true
    end for
    return false
end function

' Candidate {keyId, signature} entries from /v1/servers?signature=rsa. Supports a single listRsa
' object as well as an array (or listRsa.signatures) during key-rotation overlap windows.
function rsaSignaturesOf(data as dynamic) as object
    out = []
    if type(data) <> "roAssociativeArray" or data.listRsa = invalid then return out
    raw = data.listRsa
    if type(raw) = "roArray"
        for each entry in raw
            if type(entry) = "roAssociativeArray" and isText(entry.keyId) and isText(entry.signature) and entry.keyId <> "" and entry.signature <> ""
                out.push(entry)
            end if
        end for
    else if type(raw) = "roAssociativeArray"
        if isText(raw.keyId) and isText(raw.signature) and raw.keyId <> "" and raw.signature <> ""
            out.push(raw)
        end if
        if type(raw.signatures) = "roArray"
            for each entry in raw.signatures
                if type(entry) = "roAssociativeArray" and isText(entry.keyId) and isText(entry.signature) and entry.keyId <> "" and entry.signature <> ""
                    out.push(entry)
                end if
            end for
        end if
    end if
    return out
end function

function isValidBase64url(text as dynamic) as boolean
    if not isText(text) or text = "" then return false
    if len(text) mod 4 = 1 then return false
    return createObject("roRegex", "^[A-Za-z0-9_-]+$", "").isMatch(text)
end function

' What is wrong with a list whose signature holds, or "" when nothing is: client-core's openServerList
' rules (packages/client-core/src/portico-server-list.ts): the signed-in account's list, a whole
' version of 1 or more and never lower than the one this TV holds for that account, and each server
' with a name, its addresses as text and an id that is the digest of its key. idOf turns a server's
' public key (base64url) into the id it must have, or "" for a key that is not 32 bytes.
function listRules(list as dynamic, accountId as string, held as dynamic, idOf as function) as string
    if type(list) <> "roAssociativeArray" or list.kind <> "portico.server-list" or type(list.servers) <> "roArray" then return "unreadable"
    if accountId = "" or not isText(list.accountId) or list.accountId <> accountId then return "account"
    v = list.version
    if not (type(v) = "roInt" or type(v) = "Integer" or type(v) = "LongInteger" or type(v) = "roLongInteger") or v < 1 then return "unreadable"
    if held <> invalid and v < held then return "older"
    for each server in list.servers
        if type(server) <> "roAssociativeArray" or not isText(server.name) or not isText(server.serverId) or not isText(server.publicKey) then return "unreadable"
        if type(server.addresses) <> "roArray" then return "unreadable"
        for each address in server.addresses
            if not isText(address) then return "unreadable"
        end for
        if server.serverId <> idOf(server.publicKey) then return "id"
    end for
    return ""
end function

function isText(value as dynamic) as boolean
    return type(value) = "roString" or type(value) = "String"
end function

' base64url to bytes.
function base64urlBytes(text as string) as object
    standard = text.replace("-", "+").replace("_", "/")
    while len(standard) mod 4 <> 0
        standard = standard + "="
    end while
    bytes = createObject("roByteArray")
    bytes.fromBase64String(standard)
    return bytes
end function

function bytesBase64url(bytes as object) as string
    return bytes.toBase64String().replace("+", "-").replace("/", "_").replace("=", "")
end function

' A server found on the home network: when this TV's signed account list knows its id, the
' fingerprint it announces (TXT fp, base64url SHA-256 of its key) must be the one pinned from that
' list (owner ruling 18). A server the list does not know is checked by its id alone.
function printHolds(prints as dynamic, record as object) as boolean
    if type(prints) <> "roAssociativeArray" or prints[record.id] = invalid then return true
    return record.fp = prints[record.id]
end function

' --- Route candidate lists, server-list watch check, Retry-After, and jittered backoff ---

' Deduplicates a candidate address array while preserving first-seen order and dropping blanks.
function dedupeAddresses(addresses as dynamic) as object
    out = []
    if type(addresses) <> "roArray" then return out
    seen = {}
    for each raw in addresses
        if isText(raw)
            addr = raw.trim()
            if addr <> "" and seen[addr] = invalid
                seen[addr] = true
                out.push(addr)
            end if
        end if
    end for
    return out
end function

' Places `primary` first in a deduplicated candidate address list (adding it if not present).
function prioritizeAddress(addresses as dynamic, primary as string) as object
    out = []
    seen = {}
    p = primary.trim()
    if p <> ""
        out.push(p)
        seen[p] = true
    end if
    for each addr in dedupeAddresses(addresses)
        if seen[addr] = invalid
            seen[addr] = true
            out.push(addr)
        end if
    end for
    return out
end function

' Candidate list persisted alongside `origin`: always starts with `origin` when non-empty.
function normalizeCandidateAddresses(origin as string, addresses as dynamic) as object
    return prioritizeAddress(addresses, origin)
end function

' Saved candidate addresses other than the currently failing origin.
function alternateAddresses(addresses as dynamic, excludeOrigin as string) as object
    out = []
    skip = excludeOrigin.trim()
    for each addr in dedupeAddresses(addresses)
        if addr <> skip then out.push(addr)
    end for
    return out
end function

function parseAddresses(text as string) as object
    if text = "" then return []
    parsed = parseJson(text)
    return dedupeAddresses(parsed)
end function

' Updates a remembered server entry after mid-session route failover (matched by serverId or old origin).
function updateRememberedRoute(list as object, oldOrigin as string, serverId as string, newOrigin as string, addresses as object) as object
    out = []
    updated = false
    norm = normalizeCandidateAddresses(newOrigin, addresses)
    for each server in list
        matches = false
        if serverId <> "" and server.serverId <> invalid and server.serverId = serverId
            matches = true
        else if oldOrigin <> "" and server.origin = oldOrigin
            matches = true
        end if
        if matches and not updated
            merged = {}
            merged.append(server)
            merged.origin = newOrigin
            merged.addresses = norm
            out.push(merged)
            updated = true
        else if matches
            ' Drop duplicate entry for the same serverId if one already existed under the new origin.
        else
            out.push(server)
        end if
    end for
    return out
end function

' Extracts the watch token returned by GET /v1/servers (field `listToken`).
function listTokenOf(data as dynamic) as string
    if type(data) <> "roAssociativeArray" then return ""
    if isText(data.listToken) and data.listToken <> "" and len(data.listToken) <= 400 then return data.listToken
    return ""
end function

' Extracts the signed server list's version string from the base64url payload, with optional fallback.
function listedVersion(payload as dynamic, fallback = invalid as dynamic) as string
    if isValidBase64url(payload)
        list = parseJson(base64urlBytes(payload).toAsciiString())
        if type(list) = "roAssociativeArray" and list.version <> invalid
            v = list.version
            if type(v) = "roInt" or type(v) = "roInteger" or type(v) = "Integer" or type(v) = "LongInteger" or type(v) = "roLongInteger"
                if v >= 1 then return v.toStr().trim()
            else if isText(v) and v <> ""
                return v.trim()
            end if
        end if
    end if
    if fallback <> invalid
        if type(fallback) = "roInt" or type(fallback) = "roInteger" or type(fallback) = "Integer" or type(fallback) = "LongInteger" or type(fallback) = "roLongInteger"
            if fallback >= 1 then return fallback.toStr().trim()
        else if isText(fallback) and fallback <> ""
            return fallback.trim()
        end if
    end if
    return ""
end function

' Compact server entries kept in the registry cache (bounded size for Roku's 16 KB registry).
function compactListedServers(listed as dynamic) as object
    out = []
    if type(listed) <> "roArray" then return out
    for each server in listed
        if type(server) = "roAssociativeArray" and isText(server.serverId) and isText(server.name)
            out.push({
                serverId: server.serverId,
                name: server.name,
                owner: (server.owner = true),
                addresses: dedupeAddresses(server.addresses)
            })
        end if
    end for
    return out
end function

' Free server-list change check path (packages/contracts/src/services/routes.ts serverListCheck).
function serverListCheckPath(token as string, version as string) as string
    path = "/v1/server-list/" + token.encodeUriComponent()
    if version <> "" then path = path + "?have=" + version.encodeUriComponent()
    return path
end function

' True when GET /v1/server-list/{token}?have={version} confirms the cached list is still current.
function isServerListUnchanged(result as dynamic, expectedVersion as string) as boolean
    if type(result) <> "roAssociativeArray" then return false
    if result.status = 204 then return true
    if result.status = 200 and expectedVersion <> "" and type(result.data) = "roAssociativeArray" and result.data.version <> invalid
        v = result.data.version
        if isText(v) then return v.trim() = expectedVersion
        return v.toStr().trim() = expectedVersion
    end if
    return false
end function

' UTC epoch seconds from civil date/time (Hinnant civil-to-days), immune to local timezone / roDateTime quirks.
function utcEpochSeconds(y as integer, mo as integer, d as integer, h as integer, mi as integer, s as integer) as longinteger
    yy = y
    if mo <= 2 then yy = yy - 1
    if yy >= 0 then era = int(yy / 400) else era = int((yy - 399) / 400)
    yoe = yy - era * 400
    if mo > 2 then mAdj = mo - 3 else mAdj = mo + 9
    doy = int((153 * mAdj + 2) / 5) + d - 1
    doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
    days& = era * 146097& + doe - 719468&
    return days& * 86400& + h * 3600& + mi * 60& + s
end function

' Parses RFC 9110 Retry-After (delta-seconds or IMF-fixdate HTTP-date) into whole seconds from now.
' Returns 0 when absent, invalid, zero, or in the past; clamps huge values to 86400s (24h).
function parseRetryAfter(value as dynamic, nowSec = -1 as dynamic) as integer
    if not isText(value) then return 0
    s = value.trim()
    if s = "" then return 0
    maxSec = 86400
    ' Form 1: delta-seconds (non-negative integer)
    if createObject("roRegex", "^\d+$", "").isMatch(s)
        if len(s) > 9
            if createObject("roRegex", "^0+$", "").isMatch(s) then return 0
            return maxSec
        end if
        secs = s.toInt()
        if secs <= 0 then return 0
        if secs > maxSec then return maxSec
        return secs
    end if
    ' Form 2: IMF-fixdate HTTP-date ("Wed, 24 Sep 2026 01:00:45 GMT")
    mDate = createObject("roRegex", "^[A-Za-z]{3},\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$", "").match(s)
    if mDate.count() = 7
        months = {jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12}
        mo = months[lcase(mDate[2])]
        if mo = invalid then return 0
        day = mDate[1].toInt()
        year = mDate[3].toInt()
        hour = mDate[4].toInt()
        minute = mDate[5].toInt()
        second = mDate[6].toInt()
        if year < 1970 or day < 1 or day > 31 or hour > 23 or minute > 59 or second > 60 then return 0
        daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        isLeap = ((year mod 4 = 0) and (year mod 100 <> 0)) or (year mod 400 = 0)
        maxDay = daysInMonth[mo - 1]
        if mo = 2 and isLeap then maxDay = 29
        if day > maxDay then return 0
        target& = utcEpochSeconds(year, mo, day, hour, minute, second)
        if nowSec = invalid or nowSec < 0
            cur& = createObject("roDateTime").asSeconds()
        else
            cur& = nowSec
        end if
        delta& = target& - cur&
        if delta& <= 0 then return 0
        if delta& > maxSec then return maxSec
        return int(delta&)
    end if
    return 0
end function

' Reads a positive retryAfterSeconds floor from an ApiTask result object, or 0 if absent.
function retryAfterOf(result as dynamic) as integer
    if type(result) <> "roAssociativeArray" or result.retryAfterSeconds = invalid then return 0
    v = result.retryAfterSeconds
    if type(v) = "roInt" or type(v) = "roInteger" or type(v) = "Integer" or type(v) = "LongInteger" or type(v) = "roLongInteger"
        if v > 0 then return int(v)
    end if
    return 0
end function

' Applies ±20% jitter to a base delay in seconds (always >= 1s). Pass unit in [0.0, 1.0] for deterministic tests.
function jitteredSeconds(baseSeconds as integer, unit = -1.0 as float) as integer
    b = baseSeconds
    if b < 1 then b = 1
    u = unit
    if u < 0.0 or u > 1.0 then u = rnd(0)
    factor = 0.8 + (u * 0.4)
    out = int(b * factor + 0.5)
    if out < 1 then out = 1
    return out
end function

' Computes retry delay with ±20% jitter while never undercutting a server Retry-After floor.
' When Retry-After exceeds the jittered local backoff, adds [0, +20%] spread above Retry-After
' so clients told the same header do not stampede back on the exact same second.
function retryDelaySeconds(baseWait as integer, retryAfterSeconds = 0 as integer, unit = -1.0 as float) as integer
    delay = jitteredSeconds(baseWait, unit)
    if retryAfterSeconds > 0 and delay < retryAfterSeconds
        u = unit
        if u < 0.0 or u > 1.0 then u = rnd(0)
        delay = int(retryAfterSeconds * (1.0 + u * 0.2) + 0.5)
        if delay < retryAfterSeconds then delay = retryAfterSeconds
    end if
    return delay
end function
