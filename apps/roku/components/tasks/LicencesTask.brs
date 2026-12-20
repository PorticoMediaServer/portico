sub init()
    m.top.functionName = "load"
end sub

sub load()
    text = readAsciiFile("pkg:/source/licences.json")
    parsed = invalid
    if text <> "" then parsed = parseJson(text)
    m.top.data = parsed
    m.top.done = true
end sub
