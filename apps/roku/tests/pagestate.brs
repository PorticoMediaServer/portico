' PageState title fitting tests (components/kit/PageState.brs):
' - Short titles keep single-line display (96 px) styling
' - Long titles (e.g. "Portico couldn't confirm this is ...") step down and wrap onto 2 lines
' - Very long titles step down further to pageTitle (64 px) and shift body down cleanly

sub main()
    m.failed = 0
    m.passed = 0

    ' 1. Short title stays single-line display (96 px)
    fresh()
    m.top.title = "Can't reach Portico"
    m.top.body = "You're still signed in."
    onChange()
    t = m.nodes.title
    b = m.nodes.body
    check("short title uses display role on one line", t.role = "display" and t.wrap = false and t.maxLines = 1 and t.width = 1500)
    check("short title keeps default body position", b.translation[1] = 568)

    ' 2. Long title that overflows 1500 px at 96 px steps down to authTitle (72 px) and wraps to 2 lines
    fresh()
    m.top.title = "Portico couldn't confirm this is Justin's Home Media Server"
    m.top.body = "Check the server address."
    onChange()
    t = m.nodes.title
    b = m.nodes.body
    check("long title steps down to authTitle and wraps onto 2 lines", t.role = "authTitle" and t.wrap = true and t.maxLines = 2 and t.width = 1500)
    check("long wrapped title pushes body below its measured height", b.translation[1] >= 410 + t.boundingRect().height + 24)

    ' 3. Extremely long title that exceeds 2 lines at 72 px steps down to pageTitle (64 px)
    fresh()
    m.top.title = "Portico couldn't confirm this is the very long home theatre media server at upstairs living room"
    onChange()
    t = m.nodes.title
    check("extremely long title steps down to pageTitle (64 px)", t.role = "pageTitle" and t.wrap = true and t.maxLines = 2)

    ' 4. small = true keeps bottom-aligned 2-line layout and steps down for very long titles
    fresh()
    m.top.small = true
    m.top.title = "Portico couldn't confirm this is Portico"
    onSmall()
    t = m.nodes.title
    b = m.nodes.body
    check("small state uses bottom-aligned authTitle and lowered body", t.role = "authTitle" and t.vertAlign = "bottom" and t.wrap = true and b.translation[1] = 600)

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

sub fresh()
    m.nodes = {}
    m.top = {
        icon: "warning", title: "", body: "", footnote: "", status: "", statusMore: "", small: false,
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
        id: id, text: "", color: "", blendColor: "", uri: "", visible: true, translation: [0, 0],
        width: 0, height: 0, wrap: false, maxLines: 1, lineSpacing: 0, vertAlign: "top", role: "",
        control: "",
        ' Approximate Manrope 800 width per char: ~54 px at 96 px (display), ~40 px at 72 px (authTitle), ~35 px at 64 px (pageTitle)
        boundingRect: function() as object
            perChar = 40
            lineH = 84
            if m.role = "display"
                perChar = 54
                lineH = 120
            else if m.role = "pageTitle"
                perChar = 35
                lineH = 74
            end if
            rawW = len(m.text) * perChar
            if m.width > 0 and m.wrap
                lines = int((rawW + m.width - 1) / m.width)
                if lines < 1 then lines = 1
                if lines > m.maxLines then lines = m.maxLines
                return {width: m.width, height: lines * lineH}
            end if
            if m.width > 0 then return {width: m.width, height: lineH}
            return {width: rawW, height: lineH}
        end function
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

function colours() as object
    return {raised: "", warning: "", text: "", textSecondary: "", textTertiary: "", accent: ""}
end function

function frames() as object
    return {gutter: 200, state: {y: 300, width: 1000, buttonsY: 760, statusY: 690}}
end function

sub setType(node as object, role as string, colour = "" as string)
    node.role = role
    if colour <> "" then node.color = colour
end sub
