' The one rule for focus when a page's data arrives, for every screen that reads something: an answer
' may change what the page shows and where focus will be, but it takes focus only on a page that has
' it. The rail, a side sheet or a page opened since keeps its keys, and the page goes to the place it
' remembered when the scene next sets `active`.

function pageHasFocus() as boolean
    return m.top.isInFocusChain()
end function

' For kit/PageState and kit/StateRow, when they are hidden: a hidden button must not go on holding
' focus, or OK would press it unseen. Focus passes to the page around it, so the page still has it and
' puts it where it belongs. The button lets go first: a parent cannot take focus from its own child.
sub handFocusBack(holder as object)
    if m.top.visible or not m.top.isInFocusChain() then return
    holder.setFocus(false)
    page = m.top.getParent()
    if page <> invalid then page.setFocus(true)
end sub
