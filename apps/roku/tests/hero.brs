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
    check("loading logo requests ?size=small, pre-sizes on Frame 0, and holds text hidden (zero flash)", m.logo.uri = "http://home.example/v1/images/logo1?size=small" and m.title.visible = false and m.logo.visible = false and m.logo.width = 432 and m.logo.height = 108 and m.logo.translation[1] = m.slots.titleBase - 108 and m.logoFallback.control = "start")

    ' Logo ready -> reveals clearlogo bottom-aligned on titleBase, stops fallback timer, keeps text hidden
    m.logo.loadStatus = "ready"
    m.logo.bitmapWidth = 800
    m.logo.bitmapHeight = 200
    onLogoStatus()
    check("ready logo reveals clearlogo and stops fallback timer", m.logo.visible = true and m.title.visible = false and m.logo.width = 432 and m.logo.height = 108 and m.logo.translation[0] = 0 and m.logo.translation[1] = m.slots.titleBase - 108 and m.logoFallback.control = "stop")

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
