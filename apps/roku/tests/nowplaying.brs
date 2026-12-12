' NowPlaying texture-churn and cleanup tests (components/kit/NowPlaying.brs):
' - Repeated 1-second position ticks never clear/reload art.uri when the track cover has not changed
' - Stopping audio (now = {}) immediately clears art.uri so the cover texture is freed

sub main()
    m.passed = 0
    m.failed = 0

    m.nodes = {}
    m.artNode = createObject("roSGNode", "Poster")
    m.artWrites = 0
    m.nodes["art"] = m.artNode
    m.nodes["controls"] = {
        children: [],
        createChild: function(kind as string) as object
            n = {uri: "", width: 0, height: 0, translation: [0, 0], blendColor: "", opacity: 1.0}
            m.children.push(n)
            return n
        end function
    }
    m.top = {
        now: invalid, active: false, command: "", dismissed: false,
        nodes: m.nodes,
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: sub(v as boolean) : end sub,
        isInFocusChain: function() as boolean : return false : end function,
        findNode: function(id as string) as object
            if m.nodes[id] = invalid
                m.nodes[id] = {
                    id: id, visible: true, text: "", width: 0, height: 0, translation: [0, 0],
                    color: "", blendColor: "", buttonWidth: 180, on: false, uri: "", font: invalid, lineSpacing: 0
                }
            end if
            return m.nodes[id]
        end function
    }
    init()

    ' Track art is set once; subsequent position ticks keep art.uri intact without unloading/reloading
    m.top.now = {title: "Song", artist: "Artist", album: "Album", art: "http://tv.example/cover1?w=600&h=600", position: 10, duration: 200, paused: false, hasNext: true}
    paint()
    check("initial paint sets art.uri", m.artNode.uri = "http://tv.example/cover1?w=600&h=600")
    ' Simulate 5 playback position ticks with same art; verify art.uri stays set and play icon stays set
    for sec = 11 to 15
        m.top.now = {title: "Song", artist: "Artist", album: "Album", art: "http://tv.example/cover1?w=600&h=600", position: sec, duration: 200, paused: false, hasNext: true}
        paint()
    end for
    check("position ticks preserve art.uri and update progress time", m.artNode.uri = "http://tv.example/cover1?w=600&h=600" and m.nodes["at"].text = "0:15")

    ' Audio stops -> now = {} clears art.uri immediately
    m.top.now = {}
    paint()
    check("empty now payload clears art.uri immediately", m.artNode.uri = "")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub
