' LiveScreen time-header geometry & Now pill re-entry regression tests (BUG-034).

sub main()
    m._passed = 0
    m._failed = 0

    headerNode = makeGroupNode()
    rowsNode = makeGroupNode()
    windowNode = {clippingRect: [0, 0, 0, 0]}
    chipWindowNode = {clippingRect: [0, 0, 0, 0]}
    nowLineNode = {visible: false, translation: [0, 0], height: 0, color: ""}
    nowPillNode = {visible: false, width: 0, translation: [0, 0], blendColor: ""}
    ' Realistic Roku Label mock: returns m.width when m.width > 0, intrinsic text width ONLY when m.width = 0.
    nowTextNode = {
        visible: false, text: "", width: 0, translation: [0, 0], color: "", font: invalid, lineSpacing: 0,
        measuredZeroCount: 0,
        boundingRect: function() as object
            if m.width = 0
                m.measuredZeroCount = m.measuredZeroCount + 1
                return {width: len(m.text) * 12, height: 24}
            end if
            return {width: m.width, height: 24}
        end function
    }
    ringNode = {visible: false, translation: [0, 0], width: 0, height: 0}
    buttonRowStub = function() as object
        return {
            translation: [0, 0], visible: false, active: false, buttons: [], focusedIndex: 0,
            observeField: sub(f as string, cb as string) : end sub,
            getChildCount: function() as integer : return 0 : end function
        }
    end function
    toolbarNode = buttonRowStub()
    chipsNode = buttonRowStub()
    pageNode = {visible: false, active: false, icon: "", title: "", body: "", buttons: [], observeField: sub(f as string, cb as string) : end sub}
    emptyNode = {visible: false, active: false, translation: [0, 0], width: 0, title: "", reason: "", action: "", observeField: sub(f as string, cb as string) : end sub}
    confirmNode = {visible: false, chosen: "", observeField: sub(f as string, cb as string) : end sub}
    minuteNode = {control: "stop", observeField: sub(f as string, cb as string) : end sub}
    titleNode = {translation: [0, 0], color: "", font: invalid, lineSpacing: 0}

    m.top = {
        visible: true, active: true,
        nodes: {
            pageTitle: titleNode, page: pageNode, empty: emptyNode, rows: rowsNode, ring: ringNode,
            window: windowNode, chipWindow: chipWindowNode, header: headerNode,
            nowLine: nowLineNode, nowPill: nowPillNode, nowText: nowTextNode,
            minute: minuteNode, confirm: confirmNode, toolbar: toolbarNode, chips: chipsNode
        },
        findNode: function(id as string) as object
            return m.nodes[id]
        end function
    }

    init()

    ' 1. Window clippingRect top starts strictly at rowsY (296), below header (244..278) and scrolled-above row bottom (286)
    check("init sets window clippingRect strictly at rowsY=296", windowNode.clippingRect[0] = 160 and windowNode.clippingRect[1] = 296 and windowNode.clippingRect[2] = 1760 and windowNode.clippingRect[3] = 784)

    ' Build a 10-channel lineup so we can scroll down past row 0 and re-enter from Live TV player
    now = nowSeconds()
    m.start = guideStart(now, 0)
    m.from = m.start
    m.time = now
    items = []
    for i = 0 to 9
        items.push({
            channel: {id: "ch" + (101 + i).toStr(), name: "Channel " + (101 + i).toStr(), number: (101 + i).toStr(), kind: "source"},
            programmes: []
        })
    end for
    m.guide = items
    m.r = 0
    m.first = 0
    draw()
    focusAt(m.time)

    firstPillW = nowPillNode.width
    firstPillX = nowPillNode.translation[0]
    firstPillY = nowPillNode.translation[1]
    firstTextW = nowTextNode.width
    check("initial drawNow computes exact Now pill width and y=headerY-2", firstPillW = len(nowTextNode.text) * 12 + 20 and firstTextW = firstPillW and firstPillY = m.g.headerY - 2)

    ' Verify every header label is at exact g.headerY (244)
    headerLabelsOk = true
    headerLabelCount = 0
    for i = 0 to headerNode.getChildCount() - 1
        ch = headerNode.getChild(i)
        if ch.subtype() = "Label"
            headerLabelCount = headerLabelCount + 1
            if ch.translation[1] <> m.g.headerY then headerLabelsOk = false
        end if
    end for
    check("header draws 6 time labels at exact headerY=244", headerLabelCount = 6 and headerLabelsOk)

    ' 2. Simulate scrolling down to channel 109 (m.r = 8 -> m.first = 2), minute timer ticks, and returning from Live TV player
    m.r = 8
    paint()
    check("scrolling down sets m.first=2 and positions rows so row m.first-1 bottom (286) is strictly above clip top (296)", m.first = 2 and rowsNode.translation[1] = m.g.rowsY - 2 * m.g.pitch and (rowsNode.translation[1] + 1 * m.g.pitch + m.g.cell) < windowNode.clippingRect[1])

    ' Minute timer fires multiple times while watching Live TV, then onActive -> onBookings -> draw -> drawNow
    drawNow()
    drawNow()
    drawNow()
    draw()
    paint()

    expectedPillW = len(nowTextNode.text) * 12 + 20
    expectedPillX = (nowLineNode.translation[0] + 1) - expectedPillW / 2
    check("repeated drawNow calls never widen Now pill or drift its translation", nowPillNode.width = expectedPillW and nowTextNode.width = expectedPillW and abs(nowPillNode.translation[0] - expectedPillX) < 0.01 and nowPillNode.translation[1] = firstPillY and nowTextNode.translation[0] = nowPillNode.translation[0] and nowTextNode.translation[1] = firstPillY)
    check("nowText resets width=0 before measuring on every drawNow call", nowTextNode.measuredZeroCount >= 5)

    ' 3. Returning after > 60 s triggers onGuide() while focused on channel 102 (m.r = 1, m.first = 0)
    m.r = 1
    m.first = 0
    m.seq = 1
    onGuide(ev({ok: true, data: {items: items, nextCursor: ""}}, {seq: 1, more: false}))
    expectedPillW = len(nowTextNode.text) * 12 + 20
    check("onGuide returning on channel 102 preserves m.first=0 and keeps Now pill exact", m.r = 1 and m.first = 0 and nowPillNode.width = expectedPillW and nowTextNode.width = expectedPillW and rowsNode.translation[1] = m.g.rowsY)

    ' 4. Returning after > 60 s while scrolled down on channel 109 (m.r = 8, m.first = 2)
    m.r = 8
    m.first = 2
    onGuide(ev({ok: true, data: {items: items, nextCursor: ""}}, {seq: 1, more: false}))
    expectedPillW = len(nowTextNode.text) * 12 + 20
    check("onGuide returning scrolled on channel 109 keeps m.first=2, unclipped header, and exact Now pill", m.r = 8 and m.first = 2 and nowPillNode.width = expectedPillW and rowsNode.translation[1] = m.g.rowsY - 2 * m.g.pitch)

    ' 5. When now moves off the visible grid (e.g. Tomorrow), Now pill hides and all header labels are visible
    m.from = m.start + 86400
    drawNow()
    allVisible = true
    for i = 0 to headerNode.getChildCount() - 1
        ch = headerNode.getChild(i)
        if ch.subtype() = "Label" and ch.visible <> true then allVisible = false
    end for
    check("off-grid drawNow hides Now pill and leaves all header labels visible", nowPillNode.visible = false and nowTextNode.visible = false and nowLineNode.visible = false and allVisible)

    ? "PASSED "; m._passed; " FAILED "; m._failed
