sub init()
    c = colours()
    f = frames()
    l = f.list
    m.l = l
    m.cover = m.top.findNode("cover")
    m.cover.translation = [f.gutter, l.coverY]
    m.cover.size = l.cover
    m.eyebrow = m.top.findNode("eyebrow")
    setType(m.eyebrow, "eyebrow", c.accentStrong)
    m.eyebrow.translation = [l.wordsX, l.eyebrowY]
    m.name = m.top.findNode("name")
    setType(m.name, "pageTitle", c.text)
    m.name.width = f.rightEdge - l.wordsX
    m.name.translation = [l.wordsX, l.nameY]
    m.strong = m.top.findNode("factsStrong")
    setType(m.strong, "metaStrong", c.text)
    m.facts = m.top.findNode("facts")
    setType(m.facts, "meta", c.textSecondary)
    m.actions = m.top.findNode("actions")
    m.actions.translation = [l.wordsX - 8, l.actionsY]
    m.actions.observeField("pressed", "onAction")
    m.window = m.top.findNode("window")
    m.window.clippingRect = [0, l.rowsY - 10, 1920, l.hintY - 40 - l.rowsY]
    m.rows = m.top.findNode("rows")
    m.plate = m.top.findNode("rowPlate")
    m.plate.blendColor = c.raisedBright
    m.ring = m.top.findNode("rowRing")
    hint = m.top.findNode("hint")
    hint.translation = [f.gutter, l.hintY]
    m.state = m.top.findNode("state")
    m.state.observeField("pressed", "load")
    m.undo = m.top.findNode("undo")
    m.undo.observeField("pressed", "onUndo")
    m.undo.observeField("gone", "onNoteGone")
    m.removed = invalid   ' what the last Remove took out, while its Undo is offered
    m.items = []          ' the titles read so far, from the top
    m.total = 0           ' how many the list has, as the server counts them
    m.cursor = ""         ' where the next page starts; "" once every title is here
    m.asking = false      ' titles are on their way
    m.seq = 0             ' the read of the titles that counts; answers to an earlier one are dropped
    m.focus = -1          ' -1 the buttons, otherwise a row
    m.list = invalid
    m.pins = invalid      ' the profile's pins ("kind:id"), once read; Pin is left out until then
    m.sort = ""           ' "" the list's own order, else a server sort ("title", "added")
    m.show = ""           ' "" every title, else a filter ("watched=false", "inProgress=true")
    m.top.observeField("focusedChild", "paint")
end sub

sub onItem()
    m.eyebrow.text = m.top.item.eyebrow
    m.name.text = m.top.item.title
    load()
end sub

' The list itself (its revision, maker and who sees it) and its titles in its order.
sub load()
    m.state.visible = false
    readList(false)
    readItems("open", {})
    readPins()
end sub

' The list's own facts and its revision, which every change to it must name. `again`: the page is
' already showing, and a failed read leaves it as it is.
sub readList(again as boolean)
    api("GET", "/v1/lists/" + m.top.item.id, invalid, "onList", {again: again})
end sub

' The titles from the top, as far down as the page already had them (a page at a time), and then
' what `purpose` says: "open" the page, "changed" by a move or a removal, or a title "restored".
sub readItems(purpose as string, ctx as object)
    m.seq = m.seq + 1
    m.asking = true
    m.fresh = []
    want = 1
    if purpose <> "open" then want = m.items.count()
    api("GET", itemsPath(), invalid, "onItems", {seq: m.seq, want: want, purpose: purpose, ctx: ctx})
end sub

sub onItems(event as object)
    result = event.getData()
    asked = event.getRoSGNode().ctx
    if asked.seq <> m.seq then return
    if not result.ok
        m.asking = false
        if asked.purpose = "open" then failed(result) else say(result.error.message)
        return
    end if
    m.fresh.append(result.data.items)
    cursor = ""
    if result.data.nextCursor <> invalid then cursor = result.data.nextCursor
    if m.fresh.count() < asked.want and cursor <> ""
        api("GET", itemsPath() + "&cursor=" + cursor.encodeUriComponent(), invalid, "onItems", asked)
        return
    end if
    m.asking = false
    m.items = m.fresh
    m.fresh = []
    tookPage(result, cursor)
    if asked.purpose = "changed"
        afterChange()
    else if asked.purpose = "restored"
        afterRestore(asked.ctx)
    else
        drawRows()
        drawWords()
        if pageHasFocus() and m.focus < 0 and not m.state.visible and not m.actions.isInFocusChain() then m.actions.active = true
    end if
