' Mosaic texture-memory and URI cleanup tests (components/kit/Mosaic.brs):
' - 4-cover mode sets loadWidth/loadHeight = int(size/2) on all 4 tiles
' - <4 cover mode sets loadWidth/loadHeight = int(size) on tile 0 and clears tiles 1..3
' - empty covers clears all 4 tiles

sub main()
    m.passed = 0
    m.failed = 0

    tiles = []
    for i = 0 to 3
        tiles.push({width: 0, height: 0, loadWidth: 0, loadHeight: 0, translation: [0, 0], visible: false, uri: ""})
    end for
    m.nodes = {
        plate: {width: 0, height: 0, blendColor: ""},
        tiles: {
            children: tiles,
            getChild: function(i as integer) as object : return m.children[i] : end function
        }
    }
    m.top = {
        size: 280, covers: [],
        nodes: m.nodes,
        findNode: function(id as string) as object : return m.nodes[id] : end function
    }
    init()

    m.top.covers = ["http://tv/1", "http://tv/2", "http://tv/3", "http://tv/4"]
    draw()
    check("4-tile mode sets loadWidth=140, loadHeight=140 and loads all 4 URIs", tiles[0].loadWidth = 140 and tiles[0].loadHeight = 140 and tiles[3].loadWidth = 140 and tiles[3].uri = "http://tv/4")

    m.top.covers = ["http://tv/only"]
    draw()
    check("1-cover mode sets tile 0 loadWidth=280, loadHeight=280 and clears tiles 1..3 URIs", tiles[0].loadWidth = 280 and tiles[0].loadHeight = 280 and tiles[0].uri = "http://tv/only" and tiles[1].uri = "" and tiles[2].uri = "" and tiles[3].uri = "")

    m.top.covers = []
    draw()
    check("empty covers clears all 4 tile URIs", tiles[0].uri = "" and tiles[1].uri = "" and tiles[2].uri = "" and tiles[3].uri = "")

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
