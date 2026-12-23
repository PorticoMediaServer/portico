' The tabs, in today's order, and what each reads (the routes the other apps use):
' My List and Favorites are titles (GET /v1/items?inList / ?favorite): the films, shows and
' collections this app has pages for; Playlists, Collections and Saved views are the profile's
' lists (GET /v1/lists?kind=); History is GET /v1/history, newest first: films, episodes, songs and audiobooks.
function savedTabs() as object
    return [
        {id: "list", text: "My List", query: "inList=true", empty: "My List is empty", body: "Add a title to My List from its page and it waits for you here. Press * on any poster to add it without opening it."},
        {id: "favorites", text: "Favorites", query: "favorite=true", empty: "No favorites yet", body: "Mark anything as a favorite and it is kept here."},
        {id: "playlist", text: "Playlists", kind: "playlist", one: "playlist", many: "playlists", eyebrow: "Playlist", heading: "In playlist order", empty: "No playlists yet", body: "Make one from any title's Add to playlist."},
        {id: "collection", text: "Collections", kind: "collection", one: "collection", many: "collections", eyebrow: "Collection", heading: "In collection order", empty: "No collections yet", body: "Personal collections group titles across a library the way you like."},
        {id: "saved_view", text: "Saved views", kind: "saved_view", one: "saved view", many: "saved views", eyebrow: "Saved view", heading: "What it finds now", empty: "No saved views yet", body: "Saved views made from a library's filters on your phone or computer appear here."},
        {id: "history", text: "History", empty: "Nothing watched yet", body: "What you watch and listen to on this profile appears here."}
    ]
end function

sub init()
    c = colours()
    f = frames()
    m.tabs = savedTabs()
    m.tools = m.top.findNode("tools")
    m.box = m.top.findNode("box")
    m.content = m.top.findNode("content")
    m.gridState = m.top.findNode("gridState")
    m.page = m.top.findNode("page")
    m.confirm = m.top.findNode("confirm")
    heading = m.top.findNode("heading")
    setType(heading, "title", c.text)
    heading.translation = [f.gutter, f.browse.titleY]
    m.top.findNode("tabMark").color = c.accent
    m.tools.translation = [f.gutter, f.grid.toolsY]
    count = m.top.findNode("count")
    setType(count, "meta", c.textSecondary)
    ' what the tab shows starts a heading's height above the library's first card line, so a shape's
    ' heading or History's first day sits there; the window cuts anything scrolled above it
    m.contentTop = f.grid.cardsY - 46
    m.box.clippingRect = [-60, m.contentTop - 6, 1920, 1080 - m.contentTop + 6]
    m.gridState.translation = [f.gutter, f.grid.cardsY]
    m.gridState.width = f.state.width
    m.gridState.observeField("pressed", "reload")
    m.page.observeField("pressed", "onPagePressed")
    m.confirm.observeField("chosen", "onClearConfirmed")
    m.tab = 0
    m.tool = 0
    m.region = "content"  ' "tabs", "tools", "content" (a grid or History's rows), "page" or "state"
    m.sort = "added"
    m.filter = ""
    m.period = "all"     ' History's period chip (GET /v1/history?period=)
    m.listSort = "changed"     ' Playlists' and Collections' Sort and Show (source/Present.brs savedListsShown)
    m.listShow = "all"
    m.generation = 0
    m.keep = invalid     ' the place to come back to once the tab has been read again (placeNow)
    drawTabs()
    load()
    m.top.observeField("focusedChild", "paint")
end sub

' --- the tabs ---------------------------------------------------------------------------------

sub drawTabs()
    c = colours()
    tabs = m.top.findNode("tabs")
    x = frames().gutter + m.top.findNode("heading").boundingRect().width + 56
    m.tabX = []
    for each spec in m.tabs
        label = tabs.createChild("Label")
        label.text = spec.text
        label.translation = [x, frames().browse.titleY + 12]
        setType(label, "tab", c.textTertiary)
        m.tabX.push([x, label.boundingRect().width])
        x = x + label.boundingRect().width + 40
    end for
end sub

function tabSpec() as object
    return m.tabs[m.tab]
end function

' --- reading a tab ------------------------------------------------------------------------------

sub disposeSources()
    if m.sources <> invalid
        for each source in m.sources
            if source.grid <> invalid
                source.grid.unobserveField("itemFocused")
                source.grid.unobserveField("itemSelected")
                source.grid.content = invalid
                source.grid = invalid
            end if
        end for
    end if
end sub

sub onCleanup()
    stopHold()
    disposeSources()
    clearRows(m.content)
    m.content.removeChildrenIndex(m.content.getChildCount(), 0)
    m.sources = []
    m.rows = []
end sub

