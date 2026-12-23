' Checks of the app's pure rules against what the other Portico apps and a reference QR library
' answer. Run with tools/test.sh (the brs interpreter); nothing here runs on a Roku.
' The expected values were produced once from packages/client-core (serverAddressCandidates),
' packages/design (generatedCoverTint) and the Python qrcode library (byte mode, level M, mask 0).

sub main()
    m.failed = 0
    m.passed = 0

    same("address " + "192.168.1.20", addressCandidates("192.168.1.20"), ["http://192.168.1.20:32500", "https://192.168.1.20:32500", "https://192.168.1.20", "http://192.168.1.20"])
    same("address " + "nas", addressCandidates("nas"), ["http://nas:32500", "https://nas:32500", "https://nas", "http://nas"])
    same("address " + "media.example.com", addressCandidates("media.example.com"), ["https://media.example.com", "https://media.example.com:32500", "http://media.example.com:32500"])
    same("address " + "nas.local:8443", addressCandidates("nas.local:8443"), ["http://nas.local:8443", "https://nas.local:8443"])
    same("address " + "demo.getportico.tv", addressCandidates("demo.getportico.tv"), ["https://demo.getportico.tv", "https://demo.getportico.tv:32500", "http://demo.getportico.tv:32500"])
    same("address " + "https://demo.getportico.tv/", addressCandidates("https://demo.getportico.tv/"), ["https://demo.getportico.tv"])
    same("address " + "http://10.0.0.5:32500", addressCandidates("http://10.0.0.5:32500"), ["http://10.0.0.5:32500"])
    same("address " + "10.1.2.3:80", addressCandidates("10.1.2.3:80"), ["http://10.1.2.3:80", "https://10.1.2.3:80"])
    same("address " + "8.8.8.8", addressCandidates("8.8.8.8"), ["https://8.8.8.8", "https://8.8.8.8:32500", "http://8.8.8.8:32500"])
    same("address " + "bad address", addressCandidates("bad address"), [])
    same("address " + "ftp://x", addressCandidates("ftp://x"), [])
    same("address " + "user@host", addressCandidates("user@host"), [])
    same("address " + "", addressCandidates(""), [])

    ' the app's log holds none of the never-list, whatever a line was given (source/AppLog.brs)
    never = [["password hunter2", "hunter2"], ["PIN 4821", "4821"], ["two-step code 731942", "731942"], ["recovery code ABCD-EFGH-1234", "ABCD-EFGH"],
        ["setup code 4821-7731", "4821-7731"], ["pairing K7P2-9QX4", "K7P2-9QX4"], ["move code MV7Q-ABCD-EFGH", "ABCD"], ["invitation ZX81-PQ44", "ZX81-PQ44"],
        ["join https://getportico.tv/join/abc123", "abc123"], ["sign-in note: the kitchen tablet", "kitchen"], ["key ptk_live_9f8e7d6c5b4a3f2e1d0c9b8a", "9f8e7d6c"],
        ["sent eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdefghijklmnop", "eyJhbGci"], ["cookie sid=abc", "sid=abc"], ["Authorization: Bearer abc.def", "abc.def"],
        ["GET https://demo.getportico.tv/v1/items", "demo.getportico"], ["GET /v1/media/gr9a8b7c6d5e4f3a2b1c0d/segment/12.ts", "gr9a8b7c6d"],
        ["server demo.getportico.tv:32500", "getportico"], ["from 192.168.1.20", "192.168"], ["from fe80::1:2:3", "fe80"], ["art pkg:/images/x.png", "images/x"],
        ["GET /v1/search?q=breaking bad", "breaking"]]
    leaks = []
    for each pair in never
        if instr(1, appLogClean(pair[0]), pair[1]) > 0 then leaks.push(pair[0] + " -> " + appLogClean(pair[0]))
    end for
    if leaks.count() > 0 then print leaks
    same("app log never-list", [leaks.count(), appLogClean("item itm_7jbe5dt5mnxgrtxv"), appLogClean("PUT /v1/items/itm_7jbe5dt5mnxgrtxv/state answered 409 conflict, request 8f2c")], [0, "item itm_7jbe5dt5mnxgrtxv", "PUT /v1/items/itm_7jbe5dt5mnxgrtxv/state answered 409 conflict, request 8f2c"])
    ' the ring: a line joins the open block, a full block is put away once, and a full ring drops its oldest block
    blocks = createObject("roSGNode", "ContentNode")
    openBlock = appLogKeep(appLogKeep("", "aaaa", blocks), "bbbb", blocks)
    same("app log open block", [openBlock, blocks.getChildCount()], ["aaaa" + chr(10) + "bbbb" + chr(10), 0])
    long = string(appLogBlockSize(), "x")
    same("app log full block is put away", [appLogKeep(openBlock, long, blocks), blocks.getChildCount(), left(blocks.getChild(0).description, 4)], ["", 1, "aaaa"])
    for i = 1 to appLogMostBlocks()
        appLogKeep("", "block " + i.toStr() + " " + long, blocks)
    end for
    same("app log ring", [blocks.getChildCount(), left(blocks.getChild(0).description, 8)], [appLogMostBlocks(), "block 1 "])

    same("tint " + "Persuasion", [coverTint("Persuasion").toStr()], ["6"])
    same("tint " + "The Lost World", [coverTint("The Lost World").toStr()], ["2"])
    same("tint " + "Little Nemo in Slumberland", [coverTint("Little Nemo in Slumberland").toStr()], ["2"])
    same("tint " + "Breaking Bad", [coverTint("Breaking Bad").toStr()], ["3"])
    same("tint " + "俺だけレベルアップな件", [coverTint("俺だけレベルアップな件").toStr()], ["6"])
    same("tint " + "😀 Emoji", [coverTint("😀 Emoji").toStr()], ["6"])
    ' Customize Home: a held row dropped up, down, at the end, and past a row this TV never lists
    same("layout up", movedLayout(["a", "b", "c", "d"], [0, 1, 2, 3], 3, 1), ["a", "d", "b", "c"])
    same("layout down", movedLayout(["a", "b", "c", "d"], [0, 1, 2, 3], 0, 2), ["b", "c", "a", "d"])
    same("layout to the end", movedLayout(["a", "b", "c", "d"], [0, 1, 2, 3], 1, 3), ["a", "c", "d", "b"])
    same("layout unlisted", movedLayout(["a", "reading", "b", "c"], [0, 2, 3], 0, 1), ["reading", "b", "a", "c"])
    same("layout no move", movedLayout(["a", "b"], [0, 1], 1, 1), ["a", "b"])

    same("qr " + "A", qrMatrix("A"), ["111111100111001111111", "100000101011101000001", "101110100010001011101", "101110100100001011101", "101110101100101011101", "100000100010101000001", "111111101010101111111", "000000000001100000000", "101010100011000010010", "100111000100001000110", "010000101110100010001", "101010000110001000100", "101001101010101010101", "000000001111010101010", "111111100001011101111", "100000100101110111000", "101110101101011101101", "101110100000001000110", "101110101100100010001", "100000100110001000110", "111111101000101010111"])
    same("qr " + "https://demo.getportico.tv/device#code=7", qrMatrix("https://demo.getportico.tv/device#code=7KQM-4TXP"), ["111111100101010101110011001111111", "100000101100001110111111001000001", "101110100111111001101011001011101", "101110100101011111101110101011101", "101110101010001010101001101011101", "100000100010101110011011101000001", "111111101010101010101010101111111", "000000000111010101110111100000000", "101010100011110011001101100010010", "011001001010110011001100011100011", "101001101101101010101000010100101", "111110001011011111111100100010000", "011100110001101010101001101101011", "101001010100001110111110001101001", "000000100110110111011000010111011", "101101001101011011101111101000010", "010010100100011111110101111000000", "100011001110101010001010111100011", "001000101111000001001010011000111", "110000000000101010000101101110001", "001100101111111100000001111001001", "001110010011000100010111110001011", "100110101000100001000000011011011", "011110000101110101010101010000010", "101111101010101011000100111110001", "000000001100110001101111100011011", "111111100110011010100011101010111", "100000100000011011101100100010000", "101110101011111010111010111111000", "101110100110100111111100000010101", "101110101100110110011011100011001", "100000100011011011001100011010010", "111111101111011101011101110010011"])
    same("qr " + "https://web.getportico.tv/device#code=7K", qrMatrix("https://web.getportico.tv/device#code=7KQM-4TXP&and-a-much-longer-address-to-reach-the-higher-versions-of-the-code-0123456789-0123456789-0123456789-0123456789-0123456789"), ["11111110001110110110111010100110111010111010001111111", "10000010101110011110110000010110111001111111001000001", "10111010001110010111010010111111010101110001001011101", "10111010001100110111100010011000000100010110101011101", "10111010110010101011000011111110111101111110001011101", "10000010011000101010100110001010001100100010001000001", "11111110101010101010101010101010101010101010101111111", "00000000001000000010110110001000111010111000000000000", "10101010001011010100011111111110101010011101000010010", "00111100010100100011101100011101000000010001010010001", "11010011111011101110111000011100000100000000110011111", "00001001100001110110011000001110110110011001010011010", "10010011011111110010101100010110101111111010011011000", "10110001101111011100011011001101010011000000000101001", "11110011100100100010101000011011110110001111101011001", "10101000011011001110101001000001100110011101001111001", "11010011010000110010001010011001101110011101111110011", "10110100001101110001001000101101110001001000000010011", "11010110001000100000010000011001110101011000110101111", "10101100001101111011011100000011111010101100000111010", "11100111011110100111010111011101111111101111001010000", "11000100111101001100110000110000000111010100000011101", "11111010001001101000101011110001000011000101000100111", "00111001111100011000101011011100100010001000110001001", "10001111101111100001011011111001111010101111111111001", "11001000111011010111011010001001100110010100100010011", "01111010100001010101001110101101000011011100101010111", "01011000101000010110011010001000100110011001100010010", "01011111101011011011011111111000111010111111111111011", "00101000010000111111111000101100100001010000000000111", "10011110010011001001110001010101110000011000001101111", "10010101011100100111000101110010110110111110001111000", "00110011101101001010011011001000111111111010000101000", "11000100000110100101101011011010110000011001111000101", "10100110010100111001111000000010110000011111101011101", "10100101010111101011010110000010100110011110111100011", "10101111110001101110101111111101111011011010010101011", "11111000000011011100001011111000010001011101100100111", "11011110100101101010101001000001010011010000001111111", "01111101100010100111000100000011110011001100011010010", "10111111110101011110101011110000110110101000001000011", "11101100000000001011100011100001000011001101111001101", "11011111010011000010011000100000000101011101111101111", "01100001010000110000000000100101110011001000011101000", "00010011111101101101101011111100110010101000111110011", "00000000100001001010001010001000100000001100100010011", "11111110011011001100010010101001000010001101101010111", "10000010000100010001111110001000110010101100100010001", "10111010100100010100010011111100100011111001111111010", "10111010011110110110110001010101110100000100100110011", "10111010101010111101001010011101100000010000111111000", "10000010000100100010001011000100110111111101110100010", "11111110111101001011111010101110100110101010100110111"])

    ' servers found on the network: the server's own answers (server/internal/discovery answer()),
    ' made byte for byte by the shell lane's script, and the same records with compressed names
    same("mdns question", [mdnsQuery().toHexString()], ["000000000001000000000000085F706F727469636F045F746370056C6F63616C00000C0001"])
    found = mdnsServer(hexBytes("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000078002610506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000021800100000078001E000000007EF410706F727469636F2D6131623263336434056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000010800100000078005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D613162326333643465356636303731383239336134623563366437653866393010706F727469636F2D6131623263336434056C6F63616C0000018001000000780004C0A80114"), len("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000078002610506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000021800100000078001E000000007EF410706F727469636F2D6131623263336434056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000010800100000078005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D613162326333643465356636303731383239336134623563366437653866393010706F727469636F2D6131623263336434056C6F63616C0000018001000000780004C0A80114") / 2)
    same("mdns answer", [found.id, found.fp, found.ip, found.port.toStr()], ["srv_TC4bO_PVMehPe63MA3pvh1AzzvSbKlmCkd6m_ye0PIg", "a1b2c3d4e5f60718293a4b5c6d7e8f90", "192.168.1.20", "32500"])
    found = mdnsServer(hexBytes("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000078001310506F727469636F2D6131623263336434C00CC02B00218001000000780019000000007EF410706F727469636F2D6131623263336434C01AC02B0010800100000078005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D6131623263336434653566363037313832393361346235633664376538663930C050000180010000007800040A000007"), len("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000078001310506F727469636F2D6131623263336434C00CC02B00218001000000780019000000007EF410706F727469636F2D6131623263336434C01AC02B0010800100000078005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D6131623263336434653566363037313832393361346235633664376538663930C050000180010000007800040A000007") / 2)
    same("mdns compressed names", [found.ip, found.port.toStr(), found.id], ["10.0.0.7", "32500", "srv_TC4bO_PVMehPe63MA3pvh1AzzvSbKlmCkd6m_ye0PIg"])
    same("mdns goodbye, question, short", [type(mdnsServer(hexBytes("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000000002610506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000021800100000000001E000000007EF410706F727469636F2D6131623263336434056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000010800100000000005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D613162326333643465356636303731383239336134623563366437653866393010706F727469636F2D6131623263336434056C6F63616C0000018001000000000004C0A80114"), len("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000000002610506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000021800100000000001E000000007EF410706F727469636F2D6131623263336434056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000010800100000000005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D613162326333643465356636303731383239336134623563366437653866393010706F727469636F2D6131623263336434056C6F63616C0000018001000000000004C0A80114") / 2)), type(mdnsServer(mdnsQuery(), mdnsQuery().count())), type(mdnsServer(hexBytes("000084000000000400000000085F706F727469636F045F746370056C6F63616C00000C000100000078002610506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000021800100000078001E000000007EF410706F727469636F2D6131623263336434056C6F63616C0010506F727469636F2D6131623263336434085F706F727469636F045F746370056C6F63616C000010800100000078005B03763D313269643D7372765F544334624F5F50564D6568506536334D413370766831417A7A7653624B6C6D436B64366D5F7965305049672366703D613162326333643465356636303731383239336134623563366437653866393010706F727469636F2D6131623263336434056C6F63616C0000018001000000780004C0A80114"), 40))], ["Invalid", "Invalid", "Invalid"])

    ' Pin and Unpin keep every other pin where it was; a pin is added at the end, never twice
    same("pins", [withPin(["library:a", "playlist:p"], "collection:c", true).join(","), withPin(["playlist:p", "library:a"], "playlist:p", true).join(","), withPin(["library:a", "playlist:p"], "playlist:p", false).join(",")], ["library:a,playlist:p,collection:c", "library:a,playlist:p", "library:a"])
    ' Portico Services' list after its signature holds: never an older version, every id the digest of its key
    idOf = function(key as string) as string
        return "srv_" + key
    end function
    good = {kind: "portico.server-list", accountId: "acc_a", version: 7, servers: [{serverId: "srv_k1", publicKey: "k1", name: "Home", addresses: ["https://a"]}]}
    same("server list rules", [listRules(good, "acc_a", invalid, idOf), listRules(good, "acc_a", 7, idOf), listRules(good, "acc_a", 8, idOf),
        listRules({kind: "portico.server-list", accountId: "acc_a", version: 7, servers: [{serverId: "srv_x", publicKey: "k1", name: "Home", addresses: []}]}, "acc_a", invalid, idOf),
        listRules(invalid, "acc_a", invalid, idOf), listRules({kind: "other"}, "acc_a", invalid, idOf)], ["", "", "older", "id", "unreadable", "unreadable"])
    ' another account's list is refused; a second account's lower version is its own (held per account by ApiTask)
    same("server list account", [listRules(good, "acc_b", invalid, idOf), listRules(good, "", invalid, idOf)], ["account", "account"])
    same("server list shape", [listRules({kind: "portico.server-list", accountId: "acc_a", version: 0, servers: []}, "acc_a", invalid, idOf),
        listRules({kind: "portico.server-list", accountId: "acc_a", version: 7.5, servers: []}, "acc_a", invalid, idOf),
        listRules({kind: "portico.server-list", accountId: "acc_a", version: 7, servers: [{serverId: "srv_k1", publicKey: "k1", addresses: []}]}, "acc_a", invalid, idOf),
        listRules({kind: "portico.server-list", accountId: "acc_a", version: 7, servers: [{serverId: "srv_k1", publicKey: "k1", name: "H", addresses: [3]}]}, "acc_a", invalid, idOf)], ["unreadable", "unreadable", "unreadable", "unreadable"])
    same("found server's fingerprint", [printHolds({srv_a: "fp1"}, {id: "srv_a", fp: "fp1"}), printHolds({srv_a: "fp1"}, {id: "srv_a", fp: "other"}), printHolds({srv_a: "fp1"}, {id: "srv_b", fp: "x"}), printHolds(invalid, {id: "srv_a", fp: "x"})], [true, false, true, true])
    same("base64url", [bytesBase64url(base64urlBytes("_-8")), base64urlBytes("AAEC").toHexString()], ["_-8", "000102"])
    same("file sizes", [sizeText(1600000000), sizeText(42000000), sizeText(42582), sizeText(0)], ["1.6 GB", "42 MB", "43 KB", ""])
    ' an artist's circle: two albums split it with the newest on the right; three or more cut the right half
    two = circleTiles(2, 412, 3)
    three = circleTiles(3, 412, 3)
    same("circle tiles", [circleTiles(1, 412, 3).count().toStr(), two[1].index.toStr(), two[1].x.toStr(), three[2].y.toStr(), three[2].h.toStr(), circleTiles(7, 412, 3).count().toStr()], ["1", "0", "207.5", "207.5", "204.5", "4"])
    ' the servers this TV remembers (Switch server): one entry per address, the newest fields winning
    list = withServer([], {origin: "https://a", name: "A", refreshToken: "r1"})
    list = withServer(list, {origin: "https://b", name: "B"})
    list = withServer(list, {origin: "https://a", refreshToken: "r2"})
    same("servers kept", [list.count().toStr(), list[0].name, list[0].refreshToken, list[1].name], ["2", "A", "r2", "B"])
    same("server forgotten", [withoutServer(list, "https://a").count().toStr(), withoutServer(list, "https://a")[0].name], ["1", "B"])
    same("servers read", [rememberedServers("").count().toStr(), rememberedServers("not json").count().toStr(), rememberedServers(formatJson(list)).count().toStr()], ["0", "0", "2"])
    ' Services' signed list: a base64url payload (here {"servers":[{"serverId":"srv_a","name":"Ünïcode home"}]})
    same("server list read", [listedServers("eyJzZXJ2ZXJzIjpbeyJzZXJ2ZXJJZCI6InNydl9hIiwibmFtZSI6IsOcbsOvY29kZSBob21lIn1dfQ")[0].name, listedServers(invalid).count().toStr()], ["Ünïcode home", "0"])

    same("duration", [durationText(3840000), durationText(3120000), durationText(3600000), durationText(20000)], ["1 h 4 min", "52 min", "1 h", "1 min"])
    same("episode", [
        episodeCode({parentIndex: 1, index: 3}),
        episodeCode({index: 3}),
        episodeCode({dateBased: true, releaseDate: "2026-11-22", parentIndex: 2026, index: 326}),
        episodeCode({dateBased: true, releaseDate: "2026-11-22", parentIndex: 0, index: 0}),
        episodeCode({dateBased: true, parentIndex: 2026, index: 326}),
        episodeCode({parentIndex: 0, index: 0})
    ], ["S1 E3", "", "Nov 22, 2026", "Nov 22, 2026", "", ""])
    same("episodeCard dateBased", [
        episodeCard({id: "e1", kind: "episode", title: "Morning Tide 2026-11-12 04.00", dateBased: true, releaseDate: "2026-11-12", parentIndex: 2026, index: 316, durationMs: 60000, state: {watched: true}}, false).sub,
        episodeCard({id: "e2", kind: "episode", title: "Nov 12, 2026", dateBased: true, releaseDate: "2026-11-12", index: 316, durationMs: 60000}, false).sub,
        episodeCard({id: "e3", kind: "episode", title: "Morning Tide Special", dateBased: true, index: 316, durationMs: 60000}, false).sub,
        episodeCard({id: "e4", kind: "episode", title: "Pilot", index: 1, durationMs: 2400000}, false).sub
    ], ["Nov 12, 2026", "", "", "Episode 1"])
    same("time left", [timeLeftText({durationMs: 7200000, state: {positionMs: 3360000}}), timeLeftText({durationMs: 7200000, state: {}})], ["1 h 4 min left", ""])
    ' a time of day by the TV's own clock: the seconds that read 4:02 PM, 12:30 AM, noon and 9:45 AM there
    clock = createObject("roDateTime")
    clock.fromSeconds(0)
    clock.toLocalTime()
    shift = clock.getHours() * 3600 + clock.getMinutes() * 60
    at = function(h as integer, mins as integer, shift as integer) as integer
        return (h * 3600 + mins * 60 - shift + 86400) mod 86400
    end function
    same("clock", [guideTime(at(16, 2, shift), true), guideTime(at(0, 30, shift), true), guideTime(at(12, 0, shift), true), guideTime(at(9, 45, shift), true), guideTime(at(16, 2, shift), false)], ["4:02 PM", "12:30 AM", "12:00 PM", "9:45 AM", "4:02"])
    same("tries", [triesText(1, "4:02 PM"), triesText(6, "4:02 PM")], ["1 try since 4:02 PM", "6 tries since 4:02 PM"])
    same("reading left out", [withoutReading([{kind: "movie"}, {kind: "book"}, {kind: "series", publicationType: "book"}, {kind: "audiobook"}]).count().toStr()], ["2"])
    kept = keptOrder(["b", "a", "c"], [{id: "a"}, {id: "d"}, {id: "b"}])
    same("kept order", [kept[0].id, kept[1].id, kept[2].id], ["b", "a", "d"])
    ' a library's toolbar offers only the quick filters its own filters list names
    quick = []
    for each q in quickFilters([{id: "genre"}, {id: "inList"}, {id: "watched"}])
        quick.push(q.text)
    end for
    same("quick filters", quick, ["Unplayed", "My List"])
    same("saved view on the toolbar", [savedViewOnToolbar("kind=movie&watched=false&sort=title&order=asc"), savedViewOnToolbar("kind=movie&year=1990..1999&sort=year"), savedViewOnToolbar("kind=movie&person=prs_1"), savedViewOnToolbar("")], [true, true, false, true])
    viewed = viewFilters("kind=movie&genre=tag_a%2Cb,tag_c&year=1990..1999&watched=false&network=n1", filterSpecs([{id: "genre"}, {id: "year"}, {id: "watched"}]))
    same("saved view's filters", [viewed.chosen.genre.join("|"), viewed.chosen.year.join("|"), viewed.rest, type(viewed.chosen.playState)], ["tag_a,b|tag_c", "1990..1999", "&network=n1", "Invalid"])
    specs = filterSpecs([{id: "studio"}, {id: "watched"}, {id: "genre"}, {id: "year"}])
    names = []
    for each s in specs
        names.push(s.id)
    end for
    same("filter panel", names, ["genre", "year", "studio", "playState"])
    same("filter params", [filterParams({genre: [{value: "tag_a", label: "Drama"}, {value: "tag_b", label: "Comedy"}], year: [{value: "1990..1999", label: "1990s"}]}, specs), filterParams({}, specs)], ["&genre=tag_a,tag_b&year=1990..1999", ""])
    same("play state params", [filterParams({playState: [{value: "watched=false", label: "Unplayed"}]}, specs)], ["&watched=false"])
    same("filter summary", [filterSummary([]), filterSummary([{label: "1980s"}]), filterSummary([{label: "a"}, {label: "b"}])], ["Any", "1980s", "2 chosen"])
    same("saved view name", [savedViewName("Films", ["Unplayed", "1990s"], "Title A–Z"), savedViewName("Films", [], "Year")], ["Films: Unplayed, 1990s", "Films, Year"])
    same("copies told apart", copyNames([{title: "Dune", year: 2021, libraryId: "a"}, {title: "Dune", year: 2021, libraryId: "b"}, {title: "Alien", year: 1979, libraryId: "a"}], {a: "Films", b: "Films from TMDB"}), ["Films", "Films from TMDB", ""])
    same("top result kind", [topKindName("show"), topKindName("movie"), topKindName("track")], ["TV show", "Film", ""])
    same("search found", [foundText({total: 20, totalIsMinimum: true}), foundText({total: 4}), foundText({})], ["20+", "4", ""])
    lists = [{name: "b night", role: "owner", updatedAt: "2026-11-01T10:00:00Z"}, {name: "A trip", role: "viewer", updatedAt: "2026-11-09T10:00:00Z"}, {name: "c kids", role: "owner", updatedAt: "2026-10-01T10:00:00Z"}]
    names = []
    for each list in savedListsShown(lists, "changed", "all")
        names.push(list.name)
    end for
    byName = []
    for each list in savedListsShown(lists, "name", "mine")
        byName.push(list.name)
    end for
    same("saved lists shown", [names.join("|"), byName.join("|"), savedListsShown(lists, "name", "shared").count()], ["A trip|b night|c kids", "b night|c kids", 1])
    same("saved view words", [savedViewWords("kind=movie&year=1990..1999&watched=false&sort=year&order=desc"), savedViewWords("kind=show&watched=false&sort=title&order=asc"), savedViewWords("kind=movie&genre=tag_ab&sort=year"), savedViewWords("inProgress=true&sort=lastPlayed&order=desc"), savedViewWords("inList=true&sort=communityRating&order=desc")],
        ["Year 1990s, Unplayed. Newest first.", "Unplayed. Title A to Z.", "", "In progress. Last played first.", "My List. Highest first."])

    ' the capability table for Roku HD and 4K (8-bit H.264 SDR only, container-accurate transports, no raw ts/m2ts, no VP9 in hls_fmp4)
    recorded = parseJson("{""roku_hd"":{""version"":2,""engineSetting"":""automatic"",""client"":{""family"":""roku"",""form"":""tv"",""platform"":""roku"",""os"":""roku"",""app"":""portico-roku""},""display"":{""width"":1920,""height"":1080,""dynamicRanges"":[""sdr""],""maxFrameRate"":60},""audioOutput"":{""route"":""hdmi"",""maxChannels"":2},""engines"":{""native"":{""name"":""roku-video"",""evidence"":""declared"",""video"":[{""codec"":""h264"",""evidence"":""declared"",""bitDepths"":[8],""maxWidth"":1920,""maxHeight"":1080,""maxLevel"":42,""maxFrameRate"":60,""dynamicRanges"":[""sdr""],""dolbyVisionProfiles"":[],""codecTags"":[]}],""audio"":[{""codec"":""aac"",""maxChannels"":6,""evidence"":""declared""},{""codec"":""mp3"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""flac"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""pcm"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""alac"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""opus"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""vorbis"",""maxChannels"":2,""evidence"":""declared""}],""audioPassthrough"":[{""codec"":""ac3"",""maxChannels"":6,""evidence"":""declared""},{""codec"":""eac3"",""maxChannels"":8,""evidence"":""declared"",""objectAudio"":[""atmos""]},{""codec"":""dts"",""maxChannels"":8,""evidence"":""declared"",""variants"":[""dts_core""]}],""transports"":[{""transport"":""direct"",""containers"":[""mp4"",""m4v"",""mov""],""video"":[""h264""],""audio"":[""aac"",""mp3"",""ac3"",""eac3"",""alac"",""flac"",""pcm""]},{""transport"":""direct"",""containers"":[""mkv""],""video"":[""h264""],""audio"":[""aac"",""mp3"",""ac3"",""eac3"",""flac"",""pcm"",""alac"",""opus"",""vorbis"",""dts""]},{""transport"":""direct"",""containers"":[""mp3"",""m4a"",""aac"",""flac"",""wav"",""ogg""],""video"":[],""audio"":[""aac"",""mp3"",""flac"",""pcm"",""alac"",""opus"",""vorbis""]},{""transport"":""hls_ts"",""containers"":[""mpegts""],""video"":[""h264""],""audio"":[""aac"",""mp3"",""ac3"",""eac3""]},{""transport"":""hls_fmp4"",""containers"":[""fmp4""],""video"":[""h264""],""audio"":[""aac"",""ac3"",""eac3""]}],""subtitleRendering"":[""text""],""liveNeedsHls"":true}}},""roku_4k"":{""version"":2,""engineSetting"":""automatic"",""client"":{""family"":""roku"",""form"":""tv"",""platform"":""roku"",""os"":""roku"",""app"":""portico-roku""},""display"":{""width"":3840,""height"":2160,""dynamicRanges"":[""sdr"",""hdr10"",""hlg"",""hdr10plus"",""dolby_vision""],""maxFrameRate"":60},""audioOutput"":{""route"":""hdmi"",""maxChannels"":2},""engines"":{""native"":{""name"":""roku-video"",""evidence"":""declared"",""video"":[{""codec"":""h264"",""evidence"":""declared"",""bitDepths"":[8],""maxWidth"":3840,""maxHeight"":2160,""maxLevel"":51,""maxFrameRate"":60,""dynamicRanges"":[""sdr""],""dolbyVisionProfiles"":[],""codecTags"":[]},{""codec"":""hevc"",""evidence"":""declared"",""bitDepths"":[8,10],""maxWidth"":3840,""maxHeight"":2160,""maxLevel"":153,""maxFrameRate"":60,""dynamicRanges"":[""sdr"",""hdr10"",""hlg"",""hdr10plus"",""dolby_vision""],""dolbyVisionProfiles"":[5],""codecTags"":[""dvh1"",""dvhe"",""hev1"",""hvc1""]},{""codec"":""vp9"",""evidence"":""declared"",""bitDepths"":[8,10],""maxWidth"":3840,""maxHeight"":2160,""maxFrameRate"":60,""dynamicRanges"":[""sdr"",""hdr10"",""hlg""]},{""codec"":""av1"",""evidence"":""declared"",""bitDepths"":[8,10],""maxWidth"":3840,""maxHeight"":2160,""maxFrameRate"":60,""dynamicRanges"":[""sdr"",""hdr10"",""hlg"",""hdr10plus""]}],""audio"":[{""codec"":""aac"",""maxChannels"":6,""evidence"":""declared""},{""codec"":""mp3"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""flac"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""pcm"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""alac"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""opus"",""maxChannels"":2,""evidence"":""declared""},{""codec"":""vorbis"",""maxChannels"":2,""evidence"":""declared""}],""audioPassthrough"":[{""codec"":""ac3"",""maxChannels"":6,""evidence"":""declared""},{""codec"":""eac3"",""maxChannels"":8,""evidence"":""declared"",""objectAudio"":[""atmos""]},{""codec"":""dts"",""maxChannels"":8,""evidence"":""declared"",""variants"":[""dts_core""]}],""transports"":[{""transport"":""direct"",""containers"":[""mp4"",""m4v"",""mov""],""video"":[""h264"",""hevc"",""av1""],""audio"":[""aac"",""mp3"",""ac3"",""eac3"",""alac"",""flac"",""pcm""]},{""transport"":""direct"",""containers"":[""mkv""],""video"":[""h264"",""hevc"",""vp9"",""av1""],""audio"":[""aac"",""mp3"",""ac3"",""eac3"",""flac"",""pcm"",""alac"",""opus"",""vorbis"",""dts""]},{""transport"":""direct"",""containers"":[""mp3"",""m4a"",""aac"",""flac"",""wav"",""ogg""],""video"":[],""audio"":[""aac"",""mp3"",""flac"",""pcm"",""alac"",""opus"",""vorbis""]},{""transport"":""hls_ts"",""containers"":[""mpegts""],""video"":[""h264"",""hevc""],""audio"":[""aac"",""mp3"",""ac3"",""eac3""]},{""transport"":""hls_fmp4"",""containers"":[""fmp4""],""video"":[""h264"",""hevc"",""av1""],""audio"":[""aac"",""ac3"",""eac3""]}],""subtitleRendering"":[""text""],""liveNeedsHls"":true}}}}")
    same("profile roku_hd", [formatJson(sorted(rokuProfile({uhd: false})))], [formatJson(sorted(recorded.roku_hd))])
    same("profile roku_4k", [formatJson(sorted(rokuProfile({uhd: true, av1: true, dolbyVision: true, hdr10Plus: true})))], [formatJson(sorted(recorded.roku_4k))])
    dv8AndSurround = rokuProfile({uhd: true, av1: true, dolbyVision: true, dolbyVisionProfile8: true, maxAudioChannels: 8})
    same("profile roku_4k dv8 and surround", [formatJson(dv8AndSurround.engines.native.video[1].dolbyVisionProfiles), dv8AndSurround.audioOutput.maxChannels.toStr()], ["[5,8]", "8"])

    ' Per-codec deviceProfile() probing with mocked roDeviceInfo
    ' 1. 1080p HEVC Roku: HEVC Main 4.1 succeeds while 5.1 fails -> HEVC 1080p kept, AAC 2ch only, Opus omitted
    dev1080Hevc = mockDeviceInfo({
        videoMode: "1080p",
        displaySize: {w: 1920, h: 1080},
        props: {},
        audioChannel: "Stereo",
        videos: {"mpeg4 avc|high|4.1": true, "hevc|main|4.1": true, "hevc|main 10|4.1": true},
        audios: {"aac|2|0": true, "mp3|2|0": true},
        osVersion: {major: "14", minor: "1", revision: "0"},
        model: "3930X"
    })
    p1080 = deviceProfile(dev1080Hevc)
    v1080 = []
    for each v in p1080.engines.native.video : v1080.push(v.codec + ":" + v.maxWidth.toStr() + "x" + v.maxHeight.toStr() + ":" + v.maxLevel.toStr()) : end for
    a1080 = []
    for each a in p1080.engines.native.audio : a1080.push(a.codec + ":" + a.maxChannels.toStr()) : end for
    same("deviceProfile 1080p HEVC Roku", [
        p1080.display.width.toStr() + "x" + p1080.display.height.toStr(),
        p1080.display.dynamicRanges.join(","),
        v1080.join("|"),
        a1080.join("|"),
        p1080.engines.native.audioPassthrough.count().toStr(),
        p1080.audioOutput.route + ":" + p1080.audioOutput.maxChannels.toStr(),
        p1080.engines.native.evidence
    ], [
        "1920x1080", "sdr", "h264:1920x1080:42|hevc:1920x1080:123", "aac:2|mp3:2", "0", "hdmi:2", "probed"
    ])

    ' 2. 4K Roku Stick 3820CA2 plugged into a 1080p SDR TV: display stays 1920x1080 SDR (never 4K from hevc 5.1)
    dev4kOn1080 = mockDeviceInfo({
        videoMode: "1080p",
        displaySize: {w: 1920, h: 1080},
        props: {},
        audioChannel: "Stereo",
        videos: {"mpeg4 avc|high|5.1": true, "hevc|main 10|5.1": true, "vp9|profile 0|": true, "av1|main|5.1": true},
        audios: {"aac|6|0": true, "mp3|2|0": true, "opus|2|0": true, "ac3|6|0": true, "eac3|8|0": true},
        osVersion: {major: "14", minor: "1", revision: "4"},
        model: "3820CA2"
    })
    p4k1080 = deviceProfile(dev4kOn1080)
    ' Decoder answers for ac3/eac3 WITHOUT PassThru:1 must NOT raise audioOutput.maxChannels or add passthrough!
    same("deviceProfile 4K stick on 1080p SDR TV", [
        p4k1080.display.width.toStr() + "x" + p4k1080.display.height.toStr(),
        p4k1080.display.dynamicRanges.join(","),
        p4k1080.audioOutput.maxChannels.toStr(),
        p4k1080.engines.native.audioPassthrough.count().toStr(),
        p4k1080.engines.native.video.count().toStr()
    ], [
        "1920x1080", "sdr", "2", "0", "4"
    ])

    ' 3. Roku TV with internal stereo speakers & integer GetDisplayProperties (1/0) -> route="speaker", Hdr10/HLG normalized
    devRokuTv = mockDeviceInfo({
        videoMode: "2160p30b10",
        displaySize: {w: 3840, h: 2160},
        props: {internal: 1, Hdr10: 1, HLG: 1, Hdr10Plus: 0, DolbyVision: 0},
        audioChannel: "Stereo",
        videos: {"mpeg4 avc|high|5.1": true, "hevc|main 10|5.1": true, "vp9|profile 2|": true},
        audios: {"aac|6|0": true, "mp3|2|0": true, "flac|2|0": true, "pcm|2|0": true},
        osVersion: {major: "14", minor: "0", revision: "0"},
        model: "7000X"
    })
    pTv = deviceProfile(devRokuTv)
    same("deviceProfile Roku TV internal speakers & integer display props", [
        pTv.display.width.toStr() + "x" + pTv.display.height.toStr() + "@" + pTv.display.maxFrameRate.toStr(),
        pTv.display.dynamicRanges.join(","),
        pTv.audioOutput.route + ":" + pTv.audioOutput.maxChannels.toStr(),
        pTv.engines.native.audioPassthrough.count().toStr()
    ], [
        "3840x2160@30", "sdr,hdr10,hlg", "speaker:2", "0"
    ])

    ' 4. 4K Roku + 7.1 AVR passthrough + DV + HDR10 + HEVC 10-bit: DV [5,8] declared, no H264 DV9,
    '    container-accurate transports (no opus/dts in mp4, no vp9 in hls_fmp4, no raw ts/m2ts)
    devAvr = mockDeviceInfo({
        videoMode: "2160p60b10",
        displaySize: {w: 3840, h: 2160},
        props: {internal: false, Hdr10: true, Hdr10Plus: true, DolbyVision: true},
        audioChannel: "7.1 surround",
        videos: {"mpeg4 avc|high|5.1": true, "hevc|main 10|5.1": true, "vp9|profile 2|": true, "av1|main|5.1": true},
        audios: {"aac|6|0": true, "mp3|2|0": true, "flac|6|0": true, "pcm|6|0": true, "alac|2|0": true, "opus|6|0": true, "vorbis|2|0": true, "ac3|6|1": true, "eac3|8|1": true, "dts|8|1": true},
        osVersion: {major: "14", minor: "1", revision: "0"},
        model: "4802X"
    })
    pAvr = deviceProfile(devAvr)
    mp4T = pAvr.engines.native.transports[0]
    mkvT = pAvr.engines.native.transports[1]
    fmp4T = pAvr.engines.native.transports[4]
    hasTsContainer = false
    for each tr in pAvr.engines.native.transports
        for each ct in tr.containers
            if ct = "ts" or ct = "m2ts" then hasTsContainer = true
        end for
    end for
    same("deviceProfile 4K AVR passthrough, DV5+8, and container-accurate transports", [
        pAvr.display.dynamicRanges.join(","),
        pAvr.audioOutput.route + ":" + pAvr.audioOutput.maxChannels.toStr(),
        pAvr.engines.native.audioPassthrough.count().toStr(),
        formatJson(pAvr.engines.native.video[0].dolbyVisionProfiles),
        formatJson(pAvr.engines.native.video[1].dolbyVisionProfiles),
        pAvr.engines.native.video[2].maxWidth.toStr(),
        mp4T.containers.join(",") + "|" + mp4T.video.join(",") + "|" + mp4T.audio.join(","),
        mkvT.containers.join(",") + "|" + mkvT.video.join(","),
        fmp4T.transport + "|" + fmp4T.video.join(","),
        hasTsContainer
    ], [
        "sdr,hdr10,hdr10plus,dolby_vision",
        "hdmi:8",
        "3",
        "[]",
        "[5,8]",
        "1920",
        "mp4,m4v,mov|h264,hevc,av1|aac,mp3,ac3,eac3,alac,flac,pcm",
        "mkv|h264,hevc,vp9,av1",
        "hls_fmp4|h264,hevc,av1",
        false
    ])

    ' 5. DV without HDR10 stays [5] unless DolbyVisionProfile8 is explicit; empty GetVideoMode falls back to GetDisplaySize()
    devDv5Only = mockDeviceInfo({
        videoMode: "",
        displaySize: {w: 1280, h: 720},
        props: {DolbyVision: true},
        audioChannel: "5.1 surround",
        videos: {"mpeg4 avc|high|4.1": true, "hevc|main 10|4.1": true},
        audios: {"aac|2|0": true, "eac3|8|1": true}
    })
    pDv5Only = deviceProfile(devDv5Only)
    same("deviceProfile DV without HDR10 stays [5], 5.1 clamp, and GetDisplaySize fallback", [
        pDv5Only.display.width.toStr() + "x" + pDv5Only.display.height.toStr(),
        formatJson(pDv5Only.engines.native.video[1].dolbyVisionProfiles),
        pDv5Only.audioOutput.maxChannels.toStr(),
        pDv5Only.engines.native.audioPassthrough[0].maxChannels.toStr()
    ], [
        "1280x720", "[5]", "6", "6"
    ])
    ' Playback info says what client-core's playbackInfoRows says for the same facts (it writes 8.0 Mbps; Roku keeps its quality list's 8 Mbps)
    info = playbackInfoRows({decision: {video: {action: "transcode", reasons: ["video_codec_unsupported"], to: "h264"}, audio: {action: "copy"}}, source: {container: "mkv", videoCodec: "hevc", audioCodec: "eac3", width: 3840, height: 2160}, bitrate: "8 Mbps", chosenQuality: "1080p"})
    got = []
    for each row in info
        got.push(row.label + ": " + row.value)
    end for
    same("playback info", got, ["Playing: Converting on the server.", "Why: You chose 1080p. This device can’t play the video format.", "Video: HEVC · 3840×2160 → H.264", "Audio: Dolby Digital Plus", "Container: MKV", "Bitrate: 8 Mbps"])
    plain = playbackInfoRows({decision: {video: {action: "direct"}, audio: {action: "copy", reasons: ["stream_normalized"]}}, source: {videoCodec: "h264"}})
    same("playback info repackaged", [plain[0].value, plain[1].value, plain.count().toStr()], ["Original picture and sound, repackaged for this device.", "The stream’s timing is repaired as it plays.", "3"])

    ' Server settings' words (source/Server.brs), as the web says them
    upload = serverAlertWords({code: "upload_budget_exhausted", params: {}, count: 2})
    other = serverAlertWords({code: "something_new", params: {message: "Check the disk"}})
    scan = serverTaskWords({libraryName: "Movies", phase: "reading", analyzed: 51, total: 80}, true)
    playing = serverNowPlayingWords([{username: "sam", away: false}, {username: "priya", away: true}])
    same("server words", [upload.title, other.title, playing, serverNowPlayingWords([]), scan.help, scan.value],
        ["Upload speed is holding back 2 streams", "Check the disk", "2 people, 1 at home, 1 away", "Nothing is playing", "Library scan   51 of 80 files", "64%"])
    remote = serverRemoteRows({
        outside: {checkedAt: "2026-11-18T10:00:00Z", addresses: [{address: "203.0.113.5", port: 32500, reachable: true}]}
        managedCertificate: {ready: true, name: "x.direct.getportico.tv"}
        router: {state: "open", protocol: "UPnP"}
        routerIPv6: {state: "off"}
        warnings: []
    })
    same("server remote", [remote.count(), remote[0].value, remote[1].label, remote[2].value, remote[3].value, serverRemoteRows({})[0].value],
        [4, "Reachable from outside", "203.0.113.5:32500", "Serving", "Port opened", "Not checked from outside"])

    pages = []
    sharedPages = []
    for each page in serverPages("owner")
        pages.push(page.id)
        if serverWho("owner", page.id) = "Only you and administrators see this page" then sharedPages.push(page.id)
    end for
    same("server owner page order", pages, ["general", "dashboard", "history", "libraries", "remote-sources", "metadata", "segments",
        "live", "people", "signin", "remote", "integrations", "streaming", "storage", "troubleshooting"])
    adminPages = []
    for each page in serverPages("admin")
        adminPages.push(page.id)
    end for
    same("server role access", [adminPages.join(","), sharedPages.join(","), serverPages("member").count(),
        serverWho("owner", "history"), serverWho("admin", "troubleshooting")],
        ["dashboard,people,troubleshooting", "dashboard,people,troubleshooting", 0, "Only you see this page", "Only administrators and the owner see this page"])

    ' Response projections from the server's Go types. Every page checks the route and all visible row words.
    ' settings.GeneralSettings in api.SettingsDocument and updates.State.
    general = {values: {name: "Living Room", updateCheck: "address", updateAddress: "https://updates.example/private",
        backgroundSpeed: "gentle", heavyWork: {hours: "overnight"}}}
    sameServerPage("general", {general: general, updates: {version: "2.4.0", newer: false, install: "binary"}},
        ["general /v1/admin/settings/general", "updates /v1/admin/updates"],
        ["Name", "Server name | Living Room", "Updates", "Portico Server | 2.4.0", "Update checks | My own address",
            "Background work", "Heavy background work | Overnight only (1–6 am)", "Background speed | Gentle"])

    ' api.Page[PlayEntry] uses playedAt, username, optional profile and subtitle.
    playedAt = "2026-11-18T12:00:00Z"
    timeWords = serverDayWords(playedAt) + " · " + guideTime(1795003200, true)
    play = {playedAt: playedAt, username: "sam", profile: "Family", deviceName: "Bedroom TV", title: "A series",
        subtitle: "Episode one", kind: "episode", watchedMs: 1200000, away: false}
    sameServerPage("history", {history: {items: [play]}}, ["history /v1/admin/play-history"],
        ["Plays", "A series | " + timeWords + " | Episode one · sam (Family) · Bedroom TV"])

    ' api.Page[RemoteSource] and WebDAVShown.
    remoteSource = {id: "r1", name: "My cloud", kind: "webdav", state: "sign_in", folders: 1,
        webdav: {address: "https://storage.example/private", user: "cloud-user", passwordSet: true}}
    sameServerPage("remote-sources", {remoteSources: {items: [remoteSource]}}, ["remoteSources /v1/admin/remote-sources"],
        ["Sources", "My cloud | Needs its sign-in again | WebDAV source"])

    ' api.MetadataSettings reports credential presence.
    metadata = {revision: 4, includeAdult: false, tmdbCredentialConfigured: true, tvdbCredentialConfigured: false,
        openSubtitlesKeyConfigured: true, openSubtitlesUsername: "subtitle-user", openSubtitlesPasswordConfigured: true}
    sameServerPage("metadata", {metadata: metadata}, ["metadata /v1/admin/metadata/settings"],
        ["Looking titles up", "Include adult titles when matching | Off", "Providers", "Your TMDB read token | Your own key is in use",
            "Your TheTVDB project key | Not set up"])

    ' api.SegmentDetectionStatus and SegmentFileCounts.
    segments = {mode: "thorough", files: {complete: 8, pending: 2, failed: 1, unsupported: 0}, showsWaiting: 1, catchUpComplete: false}
    sameServerPage("segments", {segments: segments}, ["segments /v1/admin/segments"],
        ["Detection", "Find intros and credits | By listening and reading the picture", "Status | Working in the background",
            "Files measured | 8", "Waiting | 2", "Couldn't be read | 1"])

    ' api.Page[LiveSource] and live.LiveSettings in a settings document.
    tuner = {id: "tv1", kind: "hdhomerun", name: "Antenna", state: "up_to_date", paused: false, report: {channels: 12, programmes: 30}}
    liveSettings = {values: {guideDays: 7, rewindMinutes: 60, importImages: true}}
    sameServerPage("live", {liveSources: {items: [tuner]}, liveSettings: liveSettings},
        ["liveSources /v1/admin/live/sources", "liveSettings /v1/admin/settings/live"],
        ["Sources", "Antenna | Up to date | 12 channels", "Playback and guide", "Guide length | A week",
            "Live rewind | 1 hour", "Logos and program pictures | On"])

    ' api.SignInState, api.Account and settings.SignInSettings.
    signin = {kind: "local", owner: {username: "sam"}, waiting: []}
    policy = {values: {staySignedInDays: 365, requireTwoStep: "admins", pinRememberDays: 0}}
    sameServerPage("signin", {signin: signin, signinPolicy: policy}, ["signin /v1/admin/sign-in", "signinPolicy /v1/admin/settings/sign-in"],
        ["Method", "Sign-in | Local accounts", "Owner | sam", "Staying signed in", "Stay signed in for | 1 year", "Remember PIN for | Always ask",
            "Two-step verification", "Require two-step verification | The owner and administrators"])

    ' api.IntegrationSettings is flat, alongside Page[Key] and Page[Webhook].
    integrations = {integrations: {assistants: true, compatibleRoutes: false},
        apiKeys: {items: [{id: "k1", name: "A key", state: "active"}]},
        webhooks: {items: [{id: "w1", name: "A hook", url: "https://example.test/webhook/private"}]}}
    sameServerPage("integrations", integrations,
        ["integrations /v1/admin/settings/integrations", "apiKeys /v1/admin/api-keys", "webhooks /v1/admin/webhooks"],
        ["API keys", "API keys | 1", "Webhooks", "Webhooks | 1", "Assistants", "Assistants | On"])

    ' settings.StreamingSettings exposes speeds in kbps.
    streaming = {values: {awayVideoKbps: 8000, awayMusicKbps: 1411, uploadSpeedKbps: 12500, convertWhenNeeded: "sound", conversionFolder: "/private/convert"}}
    sameServerPage("streaming", {streaming: streaming}, ["streaming /v1/admin/settings/streaming"],
        ["Away from home", "Quality away from home | 1080p Low", "Music away from home | CD quality", "Upload speed | 12.5 Mbps",
            "Conversion", "Convert when needed | Sound only, never the picture"])

    ' api.Backups and backup.Settings. Go sorts the schedule's weekdays, Sunday first.
    backupSettings = {values: {days: [0, 6], hour: 3, keep: 7, folder: "/private/backups", includeArtwork: false}}
    backups = {items: [{id: "b1", createdAt: playedAt, mark: "backup-mark", protected: true}], folder: "/private/backups", protected: true}
    sameServerPage("storage", {backups: backups, backupSettings: backupSettings},
        ["backups /v1/admin/backups", "backupSettings /v1/admin/settings/backups"],
        ["Backups", "Back up automatically | Weekends", "Backups to keep | 7", "Your backups | 1", "Protect backups with a passphrase | On"])

    ' api.LogPage and LogLine. Message and attributes can contain details that stay off TV.
    log = {time: playedAt, kind: "playback", level: "warn", message: "Couldn't open /private/media/movie.mkv", attrs: {path: "/private/media/movie.mkv"}}
    sameServerPage("troubleshooting", {logs: {items: [log]}}, ["logs /v1/admin/logs"],
        ["Messages", "Playback | Warn | " + timeWords])

    failedRead = serverPageGroups("general", {updates: {failed: true}})
    emptyHistory = serverPageGroups("history", {history: {items: []}})
    same("server read states", [serverPageGroups("general", {general: general}).count(), failedRead.count(), failedRead[0].rows.count(),
        failedRead[0].rows[0].label, emptyHistory[0].rows.count(), emptyHistory[0].empty], [0, 1, 1, "Couldn't read general just now.", 0, "No plays match."])

    ' Settings' two composite choices write what packages/client-core compositePatch writes, and read back the same
    same("playback method", [formatJson(sorted(compositePatch("playbackMethod", "original"))), formatJson(sorted(compositePatch("playbackMethod", "convert"))), compositeValue("playbackMethod", compositePatch("playbackMethod", "original")), compositeValue("playbackMethod", compositePatch("playbackMethod", "convert")), compositeValue("playbackMethod", compositePatch("playbackMethod", "automatic"))], [formatJson(sorted({"delivery.directPlay": "require", "delivery.directStream": "never", "delivery.transcode": "never"})), formatJson(sorted({"delivery.directPlay": "never", "delivery.directStream": "never", "delivery.transcode": "require"})), "original", "convert", "automatic"])
    same("still watching", [compositeValue("stillWatching", compositePatch("stillWatching", "0")), compositeValue("stillWatching", compositePatch("stillWatching", "4")), formatJson(compositePatch("stillWatching", "0"))], ["0", "4", formatJson({"playback.passoutProtection": false})])
    same("appearance looks", [appearanceLooks({"appearance.showBackdrops": false}).showBackdrops, appearanceLooks({}).showBackdrops, appearanceLooks({"appearance.motion": "reduce"}).reduceMotion], [false, true, true])
    same("switch on", [switchIsOn({on: "reduce"}, "follow"), switchIsOn({on: "reduce"}, "reduce"), switchIsOn({}, true), switchIsOn({}, "follow"), switchIsOn({}, invalid)], [false, true, true, false, false])
    same("language moves", [movedLanguage(["en", "fr", "de"], 1, -1).join(","), movedLanguage(["en", "fr"], 1, 1).join(","), withoutLanguage(["en", "fr", "de"], 1).join(","), languagesWords([]), languagesWords(["@appLanguage", "fr"])], ["fr,en,de", "en,fr", "en,de", "None chosen", "Portico’s language, French"])
    found = settingsMatches(settingsPages(), "Subtitle")
    labels = []
    for each match in found[0].rows
        labels.push(match.row.label)
    end for
    same("settings search", [found.count(), settingsPages()[found[0].page].id, labels.join("|"), settingsMatches(settingsPages(), "  ").count(), settingsMatches(settingsPages(), "privacy")[0].rows.count()], [1, "languages", "Show subtitles|Preferred subtitle languages", 0, 0])

    ' Dead settings rows (Subtitle appearance, notifications.badges, Language & region) are removed on Roku
    deadFound = []
    for each page in settingsPages()
        if page.id = "region" then deadFound.push("region")
        for each sec in page.sections
            for each r in sec.rows
                if r.key = "playback.subtitleSize" or r.key = "playback.subtitleBackground" or r.key = "notifications.badges" then deadFound.push(r.key)
            end for
        end for
    end for
    same("dead settings removed", deadFound, [])

    ' Account deletion disclosure is searchable and names both web.getportico.tv/account and getportico.tv/account-deletion/
    delMatches = settingsMatches(settingsPages(), "delete")
    delHelp = ""
    if delMatches.count() > 0 and delMatches[0].rows.count() > 0 then delHelp = delMatches[0].rows[0].row.help
    same("account deletion disclosure", [delMatches.count(), instr(1, delHelp, "web.getportico.tv/account") > 0, instr(1, delHelp, "getportico.tv/account-deletion/") > 0], [1, true, true])

    ' Hero clearlogo support (images.logo)
    same("hero logo", [heroFor({title: "Dune", kind: "movie", images: {logo: "/v1/images/logo1"}}).logo, heroFor({title: "Dune", kind: "movie"}).logo], ["/v1/images/logo1", ""])

    ' Option A TV hero parity: episode cards place compact S1 E2 in meta (not top eyebrow), omit season count, keep show season count on shows
    epHero = heroFor({
        kind: "episode",
        title: "I Become Supreme Lord of the Bathroom",
        rootTitle: "Percy Jackson and the Olympians",
        parentIndex: 1,
        index: 2,
        contentRating: "TV-PG",
        counts: {children: 1},
        summary: "Percy settles into Camp Half-Blood."
    })
    epNoSeason = heroFor({kind: "episode", title: "Special", rootTitle: "Show", index: 4})
    showHero = heroFor({kind: "show", title: "Percy Jackson and the Olympians", counts: {children: 1}, contentRating: "TV-PG"})
    same("heroFor Option A episode parity", [
        epHero.eyebrow,
        epHero.episode,
        epHero.title,
        epHero.tag,
        epNoSeason.eyebrow,
        epNoSeason.episode,
        showHero.eyebrow,
        showHero.episode,
        showHero.tag
    ], ["", "S1 E2", "Percy Jackson and the Olympians", "TV-PG", "", "Episode 4", "", "", "1 season"])

    ' Sort labels cover fileSize, popular, and order cleanly (never raw camelCase)
    same("sort names", [sortName("fileSize"), sortName("popular"), sortName("order"), sortOrderName("fileSize", "asc"), sortOrderName("fileSize", "desc")], ["File size", "Popular", "Order", "Smallest first", "Largest first"])

    ' RSA server-list signature helpers (single object, rotation array, strict base64url)
    same("rsa signatures", [
        rsaSignaturesOf({listRsa: {keyId: "eSciPMCuwQAE", signature: "abc"}}).count(),
        rsaSignaturesOf({listRsa: [{keyId: "old", signature: "s1"}, {keyId: "eSciPMCuwQAE", signature: "s2"}]}).count(),
        rsaSignaturesOf({listRsa: {signatures: [{keyId: "k1", signature: "s1"}]}}).count(),
        isKnownListKey("eSciPMCuwQAE"),
        isKnownListKey("rotated-other"),
        isValidBase64url("abc_123-XYZ"),
        isValidBase64url("a"),
        isValidBase64url("bad+char=")
    ], [1, 2, 1, true, false, true, false, false])

    ' PageArt returns "square|" for square covers (audiobook/album) and "poster|" for movies/shows
    same("pageArt square covers", [
        pageArt({title: "Harry Potter", kind: "audiobook", images: {cover: "/v1/images/hp"}}),
        pageArt({title: "Kind of Blue", kind: "album", images: {poster: "/v1/images/kob"}}),
        pageArt({title: "Dune", kind: "movie", images: {poster: "/v1/images/dune"}})
    ], ["square|/v1/images/hp", "square|/v1/images/kob", "poster|/v1/images/dune"])

    ' Server-generated placeholder cards never become backdrops: pageArt returns "" for default Portico backdrop
    same("pageArt skips generated placeholders", [
        pageArt({title: "Timecode", kind: "movie", images: {poster: "/v1/images/fb1"}, imageMeta: {poster: {width: 800, height: 1200, generated: true}}}),
        pageArt({title: "Pilot", kind: "episode", images: {thumb: "/v1/images/fb2"}, imageMeta: {thumb: {width: 1280, height: 720, generated: true}}}),
        pageArt({title: "Morning Tide", kind: "audiobook", images: {cover: "/v1/images/fb3"}, imageMeta: {cover: {width: 960, height: 960, generated: true}}}),
        pageArt({title: "Real Backdrop", kind: "movie", images: {poster: "/v1/images/fb4", backdrop: "/v1/images/real"}, imageMeta: {poster: {width: 800, height: 1200, generated: true}, backdrop: {width: 1920, height: 1080}}})
    ], ["", "", "", "/v1/images/real"])

    print "PASSED " + m.passed.toStr() + " FAILED " + m.failed.toStr()
end sub

sub sameServerPage(page as string, data as object, wantReads as object, wantWords as object)
    reads = []
    for each read in serverPageReads(page)
        reads.push(read.part + " " + read.path)
    end for
    same(page + " reads", reads, wantReads)
    words = []
    for each group in serverPageGroups(page, parseJson(formatJson(data)))
        words.push(group.label)
        for each row in group.rows
            line = row.label + " | " + row.value
            if row.help <> "" then line = line + " | " + row.help
            if row.scope <> "" then line = line + " | " + row.scope
            words.push(line)
        end for
    end for
    same(page + " words", words, wantWords)
end sub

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

' The same value with every object's keys in one order, so two documents can be compared as text.
function sorted(value as dynamic) as dynamic
    if type(value) = "roAssociativeArray"
        out = createObject("roArray", 0, true)
        names = {}
        lowered = []
        for each key in value.keys()
            names[lcase(key)] = key
            lowered.push(lcase(key))
        end for
        lowered.sort()
        for each key in lowered
            out.push([key, sorted(value[names[key]])])
        end for
        return out
    else if type(value) = "roArray"
        out = []
        for each entry in value
            out.push(sorted(entry))
        end for
        return out
    end if
    return value
end function

function hexBytes(hex as string) as object
    bytes = createObject("roByteArray")
    bytes.fromHexString(hex)
    return bytes
end function

function mockDeviceInfo(cfg as object) as object
    return {
        _cfg: cfg,
        getDisplayProperties: function() as object
            if m._cfg.props <> invalid then return m._cfg.props
            return {}
        end function,
        getVideoMode: function() as string
            if m._cfg.videoMode <> invalid then return m._cfg.videoMode
            return ""
        end function,
        getDisplaySize: function() as object
            if m._cfg.displaySize <> invalid then return m._cfg.displaySize
            return {}
        end function,
        getAudioOutputChannel: function() as string
            if m._cfg.audioChannel <> invalid then return m._cfg.audioChannel
            return "Stereo"
        end function,
        getOSVersion: function() as object
            if m._cfg.osVersion <> invalid then return m._cfg.osVersion
            return {major: "14", minor: "0", revision: "0"}
        end function,
        getModel: function() as string
            if m._cfg.model <> invalid then return m._cfg.model
            return "3820X"
        end function,
        canDecodeVideo: function(ask as object) as object
            c = "" : p = "" : l = ""
            if ask.codec <> invalid then c = lcase(ask.codec)
            if ask.profile <> invalid then p = lcase(ask.profile)
            if ask.level <> invalid then l = lcase(ask.level)
            key = c + "|" + p + "|" + l
            ok = (m._cfg.videos <> invalid and m._cfg.videos[key] = true)
            return {result: ok}
        end function,
        canDecodeAudio: function(ask as object) as object
            c = "" : ch = "0" : pt = "0"
            if ask.codec <> invalid then c = lcase(ask.codec)
            if ask.chcnt <> invalid then ch = ask.chcnt.toStr()
            if ask.passthru <> invalid and ask.passthru = 1 then pt = "1"
            key = c + "|" + ch + "|" + pt
            ok = (m._cfg.audios <> invalid and m._cfg.audios[key] = true)
            return {result: ok}
        end function
    }
end function