end sub

sub tookPage(result as object, cursor as string)
    m.cursor = cursor
    m.total = m.items.count()
    if result.data.total <> invalid and result.data.total > m.total then m.total = result.data.total
end sub

' The next page, asked for as focus comes near the last title here.
sub askMore()
    if m.asking or m.cursor = "" or m.focus < m.items.count() - 20 then return
    m.asking = true
    api("GET", itemsPath() + "&cursor=" + m.cursor.encodeUriComponent(), invalid, "onMoreItems", {seq: m.seq})
end sub

sub onMoreItems(event as object)
    result = event.getData()
    if event.getRoSGNode().ctx.seq <> m.seq then return
    m.asking = false
    if not result.ok then return        ' asked for again as focus moves
    m.items.append(result.data.items)
    cursor = ""
    if result.data.nextCursor <> invalid then cursor = result.data.nextCursor
    tookPage(result, cursor)
    drawWords()
    paint()
end sub

' The list's titles in the order and with the filter chosen under More.
function itemsPath() as string
    path = "/v1/items?list=" + m.top.item.id + "&limit=200&total=true"
    if m.sort = "title" then path = path + "&sort=title&order=asc"
    if m.sort = "added" then path = path + "&sort=added&order=desc"
    if m.show <> "" then path = path + "&" + m.show
    return path
end function

function pinKey() as string
    return noun() + ":" + m.top.item.id
end function

' Pins.brs calls this once the pins are read or saved.
sub pinsChanged()
    drawWords()
end sub

sub onList(event as object)
    result = event.getData()
    if not result.ok
        if not event.getRoSGNode().ctx.again then failed(result)
        return
    end if
    m.list = result.data
    m.name.text = m.list.name
    drawWords()
end sub

sub failed(result as object)
    m.state.icon = "warning"
    m.state.title = "Couldn't open " + m.top.item.title
    m.state.body = whyFailed(result)
    m.state.buttons = [{id: "retry", text: "Try again now", icon: "refresh"}]
    m.state.translation = [0, 0]
    m.state.visible = true
    if m.top.isInFocusChain() then m.state.active = true
end sub

function mayChange() as boolean
    return m.list <> invalid and (m.list.role = "owner" or m.list.role = "editor")
end function

function noun() as string
    if m.top.item.listKind = "collection" then return "collection"
    return "playlist"
end function

' The mosaic, "12 items   24 h 10 min   Made by you", and the buttons once there is something to play.
sub drawWords()
    l = m.l
    covers = []
    for each item in m.items
        if covers.count() = 4 then exit for
        picture = pick(item.images, ["poster", "cover", "thumb"])
        if picture <> "" then covers.push(imageUrl(picture, l.cover / 2, l.cover / 2))
    end for
    m.cover.covers = covers
    total = 0
    for each item in m.items
        if item.durationMs <> invalid then total = total + item.durationMs
    end for
    m.strong.text = countText(m.total, "item", "items")
    facts = []
    if total > 0 and m.cursor = "" then facts.push(durationText(total))     ' how long, once every title is here to add up
    if m.list <> invalid
        if m.list.role = "owner"
            facts.push("Made by you")
        else if noun() = "collection"
            ' a collection someone else shared (collections frame 20)
            m.eyebrow.text = "Shared collection"
            facts.push("Shared by the owner")
        else if m.list.owner <> invalid
            facts.push("Made by " + m.list.owner.name)
        end if
        if noun() = "collection" and m.list.role = "owner"
            if m.list.everyone = true then facts.push("Visible to everyone") else facts.push("Only you")
        end if
    end if
    m.facts.text = facts.join("   ")
    m.strong.translation = [l.wordsX, l.factsY]
    m.facts.translation = [l.wordsX + m.strong.boundingRect().width + 26, l.factsY]
    buttons = []
    if m.items.count() > 0 then buttons = [{id: "all", text: "Play all", icon: "play"}, {id: "shuffle", text: "Shuffle", icon: "shuffle"}]
    if m.pins <> invalid
        if isPinned() then buttons.push({id: "pin", text: "Pinned", icon: "bookmark"}) else buttons.push({id: "pin", text: "Pin", icon: "bookmark"})
    end if
    if m.list <> invalid then buttons.push({id: "more", text: "", icon: "more"})
    m.actions.buttons = buttons
    m.actions.visible = (buttons.count() > 0)
    hint = m.top.findNode("hint")
    if mayChange() and m.items.count() > 0 and noun() = "collection"
        hint.hints = [{keys: ["*"], text: "on a row: Go to item and Remove"}]
    else if mayChange() and m.items.count() > 0 and m.sort = "" and m.show = ""
        hint.hints = [{keys: ["*"], text: "on a row: Go to item, Move up, Move down and Remove"}]
    else if mayChange() and m.items.count() > 0
        hint.hints = [{keys: ["*"], text: "on a row: Go to item and Remove"}]
    else if m.items.count() > 0
        hint.hints = [{keys: ["*"], text: "on a row: Go to item"}]
    else
        hint.hints = []
    end if
