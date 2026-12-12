' SearchScreen caret placement & clamping tests (components/screens/SearchScreen.brs).

sub main()
    m.failed = 0
    m.passed = 0

    ' 1. Pure caretOffset helper: empty, short, and clamped long queries
    check("empty query places caret at offset 0", caretOffset(0, 400) = 0)
    check("short query places caret 4 px past text width", caretOffset(64, 400) = 68)
    check("long query clamps caret inside box max width", caretOffset(680, 400) = 400)

    ' 2. placeCaret measures unconstrained width (width=0) and restores fixed box width
    m.query = {
        text: "", width: 400, translation: [272, 64], measuredZero: false,
        boundingRect: function() as object
            if m.width = 0
                m.measuredZero = true
                return {width: len(m.text) * 20, height: 40}
            end if
            return {width: m.width, height: 40}
        end function
    }
    m.caret = {translation: [0, 0]}
    placeCaret()
    check("empty query puts caret at start of input", m.caret.translation[0] = 272 and m.query.width = 400)

    m.query.text = "am"
    m.query.measuredZero = false
    placeCaret()
    check("short query measures real width and places caret right after text", m.query.measuredZero = true and m.query.width = 400 and m.caret.translation[0] = 272 + 44)

    m.query.text = "ammmmmmmmmmmmmmmmmmmmmmmmmmmmmmm"
    placeCaret()
    check("long query clamps caret inside search box", m.query.width = 400 and m.caret.translation[0] = 272 + 400)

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

function frames() as object
    return {gutter: 200, browse: {titleY: 64}, search: {boxWidth: 500, boxHeight: 80}}
end function
