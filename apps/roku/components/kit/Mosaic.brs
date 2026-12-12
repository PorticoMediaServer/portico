sub init()
    m.top.findNode("plate").blendColor = colours().raised
end sub

sub draw()
    size = m.top.size
    plate = m.top.findNode("plate")
    plate.width = size
    plate.height = size
    covers = m.top.covers
    if covers = invalid then covers = []
    tiles = m.top.findNode("tiles")
    half = int(size / 2)
    full = int(size)
    fourUp = (covers.count() >= 4)
    for i = 0 to 3
        tile = tiles.getChild(i)
        tile.width = size / 2
        tile.height = size / 2
        tile.translation = [(i mod 2) * size / 2, int(i / 2) * size / 2]
        tile.visible = fourUp
        if fourUp
            tile.loadWidth = half
            tile.loadHeight = half
            if tile.uri <> covers[i] then tile.uri = covers[i]
        else if tile.uri <> "" and (i > 0 or covers.count() = 0)
            tile.uri = ""
        end if
    end for
    if covers.count() > 0 and covers.count() < 4
        ' fewer than four: the first cover fills the square
        first = tiles.getChild(0)
        first.visible = true
        first.width = size
        first.height = size
        first.loadWidth = full
        first.loadHeight = full
        if first.uri <> covers[0] then first.uri = covers[0]
    end if
end sub
