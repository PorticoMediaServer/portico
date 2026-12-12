' Backdrop texture release tests (components/kit/Backdrop.brs):
' - Cancelling an in-flight backdrop load with art="" never strands the pending URI on m.front

sub main()
    m.passed = 0
    m.failed = 0

    m.global = {looks: {reduceMotion: false}}
    artA = mkPoster("artA")
    artB = mkPoster("artB")
    m.nodes = {
        artA: artA, artB: artB,
        pictures: {opacity: 1.0},
        poster: mkPoster("poster"),
        posterMask: {visible: false},
        scrim: {visible: false},
        tint: mkPoster("tint"),
        window: {clippingRect: [0, 0, 1344, 756]},
        rest: {control: "stop", observeField: sub(f as string, cb as string) : end sub},
        fade: {duration: 0.35, state: "stopped", control: "stop", observeField: sub(f as string, cb as string) : end sub},
        fadeIn: {fieldToInterp: "", keyValue: []},
        fadeOut: {fieldToInterp: "", keyValue: []}
    }
    m.top = {
        art: "", poster: "", tint: "", quiet: false,
        nodes: m.nodes,
        findNode: function(id as string) as object : return m.nodes[id] : end function
    }
    init()

    ' Load art1 -> finishes and swaps onto m.front (artB becomes m.front, artA becomes m.back)
    m.top.art = "http://tv.example/art1"
    onRest()
    m.back.loadStatus = "ready"
    onLoad({node: m.back, getRoSGNode: function() as object : return m.node : end function, getData: function() as string : return "ready" : end function})
    check("art1 is active on m.front", m.front.uri = "http://tv.example/art1" and m.shown = "http://tv.example/art1")

    ' Start loading art2 on m.back, then clear m.top.art = "" BEFORE art2 becomes ready
    m.top.art = "http://tv.example/art2"
    onRest()
    check("art2 is loading in-flight on m.back", m.back.uri = "http://tv.example/art2")
    m.top.art = ""
    onRest()
    check("clearing art while art2 is in-flight leaves m.front.uri empty (no stranded texture)", m.front.uri = "" and m.shown = "")

    ' Fade finishes -> release() also clears the faded-out m.back (art1)
    m.back.opacity = 0.0
    m.fade.state = "stopped"
    onFadeState()
    check("after fade stops, m.back.uri is cleared too", m.back.uri = "")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function mkPoster(id as string) as object
    return {
        id: id, uri: "", opacity: 0.0, loadStatus: "none", bitmapWidth: 1344, bitmapHeight: 756,
        width: 1344, height: 756, translation: [0, 0],
        observeField: sub(f as string, cb as string) : end sub,
        isSameNode: function(other as object) as boolean : return other <> invalid and other.id = m.id : end function
    }
end function

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub
