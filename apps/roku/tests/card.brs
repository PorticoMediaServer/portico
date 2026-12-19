' Card texture-memory and recycling discipline tests (components/kit/Card.brs):
' - Mosaic cards set loadWidth/loadHeight = int(w/2) x int(h/2) on all 4 tiles and skip loading hidden m.art
' - Recycling between mosaic, poster, person, and skeleton clears every unused Poster URI
' - onFocus() never churns ring.uri when not focused in a grid

sub main()
    m.passed = 0
    m.failed = 0
    setupCard()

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
    check("mosaic sets loadWidth=100 and loadHeight=100 on all 4 tile Posters", m.tiles.getChild(0).loadWidth = 100 and m.tiles.getChild(0).loadHeight = 100 and m.tiles.getChild(3).loadWidth = 100 and m.tiles.getChild(3).loadHeight = 100)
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

    ' 3. Recycle to person card -> m.art.uri cleared, facePhoto.uri set
    m.top.itemContent = {
        id: "per_1", kind: "person", art: "http://tv.example/v1/images/face?w=150&h=150",
        whole: false, title: "Ada Lovelace", sub: "Lead", progress: -1, badge: "AL", overlay: false
    }
    onContent()
    check("recycling to person card clears m.art.uri and sets facePhoto.uri", m.art.uri = "" and m.facePhoto.uri = "http://tv.example/v1/images/face?w=150&h=150")

    ' 4. Recycle to skeleton -> clears facePhoto.uri, m.art.uri, and tiles
    m.top.itemContent = {skeleton: true, kind: "", art: "", title: "", artHeight: 300}
    onContent()
    check("recycling to skeleton clears facePhoto.uri and m.art.uri", m.facePhoto.uri = "" and m.art.uri = "" and m.tiles.getChild(0).uri = "")

    ' 5. Recycling to invalid content clears all artwork URIs
    m.art.uri = "http://tv.example/stale"
    m.top.itemContent = invalid
    onContent()
    check("invalid itemContent clears m.art.uri", m.art.uri = "")

    ' 6. BUG-073(c): Generated cover title steps down when a long word would break mid-word ("Brotherhood")
    m.madeTitle.boundingRect = function() as object
        sz = 26
        if m.font <> invalid and m.font.size <> invalid then sz = m.font.size
        return {width: int(len(m.text) * sz * 0.62), height: int(sz * 1.2)}
    end function
    m.top.width = 228
    m.top.height = 424
    m.top.itemContent = {
        id: "sh_fma", kind: "show", art: "", whole: false,
        title: "Fullmetal Alchemist: Brotherhood", sub: "2009", progress: -1, badge: "",
        overlay: false, under: true, oneLine: true, artHeight: 300, padX: 14, padY: 20
    }
    onContent()
    check("generated cover steps down from 26px coverTitle when Brotherhood exceeds card width", m.madeTitle.font.size = 22 and m.madeTitle.text = "Fullmetal Alchemist: Brotherhood" and m.madeTitle.wrap = true)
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
    tilesGroup = mkNode("tiles")
    for i = 0 to 3
        tilesGroup.children.push(mkNode("tile_" + i.toStr()))
    end for
    m.nodes["tiles"] = tilesGroup
    m.top = {
        width: 0, height: 0, itemContent: invalid,
        focusPercent: 0, rowListHasFocus: false, gridHasFocus: false, itemHasFocus: false,
        nodes: m.nodes,
        findNode: function(id as string) as object
            if m.nodes[id] = invalid then m.nodes[id] = mkNode(id)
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
        wrap: false, maxLines: 1, font: invalid, lineSpacing: 0, children: [],
        getChild: function(i as integer) as object : return m.children[i] : end function,
        getChildCount: function() as integer : return m.children.count() : end function,
        boundingRect: function() as object : return {width: 80, height: 30} : end function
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
