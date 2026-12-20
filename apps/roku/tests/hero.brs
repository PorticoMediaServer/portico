' Hero clearlogo (images.logo) tests: uses ?size=small, pre-sizes from imageMeta.logo, zero text-to-logo flash while loading, falls back only on absent, folded, failed, or 2.5 s timeout.

sub main()
    m.failed = 0
    m.passed = 0

    m.global = {origin: "http://home.example"}
    m.slots = heroSlots()
    m.top = {loading: false}
    m.logo = {uri: "", visible: false, loadStatus: "none", bitmapWidth: 0, bitmapHeight: 0, width: 0, height: 0, translation: [0, 0]}
    m.logoFallback = {control: "stop"}
    m.title = {visible: true}
    m.logoUri = ""
    m.logoMeta = invalid
    m.logoTimedOut = false
    m.folded = false

    ' Absent logo -> text title visible, logo hidden
    applyLogo({title: "Dune", logo: ""}, false)
    check("absent logo shows title text and hides logo", m.title.visible = true and m.logo.visible = false)

    ' Logo loading with imageMeta.logo -> requests ?size=small, pre-sizes box on Frame 0, keeps text hidden (zero flash!)
    applyLogo({title: "Dune", logo: "/v1/images/logo1", logoMeta: {width: 800, height: 200}}, false)
    check("loading logo requests ?size=small, pre-sizes on Frame 0, and holds text hidden (zero flash)", m.logo.uri = "http://home.example/v1/images/logo1?size=small" and m.title.visible = false and m.logo.visible = false and m.logo.width = 416 and m.logo.height = 104 and m.logo.translation[1] = m.slots.titleBase - 104 and m.logoFallback.control = "start")

    ' Logo ready -> reveals clearlogo bottom-aligned on titleBase, stops fallback timer, keeps text hidden
    m.logo.loadStatus = "ready"
    m.logo.bitmapWidth = 800
    m.logo.bitmapHeight = 200
    onLogoStatus()
    check("ready logo reveals clearlogo and stops fallback timer", m.logo.visible = true and m.title.visible = false and m.logo.width = 416 and m.logo.height = 104 and m.logo.translation[0] = 0 and m.logo.translation[1] = m.slots.titleBase - 104 and m.logoFallback.control = "stop")

    ' Logo timeout -> falls back to text title when slow/hung
    m.logo.loadStatus = "loading"
    applyLogo({title: "Severance", logo: "/v1/images/logo2", logoMeta: {width: 500, height: 100}}, false)
    check("new loading logo holds text hidden while timer runs", m.title.visible = false and m.logo.visible = false and m.logoFallback.control = "start")
    onLogoTimeout()
    check("2.5s safety timeout falls back to title text", m.logo.visible = false and m.title.visible = true and m.logoFallback.control = "stop")

    ' Logo failed -> falls back to text title
    m.logo.loadStatus = "failed"
    onLogoStatus()
    check("failed logo falls back to title text", m.logo.visible = false and m.title.visible = true)

    ' Folded title page -> always shows folded text title, hides logo
    m.logo.loadStatus = "ready"
    m.folded = true
    applyLogo({title: "Dune", logo: "/v1/images/logo1"}, true)
    check("folded hero hides logo and shows text title", m.logo.visible = false and m.title.visible = true)

    ' Option A vertical rhythm: 3-line synopsis clears hints, credits, buttonRow, and the Home shelf below with zero overlap
    s = heroSlots()
    synLineH = typeRoles().synopsis[2]
    synBottom = s.synopsisY + 3 * synLineH
    browse = frames().browse
    titleFrame = frames().title
    check("Option A hero logoMaxH matches 104px budget", s.logoMaxH = 104 and s.logoMaxW = 560)
    check("3-line synopsis clears preview hints and hints stay strictly above Home shelf clip top", synBottom < s.hintsMid - 16 and browse.heroTop + s.hintsMid + 16 < browse.rowsY - 30)
    check("3-line synopsis clears title-page credits and buttonRow stays well above tabsY", synBottom < s.creditsY and s.creditsY + 27 < s.buttonsY and titleFrame.copyTop + s.buttonsY + 72 < titleFrame.tabsY)

    ' Option A meta ordering: episode sits first in meta LayoutGroup before year, facts, tagBox, progressBox, left
    m.meta = {
        children: [],
        insertChild: sub(node as object, at as integer)
            node._parent = m
            out = []
            for i = 0 to m.children.count() - 1
                if i = at then out.push(node)
                out.push(m.children[i])
            end for
            if at >= m.children.count() then out.push(node)
            m.children = out
        end sub,
        removeChild: sub(node as object)
            node._parent = invalid
            out = []
            for each c in m.children
                if c.id <> node.id then out.push(c)
            end for
            m.children = out
        end sub
    }
    m.episode = mkMetaNode("episode")
    m.year = mkMetaNode("year")
    m.facts = mkMetaNode("facts")
    m.tagBox = mkMetaNode("tagBox")
    m.progressBox = mkMetaNode("progressBox")
    m.left = mkMetaNode("left")
    showInMeta(m.year, true)
    showInMeta(m.facts, true)
    showInMeta(m.episode, true)
    showInMeta(m.tagBox, true)
    ids = []
    for each c in m.meta.children
        ids.push(c.id)
    end for
    check("episode code inserts first in meta row ahead of year, facts, and tag", ids.join(",") = "episode,year,facts,tagBox")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function mkMetaNode(id as string) as object
    return {
        id: id, _parent: invalid,
        getParent: function() as dynamic : return m._parent : end function,
        isSameNode: function(other as object) as boolean : return other.id = m.id : end function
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
