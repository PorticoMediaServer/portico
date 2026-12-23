' kit/Shelf's own code with a stand-in list: a * pressed on the way to a card belongs to the card the
' row stops on. The list's focused index changes only once it has stopped, and its fractional place
' passes through other cards on the way, so neither can name the card any earlier.

sub main()
    m.failed = 0
    m.passed = 0
    m.top = {focusedIndex: 3, menuAsked: false, cardMenus: true, isInFocusChain: function() as boolean : return true : end function}
    m.list = {currFocusRow: 0.0, currFocusColumn: 3.0}

    check("* at rest goes on to the page", onKeyEvent("options", true) = false and m.top.menuAsked = false)
    m.list.currFocusColumn = 3.7
    check("* on the way is kept by the row", onKeyEvent("options", true) = true and m.top.menuAsked = false)
    check("the key coming up changes nothing", onKeyEvent("options", false) = false and m.menuWaits = true)
    arrive(5, 5.0)
    check("two quick presses: the page is asked once the row has stopped, two cards on", m.top.focusedIndex = 5 and m.top.menuAsked = true)
    m.top.menuAsked = false
    arrive(6, 6.0)
    check("and only once", m.top.menuAsked = false)

    m.list.currFocusColumn = 6.3
    onKeyEvent("options", true)
    arrive(7, 7.4)
    check("a step of a longer slide is not the end of it", m.top.menuAsked = false)
    onKeyEvent("down", true)
    arrive(8, 8.0)
    check("another key puts the waiting menu away", m.top.menuAsked = false)

    m.top.cardMenus = false
    m.list.currFocusColumn = 8.5
    check("a page with no card menus gets its * at once", onKeyEvent("options", true) = false)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub arrive(index as integer, place as float)
    m.list.currFocusColumn = place
    onItemFocused({at: index, getData: function() as object : return [0, m.at] : end function})
end sub

sub check(name as string, ok as boolean)
    if ok
        m.passed = m.passed + 1
    else
        m.failed = m.failed + 1
        ? "FAIL "; name
    end if
end sub