end sub

function makeGroupNode() as object
    return {
        visible: true, translation: [0, 0], children: [],
        setFocus: sub(v as boolean) : end sub,
        getChildCount: function() as integer : return m.children.count() : end function,
        getChild: function(idx as integer) as object : return m.children[idx] : end function,
        removeChildrenIndex: sub(c as integer, idx as integer)
            m.children = []
        end sub,
        createChild: function(kind as string) as object
            node = {
                _kind: kind, visible: true, text: "", width: 0, height: 0, translation: [0, 0],
                color: "", blendColor: "", uri: "", font: invalid, lineSpacing: 0, vertAlign: "", horizAlign: "",
                channel: invalid,
                subtype: function() as string : return m._kind : end function,
                boundingRect: function() as object
                    if m.width > 0 then return {width: m.width, height: 24}
                    return {width: len(m.text) * 12, height: 24}
                end function
            }
            m.children.push(node)
            return node
        end function
    }
end function

function ev(data as object, ctx as dynamic) as object
    return {
        data: data, node: {ctx: ctx},
        getData: function() as object : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function
    }
end function

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string) as object
    return {}
end function

sub check(name as string, ok as boolean)
    if ok
        m._passed = m._passed + 1
    else
        m._failed = m._failed + 1
        ? "FAIL "; name
    end if
end sub
