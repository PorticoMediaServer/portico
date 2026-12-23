' A long list of rows drawn by hand keeps only the rows about the one in focus as nodes, and uses them
' again as focus moves: a list of a thousand titles costs what one screen of it does. The page gives
' `function newRow(holder as object) as object`, which makes a row, and
' `sub fillRow(node as object, at as integer)`, which puts the list's row `at` in it, where it belongs.

' Rows `at` - 12 to `at` + 12 of a list of `count`: more than a screen each way.
sub showRowsNear(holder as object, at as integer, count as integer)
    if m.nearRows = invalid then clearRows(holder)
    first = at - 12
    if first < 0 then first = 0
    last = at + 12
    if last > count - 1 then last = count - 1
    for each key in m.nearRows.keys()
        i = val(key)
        if i < first or i > last
            m.nearRows[key].visible = false
            m.spareRows.push(m.nearRows[key])
            m.nearRows.delete(key)
        end if
    end for
    for i = first to last
        key = i.toStr()
        if m.nearRows[key] = invalid
            if m.spareRows.count() > 0 then node = m.spareRows.pop() else node = newRow(holder)
            fillRow(node, i)
            node.visible = true
            m.nearRows[key] = node
        end if
    end for
end sub

' The node a row is drawn in, or invalid when it is not near.
function rowNode(at as integer) as dynamic
    if m.nearRows = invalid then return invalid
    return m.nearRows[at.toStr()]
end function

' A row whose words changed, drawn again where it is.
sub refillRow(at as integer)
    node = rowNode(at)
    if node <> invalid then fillRow(node, at)
end sub

' Every row let go: the list is another one, or the page is closing.
sub clearRows(holder as object)
    if m.nearRows <> invalid
        for each key in m.nearRows
            holder.removeChild(m.nearRows[key])
        end for
        for each node in m.spareRows
            holder.removeChild(node)
        end for
    end if
    m.nearRows = {}
    m.spareRows = []
end sub
