sub init()
    setType(m.top.findNode("initials"), "keycap", colours().text)
end sub

sub draw()
    channel = m.top.channel
    if channel = invalid then return
    c = colours()
    size = m.top.size
    plate = m.top.findNode("plate")
    plate.width = size
    plate.height = size
    initials = m.top.findNode("initials")
    initials.width = size
    initials.height = size
    logo = m.top.findNode("logo")
    ' a logo sits inside the plate with a little room round it
    inset = int(size / 8)
    logoSize = int(size - inset * 2)
    logo.translation = [inset, inset]
    logo.width = logoSize
    logo.height = logoSize
    logo.loadWidth = logoSize
    logo.loadHeight = logoSize
    hasLogo = (channel.logo <> invalid and channel.logo <> "")
    logo.visible = hasLogo
    initials.visible = not hasLogo
    if hasLogo
        plate.blendColor = c.raisedBright
        wantUri = imageUrl(channel.logo, logoSize, logoSize)
        if logo.uri <> wantUri then logo.uri = wantUri
    else
        if logo.uri <> "" then logo.uri = ""
        plate.blendColor = c.channelTints[coverTint(channel.name)]
        initials.text = initialsOfChannel(channel.name)
    end if
end sub

' Up to three characters: one initial per word, keeping short trailing numbers whole ("Northwind 24" is N24, "Summit Sports Extra" is SSE).
function initialsOfChannel(name as string) as string
    out = ""
    for each word in name.trim().split(" ")
        if word <> "" and len(out) < 3
            if val(word) > 0 and len(word) <= 3 - len(out) and word = int(val(word)).toStr()
                out = out + word
            else
                out = out + ucase(left(word, 1))
            end if
        end if
    end for
    return out
end function