' Each tab reads from one or two sources; the next page of the first unfinished one is asked for as
' focus nears the end of what is shown. A source is {path, square, items, cursor, done, total} and,
' once drawn, its grid (or History's rows).
sub load()
    m.generation = m.generation + 1
    m.keep = invalid
    spec = tabSpec()
    ' what holds focus is about to go: the page keeps it on the tabs and toolbar, or it would be nowhere
    if pageHasFocus() then m.tools.setFocus(true)
    m.page.visible = false
    m.gridState.visible = false
    disposeSources()
    clearRows(m.content)
    m.content.removeChildrenIndex(m.content.getChildCount(), 0)
    m.content.translation = [0, 0]
    m.scroll = 0
    m.shown = false
    m.rows = []          ' History's rows laid out so far: {entry, y, height, day, dayY}
    m.row = 0
    m.litRow = -1        ' the row drawn in focus
    m.measure = invalid
    m.at = 0             ' which source's grid has focus
    m.asking = 0
    m.top.findNode("count").text = ""
    m.sources = []
    if spec.query <> invalid
        base = "/v1/items?" + spec.query + "&sort=" + m.sort + "&order=" + sortOrder(m.sort)
        if m.filter <> "" then base = base + "&" + filterParam(m.filter)
        m.sources.push({path: base + "&kind=movie,show,collection", square: false, name: "Movies and shows"})
        ' albums, artists and audiobooks are square, in a grid of their own under its own heading
        m.sources.push({path: base + "&kind=album,artist,audiobook", square: true, name: "Music and audiobooks"})
    else if spec.kind <> invalid
        if spec.kind = "saved_view"
            m.sources.push({path: "/v1/lists?kind=saved_view", square: false, wide: true, columns: 3, name: ""})     ' wide tiles (collections frame 17)
        else
            m.sources.push({path: "/v1/lists?kind=" + spec.kind, square: true, name: ""})     ' square mosaic tiles (collections frames 15 and 16)
        end if
    else
        m.sources.push({path: "/v1/history?period=" + m.period, square: false, name: ""})
    end if
    for each source in m.sources
        source.items = []
        source.cursor = invalid
        source.done = false
        source.total = 0
        source.grid = invalid
        if source.columns = invalid then source.columns = 7
        if source.wide = invalid then source.wide = false
        source.read = []     ' a list tab's lists as the server sent them, before Sort and Show
    end for
    drawTools()
    ' the two shapes are read together at first, so a tab knows at once whether it has both
    for i = 0 to m.sources.count() - 1
        ask(i)
    end for
end sub

' The tab read again, back at the same title: returning from a page opened here, a change made from a
' title's menu, Try again.
sub reload()
    keep = placeNow()
    load()
    m.keep = keep
end sub

' The card or row in focus: which grid, whose title and its place there. While nothing is drawn, the
' place still being looked for.
function placeNow() as dynamic
    if not m.shown then return m.keep
    if tabSpec().id = "history"
        if m.rows.count() = 0 then return m.keep
        return {at: 0, id: m.rows[m.row].entry.id, index: m.row}
    end if
    source = m.sources[m.at]
    if source = invalid or source.grid = invalid then return m.keep
    index = source.grid.itemFocused
    if index < 0 or index >= source.items.count() then index = 0
    return {at: m.at, id: source.items[index].id, index: index}
end function

function placeOf(source as object, id as string) as integer
    for i = 0 to source.items.count() - 1
        if source.items[i].id = id then return i
    end for
    return -1
end function

' Where a source just read again starts: the title it was at, or, when that has gone, the one that
' took its place.
function keptPlace(source as object) as integer
    at = placeOf(source, m.keep.id)
    if at < 0 then at = m.keep.index
    if at >= source.items.count() then at = source.items.count() - 1
    return at
end function

' Whether the place to come back to is past what has been read of this source.
function keptIsFurther(at as integer) as boolean
    if m.keep = invalid or m.keep.at <> at or m.sources[at].done then return false
    return m.sources[at].items.count() <= m.keep.index and placeOf(m.sources[at], m.keep.id) < 0
end function

function sortOrder(sort as string) as string
    if sort = "title" then return "asc"
    return "desc"
end function

function filterParam(id as string) as string
    params = {unplayed: "watched=false", inProgress: "inProgress=true", watched: "watched=true", favorites: "favorite=true"}
    return params[id]
end function

sub ask(at as integer)
    source = m.sources[at]
    m.asking = m.asking + 1
    limit = "100"
    if m.keep <> invalid then limit = "200"      ' on the way back to a place further down
    path = source.path + "&limit=" + limit + "&total=true"
    if source.cursor <> invalid then path = path + "&cursor=" + source.cursor.encodeUriComponent()
    api("GET", path, invalid, "onPage", {generation: m.generation, at: at})
end sub