end sub

sub onCleanup()
    stopHold()
    if m.undo <> invalid then m.undo.show = false
    if m.cover <> invalid then m.cover.covers = []
    clearRows(m.rows)
    m.items = []
end sub

' Each title: its cover, its name and what it is, the library it lives in, then time left, Watched
' or its length.
sub drawRows()
    clearRows(m.rows)
    m.names = {}
    if m.global.hasField("libraryNames") then m.names = m.global.libraryNames     ' the libraries' names (MainScene, with the card menu)
    paint()
end sub

' The rows near focus are drawn as nodes (kit/RowWindow.brs): the parts of one, then a title in them.
function newRow(holder as object) as object
    c = colours()
    f = frames()
    l = m.l
    thumbW = int(l.thumb)
    thumbH = int(l.thumb * 1.5)
    row = holder.createChild("Group")
    thumb = row.createChild("Poster")
    thumb.loadWidth = thumbW
    thumb.loadHeight = thumbH
    thumb.loadDisplayMode = "scaleToZoom"
    thumb.width = thumbW
    thumb.height = thumbH
    thumb.translation = [f.gutter + 32, (l.row - thumbH) / 2]
    title = row.createChild("Label")
    title.width = l.libraryX - l.titleX - 40
    title.translation = [l.titleX, l.row / 2 - 38]
    setType(title, "listLabel", c.text)
    what = row.createChild("Label")
    what.width = title.width
    what.translation = [l.titleX, l.row / 2 + 2]
    setType(what, "meta", c.textSecondary)
    library = row.createChild("Label")
    library.translation = [l.libraryX, 0]
    library.height = l.row
    library.vertAlign = "center"
    setType(library, "meta", c.textTertiary)
    state = row.createChild("Label")
    state.width = 400
    state.horizAlign = "right"
    state.translation = [f.rightEdge - 28 - 400, 0]
    state.height = l.row
    state.vertAlign = "center"
    line = row.createChild("Rectangle")
    line.color = c.separator
    line.width = f.rightEdge - f.gutter - 20
    line.height = 1
    line.translation = [f.gutter + 20, l.row - 1]
    return row
end function

sub fillRow(row as object, at as integer)
    c = colours()
    l = m.l
    item = m.items[at]
    row.translation = [0, l.rowsY + at * l.row]
    row.getChild(0).uri = imageUrl(pick(item.images, ["poster", "cover", "thumb"]), int(l.thumb), int(l.thumb * 1.5))
    row.getChild(1).text = item.title
    row.getChild(2).text = rowWhat(item)
    library = ""
    if item.libraryId <> invalid and m.names[item.libraryId] <> invalid then library = m.names[item.libraryId]
    row.getChild(3).text = library
    state = row.getChild(4)
    state.text = rowState(item)
    if progressOf(item) >= 0 then setType(state, "metaStrong", c.accentStrong) else setType(state, "meta", c.textSecondary)
end sub

function rowWhat(item as object) as string
    kinds = {movie: "Movie", show: "Show", episode: "Episode", album: "Album", track: "Song", audiobook: "Audiobook", collection: "Collection"}
    what = kinds[item.kind]
    if what = invalid then what = ""
    if item.kind = "episode" and item.rootTitle <> invalid then what = item.rootTitle + "   " + episodeCode(item)
    if item.year <> invalid and item.kind <> "episode" then what = (what + "   " + item.year.toStr()).trim()
    return what
