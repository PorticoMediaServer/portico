sub init()
    setType(m.top.findNode("initials"), "personFace", colours().text)
end sub

sub draw()
    size = m.top.size
    clip = m.top.findNode("clip")
    clip.maskSize = [size, size]
    tint = m.top.findNode("tint")
    photo = m.top.findNode("photo")
    initials = m.top.findNode("initials")
    for each part in [tint, photo, initials]
        part.width = size
        part.height = size
    end for
    loadSize = int(size)
    if loadSize > 0
        tint.loadWidth = loadSize
        tint.loadHeight = loadSize
        photo.loadWidth = loadSize
        photo.loadHeight = loadSize
    end if
    if photo.uri <> m.top.photo then photo.uri = m.top.photo
    photo.visible = (m.top.photo <> "")
    tint.visible = not photo.visible
    initials.visible = not photo.visible
    if tint.visible
        wantTint = "pkg:/images/tint-" + coverTint(m.top.name).toStr() + ".jpg"
        if tint.uri <> wantTint then tint.uri = wantTint
    else if tint.uri <> ""
        tint.uri = ""
    end if
    initials.text = initialsOf(m.top.name)
end sub