sub onPage(event as object)
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    if ctx.generation <> m.generation then return
    m.asking = m.asking - 1
    source = m.sources[ctx.at]
    if not result.ok
        if not m.shown then tabSays("error", "Couldn't load " + lcase(tabSpec().text), whyFailed(result), "Try again")
        return
    end if
    fresh = result.data.items
    if tabSpec().query <> invalid then fresh = withoutReading(fresh)
    if tabSpec().id = "history" then fresh = playedHere(fresh)
    source.cursor = result.data.nextCursor
    source.done = (source.cursor = invalid or source.cursor = "")
    if result.data.total <> invalid then source.total = result.data.total else source.total = source.items.count() + fresh.count()
    if tabSpec().kind = "playlist" or tabSpec().kind = "collection"
        ' Sort and Show over everything read so far: the tiles are drawn again in that order
        source.read.append(fresh)
        source.items = savedListsShown(source.read, m.listSort, m.listShow)
        if m.listShow <> "all" then source.total = source.items.count()
        if source.grid <> invalid then source.grid.content = createObject("roSGNode", "ContentNode")
    else
        source.items.append(fresh)
    end if
    if not m.shown and keptIsFurther(ctx.at) then ask(ctx.at)
    if m.asking > 0 and not m.shown then return      ' the tab is drawn once its first answers are in
    if tabSpec().id = "history" then showHistory() else showGrids()
end sub

