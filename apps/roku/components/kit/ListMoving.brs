' Whether a RowList or MarkupGrid is still sliding to the card a key moved it to.
' Until it arrives the list's focused index is the card being left, and the fractional place it
' reports cannot say where it will stop: two quick presses pass through a card without stopping on
' it. A menu asked for on the way therefore waits for the list's own word that it has arrived, the
' same card OK would open.
function listMoving(list as object) as boolean
    for each place in [list.currFocusRow, list.currFocusColumn]
        if place <> invalid and abs(place - int(place + 0.5)) > 0.01 then return true
    end for
    return false
end function
