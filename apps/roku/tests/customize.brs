' Customize Home (components/screens/HomeCustomize.brs) with stand-ins: a layout that could not be read
' looks like an empty one, and saving that would clear the profile's rows on every device.

sub main()
    m.failed = 0
    m.passed = 0
    m.sent = []
    m.mode = "rows"
    m.intro = {text: "", color: ""}
    m.top = {findNode: function(id as string) as object : return {text: ""} : end function}
    m.foot = {active: false}
    m.confirm = {model: invalid}
    m.all = []
    m.loaded = false
    onFoot(ev("save"))
    check("Save before the rows have been read writes nothing and says why", m.sent.count() = 0 and m.intro.text <> "" and m.foot.active = true)
    m.loaded = true
    m.all = [{id: "continue", hidden: false, view: false}, {id: "recent", hidden: true, view: false}, {id: "view:v1", hidden: false, view: true}]
    onFoot(ev("save"))
    values = m.sent[0].body.values
    check("once read, Save writes the order, what is hidden and the saved views", m.sent.count() = 1 and m.sent[0].method = "PATCH" and values["home.rowOrder"].count() = 3 and values["home.hiddenRowIds"][0] = "recent" and values["home.savedViews"][0] = "v1")

    ? "PASSED "; m.passed; " FAILED "; m.failed
end sub

function api(method as string, path as string, body as dynamic, callback as string, ctx = invalid as dynamic, isPublic = false as boolean, key = "" as string, origin = "" as string, ifMatch = "" as string) as object
    m.sent.push({method: method, path: path, body: body, callback: callback, ctx: ctx, key: key, ifMatch: ifMatch})
    return {}
end function

function ev(data as dynamic, ctx = invalid as dynamic) as object
    return {
        data: data, node: {ctx: ctx},
        getData: function() as dynamic : return m.data : end function,
        getRoSGNode: function() as object : return m.node : end function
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