end function

function rowState(item as object) as string
    if progressOf(item) >= 0 then return timeLeftText(item)
    if item.state <> invalid and item.state.watched = true then return "Watched"
    return durationText(item.durationMs)
end function

sub onActive()
    if not m.top.active then return
    if m.state.visible
        m.state.active = true
    else if m.focus >= 0
        m.rows.setFocus(true)
    else if m.actions.visible
        m.actions.active = true
    else
        m.top.setFocus(true)
    end if
    paint()
end sub

' The row in focus has the bright plate and the ring; the rows move only to keep it in the window, and
' stay where they are while a menu, Undo or the rail has the keys.
sub paint()
    f = frames()
    l = m.l
    on = (m.focus >= 0 and m.top.isInFocusChain() and not m.undo.isInFocusChain())     ' Undo holds the ring while it has focus
    m.plate.visible = on
    m.ring.visible = on
    room = l.hintY - 40 - l.rowsY
    scroll = 0
    if (m.focus + 1) * l.row > room then scroll = (m.focus + 1) * l.row - room
    m.rows.translation = [0, -scroll]
    showRowsNear(m.rows, m.focus, m.items.count())
    if not on then return
    y = l.rowsY + m.focus * l.row
    out = metrics().focusSpread + 6
    m.plate.translation = [f.gutter + 12, y + 4]
    m.plate.width = f.rightEdge - f.gutter
    m.plate.height = l.row - 8
    m.ring.translation = [f.gutter + 12 - out, y + 4 - out]
    m.ring.width = m.plate.width + out * 2
    m.ring.height = m.plate.height + out * 2
end sub

function pressKey(key as string) as boolean
    if key = "down"
        if m.focus < m.items.count() - 1
            m.focus = m.focus + 1
            m.rows.setFocus(true)
            paint()
            askMore()
            return true
        end if
        askMore()      ' at the last title here because the next page failed: it is asked for again
        return false
    end if
    if m.focus > 0
        m.focus = m.focus - 1
        paint()
        return true
    end if
    if m.focus = 0 and m.actions.visible
        m.focus = -1
        m.actions.active = true
        paint()
        return true
    end if
    return false      ' Up from the buttons goes on to the scene
end function

function onKeyEvent(key as string, press as boolean) as boolean
    if press and m.undo.isInFocusChain()
        ' any key but OK leaves Undo for the page; the note stays until its time is up
        focusPage()
        return true
    end if
    holdKey(key, press and m.focus >= 0 and (key = "up" or key = "down"))
    if not press or m.state.visible then return false
    if key = "up" or key = "down" then return pressKey(key)
    if m.focus < 0 then return false
    if key = "OK"
        playFrom(m.focus, false)
        return true
    end if
    if key = "options"
        rowMenu(m.focus)
        return true
    end if
    return false
end function

' The whole list as one queue from a row, in its order, or shuffled.
sub playFrom(at as integer, shuffle as boolean)
    ' the server builds the whole list (not only the titles read here), in its own order; sorted or
    ' filtered under More, it plays what the page shows, in that order
    source = {list: m.top.item.id}
    if m.sort <> "" or m.show <> ""
        ids = []
        for each item in m.items
            ids.push(item.id)
        end for
        source = {items: ids}
    end if
    first = m.items[at]
    queue = {source: source, startAt: first.id}
    if shuffle
        first = m.items[rnd(m.items.count()) - 1]
        queue = {source: source, shuffle: true, startAt: first.id}
    end if
    m.top.open = {item: first, play: true, queue: queue}
end sub

sub onAction(event as object)
    which = event.getData()
    if which = "all" then playFrom(0, false)
    if which = "shuffle" then playFrom(0, true)
    if which = "pin" then togglePin()
    if which = "more" then moreMenu()
end sub

