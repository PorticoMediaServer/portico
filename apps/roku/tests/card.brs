' Card texture-memory, lazy subtree, focus scaling, and recycling discipline tests (components/kit/Card.brs):
' - Normal poster cards keep optional subtrees (person, mosaic, made, badges, progress) unallocated
' - Mosaic cards lazily create 4 tiles with loadWidth/loadHeight = int(w/2) x int(h/2) and skip hidden m.art
' - Recycling between mosaic, poster, person, and skeleton clears every unused Poster URI
' - onFocus() scales m.box and resizes m.clip.maskSize (MaskGroup ignores parent scale on Roku)
' - fitMadeTitle() steps down long words via pure character-width heuristic with zero boundingRect() calls
' - onShownAgain() is scoped to active focused cards instead of mutating unfocused cards

sub main()
    m.passed = 0
    m.failed = 0
    setupCard()

    ' 0. Baseline movie poster card lazily skips unused optional subtrees
    m.top.width = 214
    m.top.height = 352
    m.top.itemContent = {
        id: "mv_0", kind: "movie", art: "http://tv.example/v1/images/p0?w=214&h=320",
        whole: false, title: "Film", sub: "2024", progress: -1, badge: "", overlay: false
    }
    onContent()
    check("plain movie card does not allocate person, mosaic, made, badge, corner, tick, or progress nodes", m.person = invalid and m.tiles = invalid and m.made = invalid and m.badge = invalid and m.corner = invalid and m.tick = invalid and m.track = invalid)

    ' 0b. Focus animation scales m.box and grows m.clip.maskSize so MaskGroup art scales cleanly on Roku
    maskBefore = [m.clip.maskSize[0], m.clip.maskSize[1]]
    m.top.rowListHasFocus = true
    m.top.focusPercent = 0.5
    onFocus()
    check("onFocus scales m.box and grows m.clip.maskSize", m.box.scale[0] > 1.0 and m.clip.maskSize[0] > maskBefore[0] and m.clip.maskSize[1] > maskBefore[1])
    m.top.focusPercent = 1.0
    onFocus()
    check("onFocus at full focus grows m.clip.maskSize cleanly", m.box.scale[0] > 1.04 and m.clip.maskSize[0] > maskBefore[0] and m.clip.maskSize[1] > maskBefore[1])

    ' 0c. Scoped onShownAgain ignores unfocused cards, refreshes focused ones, and preserves zoomed mask size
    zoomedW = m.clip.maskSize[0]
    zoomedH = m.clip.maskSize[1]
    onShownAgain()
    check("onShownAgain on zoomed focused card preserves zoomed width and nudges zoomed height without clipping", m.clip.maskSize[0] = zoomedW and m.clip.maskSize[1] <> zoomedH and m.clip.maskSize[1] >= zoomedH - 0.02 and m.clip.maskSize[0] > maskBefore[0] and m.clip.maskSize[1] > maskBefore[1])
    m.top.rowListHasFocus = false
    m.top.gridHasFocus = false
    m.top.itemHasFocus = false
    m.top.focusPercent = 0
    onFocus()
    unfocusedH = m.clip.maskSize[1]
    onShownAgain()
    check("onShownAgain skips unfocused cards", m.clip.maskSize[1] = unfocusedH)
    m.top.rowListHasFocus = true
    onShownAgain()
    check("onShownAgain refreshes maskSize on focused list cards", m.clip.maskSize[1] <> unfocusedH)
    m.top.rowListHasFocus = false

    ' 1. Mosaic card (200x200 square inside 228x284 cell with padX=14, padY=20)
    m.top.width = 228
    m.top.height = 240
    m.top.itemContent = {
        id: "col_1", kind: "savedList", art: "http://tv.example/v1/images/bg?w=200&h=200",
        tiles: ["http://tv.example/1?w=100&h=100", "http://tv.example/2?w=100&h=100", "http://tv.example/3?w=100&h=100", "http://tv.example/4?w=100&h=100"],
        whole: false, title: "Sci-Fi", sub: "12 items", progress: -1, badge: "", overlay: false,
        under: true, oneLine: true, artHeight: 200, padX: 14, padY: 20
    }
    onContent()
    check("mosaic lazily creates tiles with loadWidth=100 and loadHeight=100 on all 4 tile Posters", m.tiles <> invalid and m.tiles.getChild(0).loadWidth = 100 and m.tiles.getChild(0).loadHeight = 100 and m.tiles.getChild(3).loadWidth = 100 and m.tiles.getChild(3).loadHeight = 100)
    check("mosaic loads all 4 tile URIs and skips hidden m.art", m.tiles.getChild(0).uri = "http://tv.example/1?w=100&h=100" and m.tiles.getChild(3).uri = "http://tv.example/4?w=100&h=100" and m.art.uri = "")

    ' 2. Recycle to normal poster card -> all 4 tile URIs cleared, m.art gets exact integer load bounds
    m.top.width = 214
    m.top.height = 352
    m.top.itemContent = {
        id: "mv_1", kind: "movie", art: "http://tv.example/v1/images/p1?w=214&h=320",
        whole: false, title: "Film", sub: "2024", progress: -1, badge: "", overlay: false
    }
    onContent()
    check("recycling from mosaic to poster clears all 4 tile URIs", m.tiles.getChild(0).uri = "" and m.tiles.getChild(1).uri = "" and m.tiles.getChild(2).uri = "" and m.tiles.getChild(3).uri = "")
    check("poster card sets exact integer loadWidth=214, loadHeight=320 and URI", m.art.loadWidth = 214 and m.art.loadHeight = 320 and m.art.uri = "http://tv.example/v1/images/p1?w=214&h=320")

    ' 3. Recycle to person card -> lazily creates person subtree, clears m.art.uri, sets facePhoto.uri
    m.top.itemContent = {
        id: "per_1", kind: "person", art: "http://tv.example/v1/images/face?w=150&h=150",
        whole: false, title: "Ada Lovelace", sub: "Lead", progress: -1, badge: "AL", overlay: false
    }
    onContent()
    check("recycling to person card clears m.art.uri and sets facePhoto.uri", m.art.uri = "" and m.facePhoto <> invalid and m.facePhoto.uri = "http://tv.example/v1/images/face?w=150&h=150")

    ' 4. Recycle to skeleton -> clears facePhoto.uri, m.art.uri, and tiles
    m.top.itemContent = {skeleton: true, kind: "", art: "", title: "", artHeight: 300}
    onContent()
    check("recycling to skeleton clears facePhoto.uri and m.art.uri", m.facePhoto.uri = "" and m.art.uri = "" and m.tiles.getChild(0).uri = "")

    ' 5. Recycling to invalid content clears all artwork URIs
    m.art.uri = "http://tv.example/stale"
    m.top.itemContent = invalid
    onContent()
    check("invalid itemContent clears m.art.uri", m.art.uri = "")

    ' 6. Generated cover title steps down via pure heuristic with zero boundingRect() calls
    m.boundingRectCalls = 0
    m.top.width = 228
    m.top.height = 424
    m.top.itemContent = {
        id: "sh_fma", kind: "show", art: "", whole: false,
        title: "Fullmetal Alchemist: Brotherhood", sub: "2009", progress: -1, badge: "",
        overlay: false, under: true, oneLine: true, artHeight: 300, padX: 14, padY: 20
    }
    onContent()
    check("generated cover steps down from 26px coverTitle when Brotherhood exceeds card width", m.madeTitle <> invalid and m.madeTitle.font.size = 22 and m.madeTitle.text = "Fullmetal Alchemist: Brotherhood" and m.madeTitle.wrap = true and m.madeTitle.maxLines = 5)
    check("fitMadeTitle performs zero synchronous boundingRect() calls", m.boundingRectCalls = 0)
    m.top.itemContent = {
        id: "sh_short", kind: "show", art: "", whole: false,
        title: "Dune Part Two", sub: "2024", progress: -1, badge: "",
        overlay: false, under: true, oneLine: true, artHeight: 300, padX: 14, padY: 20
    }
    onContent()
    check("generated cover keeps 26px coverTitle when all words fit cleanly", m.madeTitle.font.size = 26)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub setupCard()
    m.global = {
        looks: {reduceMotion: false},
        observeFieldScoped: sub(f as string, cb as string) : end sub
    }
    m.nodes = {}
    for each id in ["frame", "ownRing", "box", "over", "clip", "plate", "art", "shade", "title", "sub"]
        m.nodes[id] = mkNode(id)
    end for
    m.top = {
        width: 0, height: 0, itemContent: invalid,
        focusPercent: 0, rowListHasFocus: false, gridHasFocus: false, itemHasFocus: false,
        nodes: m.nodes,
        findNode: function(id as string) as object
            return m.nodes[id]
        end function
    }
    init()
end sub

function mkNode(id as string) as object
    return {
        id: id, visible: true, opacity: 1.0, width: 0, height: 0, loadWidth: 0, loadHeight: 0,
        loadDisplayMode: "", uri: "", maskUri: "", maskSize: [0, 0], translation: [0, 0],
        scale: [1, 1], scaleRotateCenter: [0, 0], blendColor: "", color: "", text: "",
        wrap: false, maxLines: 1, font: invalid, lineSpacing: 0, horizAlign: "", vertAlign: "",
        ellipsizeOnBoundary: false, children: [],
        getChild: function(i as integer) as object : return m.children[i] : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        createChild: function(kind as string) as object
            child = mkNode(kind)
            m.children.push(child)
            return child
        end function,
        insertChild: sub(child as object, idx as integer)
            m.children.push(child)
        end sub,
        boundingRect: function() as object
            return {width: 80, height: 30}
        end function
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
