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
        posterMask: {visible: false, translation: [1520, 104], maskUri: "pkg:/images/mask-200x300.png", maskSize: [240, 360]},
        scrim: {visible: false},
        tint: mkPoster("tint"),
        window: {clippingRect: [0, 0, 1344, 756]},
        rest: {control: "stop", observeField: sub(f as string, cb as string) : end sub},
        fade: {duration: 0.35, state: "stopped", control: "stop", observeField: sub(f as string, cb as string) : end sub},
        fadeIn: {fieldToInterp: "", keyValue: []},
        fadeOut: {fieldToInterp: "", keyValue: []}
    }
    m.top = {
        art: "", poster: "", posterSquare: false, tint: "", quiet: false,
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

    ' Fade finishes -> release() also clears the faded-out m.back (art1) even if opacity wasn't stepped to 0
    m.back.opacity = 0.5
    m.fade.state = "stopped"
    onFadeState()
    check("after fade stops, m.back.uri is cleared unconditionally", m.back.uri = "" and m.back.opacity = 0.0)

    ' Low-RAM / 720p Roku profiles decode backdrops at 960x540; 4K 1080p+ profiles use 1344x756
    sz720 = backdropDecodeSize({
        getDisplaySize: function() as object : return {w: 1280, h: 720} : end function,
        canDecodeVideo: function(q as object) as object : return {result: true} : end function
    })
    check("720p Roku downsizes backdrop decode to 960x540", sz720.w = 960 and sz720.h = 540)
    szLowRam = backdropDecodeSize({
        getDisplaySize: function() as object : return {w: 1920, h: 1080} : end function,
        canDecodeVideo: function(q as object) as object : return {result: false} : end function
    })
    check("non-4K low-RAM Roku downsizes backdrop decode to 960x540", szLowRam.w = 960 and szLowRam.h = 540)
    sz4k = backdropDecodeSize({
        getDisplaySize: function() as object : return {w: 1920, h: 1080} : end function,
        canDecodeVideo: function(q as object) as object : return {result: true} : end function
    })
    check("4K-capable 1080p+ Roku keeps 1344x756 backdrop decode", sz4k.w = 1344 and sz4k.h = 756)

    ' Square audiobook/album cover renders 1:1 with scaleToFit instead of 2:3 crop
    m.top.posterSquare = true
    m.top.poster = "http://tv.example/v1/images/hp?w=280&h=280"
    onPoster()
    check("posterSquare=true renders 280x280 square mask with scaleToFit", m.poster.width = 280 and m.poster.height = 280 and m.poster.loadWidth = 280 and m.poster.loadHeight = 280 and m.poster.loadDisplayMode = "scaleToFit" and m.posterMask.maskUri = "pkg:/images/mask-200x200.png" and m.posterMask.visible = true)
    m.top.posterSquare = false
    m.top.poster = "http://tv.example/v1/images/mv?w=240&h=360"
    onPoster()
    check("posterSquare=false restores 240x360 portrait poster mask", m.poster.width = 240 and m.poster.height = 360 and m.poster.loadDisplayMode = "scaleToZoom" and m.posterMask.maskUri = "pkg:/images/mask-200x300.png")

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