' More (collections frame 18): the list's order and which of its titles show, then Pin or Unpin.
sub moreMenu()
    sorts = [{id: "", text: ucase(left(noun(), 1)) + mid(noun(), 2) + " order"}, {id: "title", text: sortName("title")}, {id: "added", text: sortName("added")}]
    shows = [{id: "", text: "All"}, {id: "watched=false", text: "Unplayed"}, {id: "inProgress=true", text: "In progress"}]
    rows = [{id: "more:h:sort", text: "Sort", heading: true}]
    for each s in sorts
        if s.id = m.sort then rows[0].value = s.text
        rows.push({id: "more:sort:" + s.id, text: s.text, under: "more:h:sort", current: s.id = m.sort})
    end for
    head = {id: "more:h:show", text: "Show", heading: true}
    rows.push(head)
    for each s in shows
        if s.id = m.show then head.value = s.text
        rows.push({id: "more:show:" + s.id, text: s.text, under: "more:h:show", current: s.id = m.show})
    end for
    if m.pins <> invalid
        if isPinned() then rows.push({id: "more:pin", text: "Unpin", icon: "bookmark", gapBefore: true}) else rows.push({id: "more:pin", text: "Pin", icon: "bookmark", gapBefore: true})
    end if
    m.top.menu = {eyebrow: m.top.item.eyebrow, title: m.name.text, rows: rows, hints: [{keys: ["OK"], text: "Choose"}, {keys: ["Back"], text: "Close"}]}
end sub

' A row's menu (collections frames 19 and 20): Go to item; for a playlist the viewer may change, Move
' up, Move down and Remove; for a collection the viewer made, Remove (a collection is reordered on a
' phone or computer). Moving leaves the menu open, so OK can be pressed again.
sub rowMenu(at as integer)
    item = m.items[at]
    rows = [{id: "row:go", text: "Go to item", icon: "info"}]
    if mayChange() and noun() = "collection"
        rows.push({id: "row:remove", text: "Remove from collection", icon: "close", gapBefore: true})
    else if mayChange() and m.sort = "" and m.show = ""
        if at > 0 then rows.push({id: "row:up", text: "Move up", icon: "chevronUp"})
        if at < m.items.count() - 1 then rows.push({id: "row:down", text: "Move down", icon: "chevronDown"})
        rows.push({id: "row:remove", text: "Remove from " + noun(), icon: "close", gapBefore: true})
    else if mayChange()
        ' sorted or filtered: moving a row would not say where it lands in the list's own order
        rows.push({id: "row:remove", text: "Remove from " + noun(), icon: "close", gapBefore: true})
    end if
    m.rowAt = at
    m.top.menu = {eyebrow: m.name.text, title: item.title, status: rowWhat(item), rows: rows, hints: [{keys: ["OK"], text: "Choose"}, {keys: ["Back"], text: "Close"}]}
end sub

sub onMenuChosen()
    which = m.top.menuChosen
    if left(which, 10) = "more:sort:" or left(which, 10) = "more:show:"
        if left(which, 10) = "more:sort:" then m.sort = mid(which, 11) else m.show = mid(which, 11)
        m.focus = -1
        readItems("open", {})
        return
    end if
    if which = "more:pin"
        togglePin()
        return
    end if
    if left(which, 4) = "row:"
        item = m.items[m.rowAt]
        what = mid(which, 5)
        if what = "go"
            m.top.open = {item: item, play: false}
        else if what = "remove"
            ' Undo puts the title back after the entry in front of it; the first goes back after the
            ' one that followed it and is then moved in front of it (client-core restoreEntry)
            removed = {itemId: item.id, title: item.title, after: "", before: ""}
            if m.rowAt > 0 then removed.after = m.items[m.rowAt - 1].entryId
            if m.rowAt = 0 and m.items.count() > 1 then removed.before = m.items[1].entryId
            api("DELETE", "/v1/lists/" + m.list.id + "/entries/" + item.entryId, invalid, "onChanged", {at: m.rowAt, reopen: false, removed: removed}, false, "", "", m.list.revision)
        else
            ' Move up: before the row above; Move down: after the row below
            body = {before: m.items[m.rowAt - 1].entryId}
            moved = m.rowAt - 1
            if what = "down"
                body = {after: m.items[m.rowAt + 1].entryId}
                moved = m.rowAt + 1
            end if
            api("PATCH", "/v1/lists/" + m.list.id + "/entries/" + item.entryId, body, "onChanged", {at: moved, reopen: true}, false, "", "", m.list.revision)
        end if
    end if
end sub