' History's films, episodes, songs and audiobooks: what OK can play again here (the scene plays a
' song or an audiobook in the audio player).
function playedHere(entries as object) as object
    kept = []
    for each entry in entries
        kind = ""
        if entry.item <> invalid then kind = entry.item.kind
        if kind = "movie" or kind = "episode" or kind = "track" or kind = "audiobook" then kept.push(entry)
    end for
    return kept
end function

' The next page is asked for when focus comes near the end of what is shown.
sub askMore(nearEnd as boolean)
    if m.asking > 0 or not nearEnd then return
    for i = 0 to m.sources.count() - 1
        if not m.sources[i].done
            ask(i)
            return
        end if
    end for
end sub

' --- the grids: titles (posters, then squares under their own heading), or the lists' tiles -------

sub showGrids()
    c = colours()
    f = frames()
    k = metrics()
    spec = tabSpec()
    total = 0
    shapes = 0
    for each source in m.sources
        total = total + source.total
        if source.items.count() > 0 then shapes = shapes + 1
    end for
    count = m.top.findNode("count")
    if spec.kind <> invalid then count.text = countText(total, spec.one, spec.many) else count.text = countText(total, "title", "titles")
    if total = 0
        if m.filter <> ""
            tabSays("empty", "Nothing here", "No titles match. Switch the filter off to see more.", "")
        else if spec.kind <> invalid and m.listShow <> "all" and spec.kind <> "saved_view"
            tabSays("empty", "Nothing here", "None of the " + spec.many + " match. Set Show to All " + spec.many + " to see them.", "")
        else
            emptyTab()
        end if
        return
    end if
    ' each shape is one grid as tall as its rows; the window scrolls, not the grid. With two shapes
    ' each grid has its heading a shelf's heading gap above its cards, the first at the window's top
    gap = shelfMetrics("gridPoster").headingGap
    y = f.grid.cardsY
    if shapes > 1 then y = m.contentTop + gap
    for each source in m.sources
        if source.items.count() > 0
            if source.grid = invalid then makeGrid(source, shapes > 1)
            drawn = source.grid.content.getChildCount()
            batch = []
            for i = drawn to source.items.count() - 1
                node = createObject("roSGNode", "ContentNode")
                node.addFields(cardOf(source.items[i], source.square))
                batch.push(node)
            end for
            if batch.count() > 0 then source.grid.content.appendChildren(batch)
            if shapes > 1
                if y > m.contentTop + gap then y = y + gap
                source.heading.text = source.name + "   " + source.total.toStr()
                source.heading.translation = [f.gutter, y - gap]
            end if
            rows = int((source.items.count() + source.columns - 1) / source.columns)
            source.grid.numRows = rows
            if source.wide
                source.grid.translation = [f.gutter, y - k.cardPad]
            else
                source.grid.translation = [f.gutter - 14, y - 20]
            end if
            source.pitch = source.grid.itemSize[1] + source.grid.itemSpacing[1]
            y = y + rows * source.pitch + f.saved.rowGap
        end if
    end for
    if not m.shown
        m.shown = true
        m.at = firstGrid()
        at = 0
        if m.keep <> invalid and m.sources[m.keep.at].grid <> invalid
            m.at = m.keep.at
            at = keptPlace(m.sources[m.at])
        end if
        m.keep = invalid
        m.sources[m.at].grid.jumpToItem = at
        placeFocusedRow(m.sources[m.at], int(at / m.sources[m.at].columns))
        if m.region <> "tabs" and m.region <> "tools" then m.region = "content"
        focusIfOurs()
    end if
end sub

sub makeGrid(source as object, headed as boolean)
    c = colours()
    k = metrics()
    if headed
        source.heading = m.content.createChild("Label")
        setType(source.heading, "rowHeading", c.text)
    end if
    grid = m.content.createChild("MarkupGrid")
    grid.itemComponentName = "Card"
    grid.numColumns = source.columns
    grid.drawFocusFeedback = false
    grid.vertFocusAnimationStyle = "floatingFocus"
    ' a square's cell: art as wide as the poster's (a 2:3 poster is 1.5 times as tall) over the same words
    card = shelfMetrics("gridPoster").card
    if source.square then card = [card[0], card[1] - card[0] * 1.5 + card[0]]
    grid.itemSize = [card[0] + 28, card[1] + 40]
    gapX = k.cardGap - 28
    if gapX < 0 then gapX = 0
    grid.itemSpacing = [gapX, 2]
    if source.wide
        ' saved views: three wide tiles across (collections frame 17)
        v = frames().savedView
        grid.itemComponentName = "ViewTile"
        grid.itemSize = [v.width, v.height + k.cardPad * 2]
        grid.itemSpacing = [v.gap, 10]
    end if
    grid.content = createObject("roSGNode", "ContentNode")
    grid.observeField("itemFocused", "onCardFocused")
    grid.observeField("itemSelected", "onCardSelected")
    source.grid = grid
end sub

function firstGrid() as integer
    for i = 0 to m.sources.count() - 1
        if m.sources[i].grid <> invalid then return i
    end for
    return 0
end function

function cardOf(entry as object, square as boolean) as object
    spec = tabSpec()
    if spec.kind = "saved_view"
        ' a saved view's wide tile: its library, what it asks for in words, its first four covers and
        ' how many titles it finds now (ViewTile)
        v = frames().savedView
        covers = []
        if entry.covers <> invalid
            for each cover in entry.covers
                picture = pick(cover, ["poster", "cover", "thumb"])
                if picture <> "" and covers.count() < 4 then covers.push(imageUrl(picture, v.cover, int(v.cover * 1.5)))
            end for
        end if
        library = ""
        if entry.library <> invalid and m.global.libraryNames[entry.library] <> invalid then library = m.global.libraryNames[entry.library]
        words = ""
        if entry.query <> invalid then words = savedViewWords(entry.query)
        found = countText(entry.count, "title", "titles") + " right now"
        return {id: entry.id, kind: "savedList", title: entry.name, library: library, words: words, covers: covers, found: found}
    end if
    if spec.kind <> invalid
        ' a list's tile: a mosaic of its first four covers (one cover when it holds fewer), its name,
        ' how many it holds and when it last changed, or who can see a collection
        side = shelfMetrics("gridPoster").card[0]
        art = ""
        tiles = []
        if entry.covers <> invalid
            for each cover in entry.covers
                picture = pick(cover, ["poster", "cover", "thumb"])
                if picture <> "" and tiles.count() < 4 then tiles.push(imageUrl(picture, 100, 100))
                if art = "" then art = picture
            end for
        end if
        line = countText(entry.count, "item", "items")
        if entry.owner <> invalid and entry.role <> "owner"
            line = line + "   Shared by " + entry.owner.name
        else if spec.kind = "collection" and entry.everyone = true
            line = line + "   Visible to everyone"
        else if spec.kind = "collection"
            line = line + "   Only you"
        else if entry.updatedAt <> invalid
            line = line + "   " + dayName(entry.updatedAt)
        end if
        card = {id: entry.id, kind: "savedList", art: imageUrl(art, side, side), whole: false, title: entry.name, sub: line, progress: -1, badge: "", overlay: false, under: true, oneLine: true, artHeight: side, padX: 14, padY: 20}
        if tiles.count() = 4 then card.tiles = tiles
        return card
    end if
    card = gridCard(entry)
    card.padX = 14
    card.padY = 20
    if square then card.artHeight = shelfMetrics("gridPoster").card[0]
    if entry.state <> invalid then card.played = (entry.state.watched = true)
    card.art = imageUrl(card.art, 200, card.artHeight)
    return card
end function

sub onCardFocused(event as object)
    grid = event.getRoSGNode()
    source = m.sources[m.at]
    if not grid.isSameNode(source.grid) then return
    if m.menuWaits = true and not listMoving(grid)
        m.menuWaits = false
        if grid.isInFocusChain() then openMenu()
    end if
    at = event.getData()
    placeFocusedRow(source, int(at / source.columns))
    askMore(at >= source.items.count() - 21)
end sub

' The window moves only to keep the row in focus clear of the screen's foot and the toolbar.
sub placeFocusedRow(source as object, row as integer)
    f = frames()
    padY = 20
    if source.wide then padY = metrics().cardPad
    top = source.grid.translation[1] + padY + row * source.pitch
    bottom = top + source.pitch
    if bottom - m.scroll > 1080 - f.saved.bottom then m.scroll = bottom - (1080 - f.saved.bottom)
    if top - m.scroll < f.grid.cardsY then m.scroll = top - f.grid.cardsY
    if m.scroll < 0 then m.scroll = 0
    m.content.translation = [0, -m.scroll]
end sub

sub onCardSelected(event as object)
    entry = m.sources[m.at].items[event.getData()]
    spec = tabSpec()
    if spec.kind = invalid
        m.top.open = {item: entry, play: false}
        return
    end if
    ' a saved view the library's toolbar can hold opens as the library's own grid (collections frame 21)
    if spec.kind = "saved_view" and savedViewOnToolbar(entry.query)
        m.top.open = {item: {kind: "savedView", id: entry.id, title: entry.name, library: entry.library, query: entry.query}, play: false}
        return
    end if
    ' a list opens as a page of its titles (GroupScreen); any other saved view is read with its own query
    path = "/v1/items?list=" + entry.id
    if spec.kind = "saved_view" then path = "/v1/items?library=" + entry.library + "&" + entry.query
    about = ""
    if entry.description <> invalid then about = entry.description
    m.top.open = {item: {kind: "savedList", listKind: spec.kind, id: entry.id, title: entry.name, eyebrow: spec.eyebrow, heading: spec.heading, path: path, summary: about, counts: {children: entry.count}, images: {}}, play: false}
end sub

' Down from a shape's last row goes to the next shape in the same column; Up from its first row
' goes back to the one above, then to the toolbar.
function moveBetweenGrids(key as string) as boolean
    target = m.at
    if key = "down" then target = target + 1 else target = target - 1
    if target < 0 or target >= m.sources.count() then return false
    if m.sources[target].grid = invalid then return false
    column = m.sources[m.at].grid.itemFocused mod m.sources[m.at].columns
    m.at = target
    items = m.sources[m.at].items.count()
    at = column
    columns = m.sources[m.at].columns
    if key = "up" then at = int((items - 1) / columns) * columns + column
    if at >= items then at = items - 1
    m.sources[m.at].grid.jumpToItem = at
    focusRegion()
    placeFocusedRow(m.sources[m.at], int(at / columns))
    return true
end function

' --- History: rows grouped by day ----------------------------------------------------------------

sub showHistory()
    source = m.sources[0]
    if source.items.count() = 0
        emptyTab()
        return
    end if
    if not m.shown
        m.y = m.contentTop
        m.lastDay = ""
        m.shown = true
        if m.keep <> invalid then m.row = keptPlace(source)
        m.keep = invalid
        if m.region <> "tabs" and m.region <> "tools" then m.region = "content"
        placeHistory()
        focusIfOurs()
    else
        paint()
    end if
end sub

' Where each row goes, down to `last`: a row is as tall as its words, so its place needs those above
' it. One row out of sight measures them; only the rows near focus are drawn.
sub layRows(last as integer)
    f = frames()
    items = m.sources[0].items
    if m.measure = invalid
        m.measure = m.content.createChild("ListRow")
        m.measure.rowWidth = f.rightEdge - f.gutter
        m.measure.visible = false
        m.dayLabel = m.content.createChild("Label")
        setType(m.dayLabel, "groupLabel", colours().textSecondary)
        m.dayLabel.text = "Ag"
        m.dayLabel.visible = false
        m.dayHeight = m.dayLabel.boundingRect().height
    end if
    for i = m.rows.count() to last
        entry = items[i]
        row = {entry: entry, day: "", dayY: 0}
        day = dayName(entry.playedAt)
        if day <> m.lastDay
            if m.lastDay <> "" then m.y = m.y + f.saved.rowGap - f.saved.headingGap
            row.day = day
            row.dayY = m.y
            m.y = m.y + m.dayHeight + f.saved.headingGap
            m.lastDay = day
        end if
        model = historyRow(entry)
        if model.art <> "" then model.art = "pkg:/images/disc.png"      ' its room, without reading the picture
        m.measure.model = model
        row.y = m.y
        row.height = m.measure.rowHeight
        m.rows.push(row)
        m.y = m.y + row.height
    end for
end sub

' A row for the window (kit/RowWindow.brs), with the day's name that may stand over it.
function newRow(holder as object) as object
    node = holder.createChild("Group")
    label = node.createChild("Label")
    setType(label, "groupLabel", colours().textSecondary)
    row = node.createChild("ListRow")
    row.rowWidth = frames().rightEdge - frames().gutter
    return node
end function

sub fillRow(node as object, at as integer)
    row = m.rows[at]
    node.translation = [frames().gutter, row.y]
    label = node.getChild(0)
    label.text = row.day
    label.translation = [0, row.dayY - row.y]
    node.getChild(1).on = false
    node.getChild(1).model = historyRow(row.entry)
end sub

' One played thing: its picture, its title and line, then what is left and the time of day.
function historyRow(entry as object) as object
    item = entry.item
    title = entry.title
    line = ""
    if entry.subtitle <> invalid then line = entry.subtitle
    art = ""
    remaining = "Played"
    progress = -1
    if item <> invalid
        progress = progressOf(item)
        if item.kind = "episode"
            if item.rootTitle <> invalid then title = item.rootTitle
            line = (episodeCode(item) + "   " + item.title).trim()
        else if item.year <> invalid and line = ""
            line = item.year.toStr()
        end if
        art = imageUrl(pick(item.images, ["still", "thumb", "backdrop", "poster", "cover"]), 156, 88)
        if timeLeftText(item) <> "" then remaining = timeLeftText(item)
    end if
    return {label: title, help: line, scope: "", value: remaining + "      " + clockText(entry.playedAt), control: "", switchOn: false, icon: "", art: art, progress: progress, danger: false}
end function

' "Today", "Yesterday", a weekday within the week, then the date.
function dayName(iso as string) as string
    when = createObject("roDateTime")
    when.fromISO8601String(iso)
    when.toLocalTime()
    now = createObject("roDateTime")
    now.toLocalTime()
    days = int(now.asSeconds() / 86400) - int(when.asSeconds() / 86400)
    if days = 0 then return "Today"
    if days = 1 then return "Yesterday"
    if days < 7 then return when.getWeekday()
    return dateText(iso)
end function

' "3:12 PM", in the TV's own time zone.
function clockText(iso as string) as string
    when = createObject("roDateTime")
    when.fromISO8601String(iso)
    when.toLocalTime()
    h = when.getHours()
    half = "AM"
    if h >= 12 then half = "PM"
    h = h mod 12
    if h = 0 then h = 12
    mins = when.getMinutes().toStr()
    if len(mins) = 1 then mins = "0" + mins
    return h.toStr() + ":" + mins + " " + half
end function

sub placeHistory()
    f = frames()
    last = m.row + 12
    if last > m.sources[0].items.count() - 1 then last = m.sources[0].items.count() - 1
    if last < 0 then return
    layRows(last)
    showRowsNear(m.content, m.row, m.rows.count())
    y = m.rows[m.row].y
    bottom = y + m.rows[m.row].height
    if bottom - m.scroll > 1080 - f.saved.bottom then m.scroll = bottom - (1080 - f.saved.bottom)
    if y - m.scroll < f.grid.cardsY then m.scroll = y - f.grid.cardsY
    if m.row = 0 or m.scroll < 0 then m.scroll = 0
    m.content.translation = [0, -m.scroll]
end sub

' --- empty, and failed --------------------------------------------------------------------------

' An empty tab says what goes here and offers one action, which has focus (tv-more frame 5).
sub emptyTab()
    spec = tabSpec()
    m.page.icon = "bookmark"
    m.page.title = spec.empty
    m.page.body = spec.body
    m.page.buttons = [{id: "home", text: "Browse Home", icon: "home"}]
    m.page.visible = true
    m.shown = true
    ' nothing to sort or filter: no toolbar (frame 5), so Up from the state reaches the tabs
    m.tools.removeChildrenIndex(m.tools.getChildCount(), 0)
    m.toolSpecs = []
    m.top.findNode("count").text = ""
    if m.region <> "tabs" then m.region = "page"
    focusIfOurs()
end sub

sub onPagePressed()
    m.top.goHome = true
end sub

' The tab's own part could not load, or a filter leaves nothing: one row in its place (rule 9).
sub tabSays(kind as string, title as string, reason as string, action as string)
    m.gridState.kind = kind
    m.gridState.title = title
    m.gridState.reason = reason
    m.gridState.action = action
    m.gridState.visible = true
    m.shown = true
    if m.region <> "tabs" and m.region <> "tools"
        if action <> "" then m.region = "state" else m.region = "tools"
    end if
    focusIfOurs()
end sub

' --- the toolbar ---------------------------------------------------------------------------------

' My List and Favorites: Sort, then one quick filter at a time; History: Clear history. The list
' tabs have no toolbar (the server reads lists in one order, with no filters).
sub drawTools()
    c = colours()
    f = frames()
    m.tools.removeChildrenIndex(m.tools.getChildCount(), 0)
    spec = tabSpec()
    m.toolSpecs = []
    if spec.query <> invalid
        m.toolSpecs.push({id: "sort", text: sortName(m.sort)})
        m.toolSpecs.push({id: "unplayed", text: "Unplayed"})
        m.toolSpecs.push({id: "inProgress", text: "In progress"})
        m.toolSpecs.push({id: "watched", text: "Watched"})
        if spec.id = "list" then m.toolSpecs.push({id: "favorites", text: "Favorites"})
    else if spec.kind = "playlist" or spec.kind = "collection"
        sorts = {changed: "Last changed", name: "Name"}
        shows = {all: "All " + spec.many, mine: "Mine", shared: "Shared with me"}
        m.toolSpecs.push({id: "listSort", text: sorts[m.listSort]})
        m.toolSpecs.push({id: "listShow", text: shows[m.listShow]})
    else if spec.id = "history"
        ' the period chips (tv-more frame 4), then Clear history…
        for each chip in [["24h", "Today"], ["7d", "This week"], ["30d", "30 days"], ["90d", "90 days"], ["all", "All time"]]
            m.toolSpecs.push({id: "period", period: chip[0], text: chip[1]})
        end for
        m.toolSpecs.push({id: "clear", text: "Clear history…", gapBefore: true})
    end if
    m.toolNodes = []
    x = 0
    for i = 0 to m.toolSpecs.count() - 1
        b = m.tools.createChild("Button")
        if m.toolSpecs[i].gapBefore = true
            rule = m.tools.createChild("Rectangle")
            rule.color = c.line
            rule.width = 2
            rule.height = 40
            rule.translation = [x, 16]
            x = x + 20
        end if
        on = (m.filter = m.toolSpecs[i].id) or (m.toolSpecs[i].period <> invalid and m.toolSpecs[i].period = m.period)
        if on then b.icon = "check"
        b.switchedOn = on
        b.text = m.toolSpecs[i].text
        b.translation = [x, 0]
        m.toolNodes.push(b)
        x = x + b.buttonWidth + 18
        if i = 0 and spec.query <> invalid
            rule = m.tools.createChild("Rectangle")
            rule.color = c.line
            rule.width = 2
            rule.height = 40
            rule.translation = [x, 16]
            x = x + 20
        end if
    end for
    if m.tool >= m.toolSpecs.count() then m.tool = 0
    ' the count is on the line under the toolbar, or on the toolbar's own line when there is none
    if m.toolSpecs.count() = 0 then m.top.findNode("count").translation = [f.gutter, f.grid.toolsY] else m.top.findNode("count").translation = [f.gutter, f.grid.countY]
end sub

sub pressTool()
    spec = m.toolSpecs[m.tool]
    if spec.id = "sort"
        rows = []
        for each id in ["added", "title", "year", "duration"]
            rows.push({id: id, text: sortName(id), current: (id = m.sort)})
        end for
        m.top.menu = {eyebrow: tabSpec().text, title: "Sort by", status: "", rows: rows}
    else if spec.id = "period"
        m.period = spec.period
        load()
    else if spec.id = "listSort"
        rows = [{id: "lists:sort:changed", text: "Last changed", current: (m.listSort = "changed")}, {id: "lists:sort:name", text: "Name", current: (m.listSort = "name")}]
        m.top.menu = {eyebrow: tabSpec().text, title: "Sort by", status: "", rows: rows}
    else if spec.id = "listShow"
        many = tabSpec().many
        rows = [{id: "lists:show:all", text: "All " + many, current: (m.listShow = "all")}, {id: "lists:show:mine", text: "Mine", current: (m.listShow = "mine")}, {id: "lists:show:shared", text: "Shared with me", current: (m.listShow = "shared")}]
        m.top.menu = {eyebrow: tabSpec().text, title: "Show", status: "", rows: rows}
    else if spec.id = "clear"
        m.confirm.model = {title: "Clear your viewing history?", body: "Everything this profile has watched or listened to is removed from History. Watched marks and resume points stay.", verb: "Clear history"}
    else
        ' one quick filter at a time; pressing the one that is on switches it off
        if m.filter = spec.id then m.filter = "" else m.filter = spec.id
        load()
    end if
end sub

sub onClearConfirmed()
    m.top.setFocus(true)
    if m.confirm.chosen = "confirm" then api("DELETE", "/v1/history", invalid, "onCleared")
    focusRegion()
end sub

sub onCleared(event as object)
    if event.getData().ok then load()
end sub

' --- focus ---------------------------------------------------------------------------------------

' The region keeps its name while its content is still on the way; the page holds focus meanwhile.
sub focusRegion()
    if m.region = "tools" and m.toolSpecs.count() = 0 then m.region = "tabs"
    if m.region = "content" and m.shown and tabSpec().id <> "history" and m.sources[m.at].grid <> invalid
        m.sources[m.at].grid.setFocus(true)
    else if m.region = "page" and m.page.visible
        m.page.active = true
    else if m.region = "state" and m.gridState.visible
        m.gridState.active = true
    else
        ' the tabs and toolbar (and a tab still on its way) hold focus as one group: focusing the page
        ' itself left a button below holding it, so Left and Right never reached the tabs
        m.tools.setFocus(true)
    end if
    paint()
end sub

' After an answer: where focus belongs has changed, but only a page that has focus takes it there
' (kit/PageFocus.brs). Otherwise m.region keeps it for the next onActive.
sub focusIfOurs()
    if pageHasFocus() then focusRegion() else paint()
end sub

sub onActive()
    if not m.top.active then return
    if m.top.covered = true
        ' back from a page opened here: the tab is read again (a title removed from a list, a list's
        ' order changed), with focus kept on the same title
        m.top.covered = false      ' so the next page opened from here sets it again
        reload()
    end if
    focusRegion()
end sub

sub onToTop()
    m.region = "content"
    load()
end sub

sub paint()
    c = colours()
    has = m.top.isInFocusChain()
    tabs = m.top.findNode("tabs")
    for i = 0 to tabs.getChildCount() - 1
        if i = m.tab then tabs.getChild(i).color = c.text else tabs.getChild(i).color = c.textTertiary
    end for
    y = frames().browse.titleY
    mark = m.top.findNode("tabMark")
    mark.translation = [m.tabX[m.tab][0], y + 52]
    mark.width = m.tabX[m.tab][1]
    ring = m.top.findNode("tabRing")
    ring.visible = (has and m.region = "tabs")
    out = metrics().focusSpread + 6
    ring.translation = [m.tabX[m.tab][0] - 18 - out, y + 2 - out]
    ring.width = m.tabX[m.tab][1] + 36 + out * 2
    ring.height = 56 + out * 2
    for i = 0 to m.toolNodes.count() - 1
        m.toolNodes[i].on = (has and m.region = "tools" and i = m.tool)
    end for
    inRows = (has and m.region = "content" and tabSpec().id = "history")
    if inRows and m.shown then placeHistory()
    ' only the row focus left and the one it is on change
    at = -1
    if inRows then at = m.row
    for each i in [m.litRow, at]
        node = rowNode(i)
        if node <> invalid then node.getChild(1).on = (i = at)
    end for
    m.litRow = at
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    history = (m.region = "content" and tabSpec().id = "history" and m.rows.count() > 0)
    holdKey(key, press and history and (key = "up" or key = "down"))
    if not press then return false
    m.menuWaits = false
    if key = "back" then return backToTop()
    if key = "options" and m.region = "content"
        ' a grid still scrolling opens its menu once it has stopped on the title
        if not history and m.sources[m.at] <> invalid and m.sources[m.at].grid <> invalid and listMoving(m.sources[m.at].grid) then m.menuWaits = true else openMenu()
        return true
    end if
    if history
        if key = "OK"
            entry = m.rows[m.row].entry
            if entry.item <> invalid then m.top.open = {item: entry.item, play: true}
            return true
        end if
        return pressKey(key)
    end if
    if m.region = "content" and (key = "up" or key = "down")
        if moveBetweenGrids(key) then return true
    end if
    if m.region = "content" or m.region = "page" or m.region = "state"
        if key = "up"
            m.region = "tools"
            focusRegion()
            return true
        end if
        return false          ' Left from the first column: the rail
    end if
    if m.region = "tools"
        if key = "right"
            if m.tool < m.toolSpecs.count() - 1 then m.tool = m.tool + 1
        else if key = "left"
            if m.tool = 0 then return false
            m.tool = m.tool - 1
        else if key = "up"
            m.region = "tabs"
        else if key = "down"
            m.region = contentRegion()
        else if key = "OK"
            pressTool()
            return true
        else
            return false
        end if
        focusRegion()
        return true
    end if
    ' the tabs: moving along them changes the page as focus lands
    if key = "right" and m.tab < m.tabs.count() - 1
        m.tab = m.tab + 1
        m.filter = ""
        load()
    else if key = "left"
        if m.tab = 0 then return false
        m.tab = m.tab - 1
        m.filter = ""
        load()
    else if key = "down"
        m.region = "tools"
        if m.toolSpecs.count() = 0 then m.region = contentRegion()
    else if key <> "up" and key <> "right"
        return false
    end if
    focusRegion()
    return true
end function

' Up and Down through History's rows; the next page is asked for eight rows before the end.
function pressKey(key as string) as boolean
    if key = "down" and m.row < m.sources[0].items.count() - 1
        m.row = m.row + 1
        askMore(m.row >= m.sources[0].items.count() - 8)
    else if key = "up" and m.row > 0
        m.row = m.row - 1
    else if key = "up"
        m.region = "tools"
        focusRegion()
        return true
    else
        return false
    end if
    paint()
    return true
end function

' Back goes to the top of the page (the first tab, its first title), and from there to Home. With no
' titles on the first tab there is no top to go to: a quick filter that leaves nothing is switched off
' first, and otherwise (empty, failed, or still on its way) Back goes Home.
function backToTop() as boolean
    nothing = (not m.shown or m.page.visible or m.gridState.visible)
    atTop = false
    ' only the first tab has a top to reach, and it always draws grids; History's rows have none
    if m.tab = 0 and not nothing and m.region = "content" and m.at = firstGrid() then atTop = (m.sources[m.at].grid.itemFocused <= 0)
    if m.tab = 0 and nothing and m.filter <> ""
        m.filter = ""
        m.region = "content"
        load()
        focusRegion()
    else if m.tab = 0 and (nothing or atTop)
        m.top.goHome = true
    else if m.tab <> 0
        m.tab = 0
        m.filter = ""
        m.region = "content"
        load()
        focusRegion()
    else
        m.region = "content"
        load()
        focusRegion()
    end if
    return true
end function

' Where Down from the toolbar goes: what the tab shows.
function contentRegion() as string
    if m.page.visible then return "page"
    if m.gridState.visible and m.gridState.action <> "" then return "state"
    if m.gridState.visible then return m.region
    return "content"
end function

' --- * on a title ----------------------------------------------------------------------------------

sub openMenu()
    item = invalid
    if tabSpec().id = "history"
        if m.rows.count() > 0 then item = m.rows[m.row].entry.item
    else if tabSpec().kind = invalid and m.shown and m.sources[m.at].grid <> invalid
        item = m.sources[m.at].items[m.sources[m.at].grid.itemFocused]
    end if
    if item = invalid then return
    m.top.menu = cardMenu(item, [], [])
end sub

' A menu's choice: the card menu's own rows are done by kit/CardMenu.brs, the rest are Sort's.
sub onChosen(event as object)
    if not cardMenuChosen(event.getData()) then onMenuChosen(event)
end sub

' A change can take the title out of the tab (Remove from My List): the tab is read again with
' focus at the same place, so it falls to the neighbour.
sub cardMenuChanged(item as object)
    reload()
end sub

' The Sort menu's choice.
sub onMenuChosen(event as object)
    which = event.getData()
    if left(which, 11) = "lists:sort:"
        m.listSort = mid(which, 12)
    else if left(which, 11) = "lists:show:"
        m.listShow = mid(which, 12)
    else
        m.sort = which
    end if
    load()
end sub
