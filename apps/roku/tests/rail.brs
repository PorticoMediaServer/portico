' Rail UX-4 tests: unified single-scroll order (Search -> Home -> Saved -> [Libraries + Live TV])

sub main()
    m.failed = 0
    m.passed = 0

    ordered = orderRailEntries([
        {id: "lib_movies", icon: "film", label: "Movies"},
        {id: "live", icon: "live", label: "Live TV"},
        {id: "saved", icon: "bookmark", label: "Saved"},
        {id: "home", icon: "home", label: "Home"},
        {id: "lib_shows", icon: "tv", label: "Shows"},
        {id: "search", icon: "search", label: "Search"}
    ])
    topIds = []
    for each e in ordered.tops
        topIds.push(e.id)
    end for
    midIds = []
    for each e in ordered.middle
        midIds.push(e.id)
    end for
    check("top group is strictly Search -> Home -> Saved", topIds.join(",") = "search,home,saved")
    check("middle group is [Libraries..., Live TV] as peers", midIds.join(",") = "lib_movies,lib_shows,live")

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

sub holdKey(key as string, on as boolean)
end sub
