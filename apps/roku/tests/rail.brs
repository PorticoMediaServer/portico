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

    ' BUG-074(a): Collapsed & expanded rail show fallback Profile icon and label when offline (profileName="")
    m.global = {looks: {reduceMotion: true}}
    nodes = {}
    mkRailNode = function(id as string) as object
        return {
            id: id, visible: true, color: "", blendColor: "", opacity: 1.0, width: 0, height: 0,
            uri: "", text: "", horizAlign: "", vertAlign: "", translation: [0, 0], clippingRect: [0, 0, 0, 0],
            font: invalid, lineSpacing: 0, control: "stop", keyValue: [], children: [],
            createChild: function(kind as string) as object
                c = {
                    _kind: kind, visible: true, color: "", blendColor: "", opacity: 1.0, width: 0, height: 0,
                    uri: "", text: "", horizAlign: "", vertAlign: "", translation: [0, 0],
                    font: invalid, lineSpacing: 0, children: [],
                    createChild: function(k as string) as object
                        subC = {
                            _kind: k, visible: true, color: "", blendColor: "", width: 0, height: 0,
                            uri: "", text: "", horizAlign: "", vertAlign: "", translation: [0, 0],
                            font: invalid, lineSpacing: 0
                        }
                        m.children.push(subC)
                        return subC
                    end function,
                    getChild: function(i as integer) as object : return m.children[i] : end function,
                    getChildCount: function() as integer : return m.children.count() : end function
                }
                m.children.push(c)
                return c
            end function,
            removeChildrenIndex: sub(count as integer, start as integer) : m.children = [] : end sub,
            getChild: function(i as integer) as object : return m.children[i] : end function,
            getChildCount: function() as integer : return m.children.count() : end function
        }
    end function
    for each id in ["dim", "panel", "mark", "wordmark", "plate", "ring", "window", "list", "fadeBottom", "moreAbove", "moreBelow", "panelSlide", "panelSlideTo", "dimFadeTo"]
        nodes[id] = mkRailNode(id)
    end for
    m.top = {
        entries: [{id: "search", icon: "search", label: "Search"}, {id: "home", icon: "home", label: "Home"}],
        current: "home", profileName: "", profileColour: "", isOpen: false, visible: true, active: false, enterOn: "",
        nodes: nodes,
        findNode: function(id as string) as object : return m.nodes[id] : end function,
        observeField: sub(f as string, cb as string) : end sub,
        setFocus: sub(v as boolean) : end sub
    }
    init()
    check("offline rail shows fallback profile icon and Profile label when profileName is empty", m.profileRow <> invalid and m.profileRow.fallback.visible = true and m.profileRow.fallback.uri = "pkg:/images/i-profile-28.png" and m.profileRow.face.visible = false and m.profileRow.label.text = "Profile")
    m.top.profileName = "Owen"
    m.top.profileColour = "0x28587AFF"
    onProfile()
    check("online rail hides fallback icon and shows face, initial, and profile name", m.profileRow.fallback.visible = false and m.profileRow.face.visible = true and m.profileRow.initial.visible = true and m.profileRow.initial.text = "O" and m.profileRow.label.text = "Owen")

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