' The server's list after a move or removal: its titles are read again, focus on the row that moved.
sub onChanged(event as object)
    result = event.getData()
    ctx = event.getRoSGNode().ctx
    if not result.ok
        changeRefused(result)
        return
    end if
    if result.data <> invalid and result.data.revision <> invalid then m.list.revision = result.data.revision
    if ctx.removed <> invalid
        m.removed = ctx.removed
        m.undo.show = false
        m.undo.action = "Undo"
        m.undo.seconds = 30
        m.undo.text = "Removed “" + ctx.removed.title + "” from the " + noun() + "."
        m.undo.show = true
        m.offerUndo = true     ' focus goes to Undo once the rows are drawn again
    end if
    m.focus = ctx.at
    if m.focus >= m.items.count() - 1 and not ctx.reopen then m.focus = m.items.count() - 2
    m.reopen = ctx.reopen
    readItems("changed", {})
end sub

' The server did not take a change. The list was most likely changed somewhere else, and nothing more
' would be taken with the revision held here: the viewer is told, and the list and its titles are read
' again, with focus on the same title.
sub changeRefused(result as object)
    m.reopen = false
    m.offerUndo = false
    m.removed = invalid
    m.heldEntry = invalid
    if m.focus >= 0 and m.focus < m.items.count() then m.heldEntry = m.items[m.focus].entryId
    if result.status = 412
        say("This " + noun() + " was changed somewhere else. Try that again.")
    else
        say(result.error.message)
    end if
    readList(true)
    readItems("changed", {})
end sub

' A few words at the top of the page, taking no focus.
sub say(words as string)
    if m.undo.isInFocusChain() then focusPage()
    m.undo.show = false
    m.undo.action = ""
    m.undo.seconds = 6
    m.undo.text = words
    m.undo.show = true
end sub

' The note has gone, by itself or by Undo: a hidden Undo must not go on holding the keys.
sub onNoteGone()
    if m.undo.isInFocusChain() then focusPage()
end sub

sub afterChange()
    if m.heldEntry <> invalid
        for i = 0 to m.items.count() - 1
            if m.items[i].entryId = m.heldEntry then m.focus = i
        end for
        m.heldEntry = invalid
    end if
    if m.focus >= m.items.count() then m.focus = m.items.count() - 1
    drawRows()
    drawWords()
    if pageHasFocus()
        focusPage()
        if m.reopen = true and m.focus >= 0 then rowMenu(m.focus)
        if m.offerUndo = true
            m.undo.active = true
            paint()
        end if
    end if
    m.offerUndo = false
end sub

' Undo: the title goes back where it was.
sub onUndo()
    removed = m.removed
    m.removed = invalid
    if removed = invalid then return
    body = {items: [removed.itemId]}
    if removed.after <> "" then body.after = removed.after
    if removed.before <> "" then body.after = removed.before
    api("POST", "/v1/lists/" + m.list.id + "/entries", body, "onRestored", removed, false, createObject("roDeviceInfo").getRandomUUID(), "", m.list.revision)
    focusPage()
end sub

sub onRestored(event as object)
    result = event.getData()
    removed = event.getRoSGNode().ctx
    if not result.ok
        changeRefused(result)
        return
    end if
    if result.data.list <> invalid then m.list.revision = result.data.list.revision
    readItems("restored", removed)
end sub

' The restored title is read back; one that was first is now second, and moves in front again.
sub afterRestore(removed as object)
    if removed.before <> "" and m.items.count() > 1 and m.items[0].entryId = removed.before and m.items[1].id = removed.itemId
        api("PATCH", "/v1/lists/" + m.list.id + "/entries/" + m.items[1].entryId, {before: removed.before}, "onChanged", {at: 0, reopen: false}, false, "", "", m.list.revision)
        return
    end if
    for i = 0 to m.items.count() - 1
        if m.items[i].id = removed.itemId then m.focus = i
    end for
    drawRows()
    drawWords()
    if pageHasFocus() then focusPage()
end sub

' Focus back on the page where it was: the row, or the buttons.
sub focusPage()
    if m.focus >= 0 and m.items.count() > 0
        m.rows.setFocus(true)
    else if m.actions.visible
        m.actions.active = true
    else
        m.top.setFocus(true)
    end if
    paint()
end sub
