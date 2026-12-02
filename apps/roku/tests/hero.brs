' Hero clearlogo (images.logo) tests: renders transparent clearlogo when ready, falls back to title text when absent, folded, or failed.

sub main()
    m.failed = 0
    m.passed = 0

    m.global = {origin: "http://home.example"}
    m.slots = heroSlots()
    m.top = {loading: false}
    m.logo = {uri: "", visible: false, loadStatus: "none", bitmapWidth: 0, bitmapHeight: 0, width: 0, height: 0, translation: [0, 0]}
    m.title = {visible: true}
    m.logoUri = ""
    m.folded = false

    ' Absent logo -> text title visible, logo hidden
    applyLogo({title: "Dune", logo: ""}, false)
    check("absent logo shows title text and hides logo", m.title.visible = true and m.logo.visible = false)

    ' Logo loading -> keeps text title visible until ready
    applyLogo({title: "Dune", logo: "/v1/images/logo1"}, false)
    check("loading logo sets sized URL and keeps text fallback until ready", m.logo.uri = "http://home.example/v1/images/logo1?w=560&h=108" and m.title.visible = true and m.logo.visible = false)

    ' Logo ready -> switches to clearlogo bottom-aligned on titleBase, hides text title
    m.logo.loadStatus = "ready"
    m.logo.bitmapWidth = 800
    m.logo.bitmapHeight = 200
    onLogoStatus()
    check("ready logo scales aspect-preserving within 560x108 and hides text title", m.logo.visible = true and m.title.visible = false and m.logo.width = 432 and m.logo.height = 108 and m.logo.translation[0] = 0 and m.logo.translation[1] = m.slots.titleBase - 108)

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
