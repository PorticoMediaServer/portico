sub main(args as dynamic)
    screen = createObject("roSGScreen")
    port = createObject("roMessagePort")
    screen.setMessagePort(port)
    scene = screen.createScene("MainScene")
    screen.show()
    scene.launchArgs = args
    scene.observeField("exitApp", port)
    ' Roku can ask a running app to open a title (a deep link): it arrives here as an input event.
    input = createObject("roInput")
    input.setMessagePort(port)
    ' Subscribe to HDMI / display / audio codec capability changes so MainScene republishes capabilities.
    devInfo = createObject("roDeviceInfo")
    if devInfo <> invalid
        devInfo.setMessagePort(port)
        devInfo.enableCodecCapChangedEvent(true)
    end if
    while true
        msg = wait(0, port)
        t = type(msg)
        if t = "roSGScreenEvent"
            if msg.isScreenClosed() then return
        else if t = "roSGNodeEvent"
            if msg.getField() = "exitApp" and msg.getData() = true then return
        else if t = "roInputEvent"
            if msg.isInput()
                info = msg.getInfo()
                if info <> invalid then scene.deepLink = info
            end if
        else if t = "roDeviceInfoEvent"
            info = msg.getInfo()
            if info <> invalid and (info.audioCodecCapabilityChanged = true or info.videoCodecCapabilityChanged = true)
                scene.capabilitiesChanged = true
            end if
        end if
    end while
end sub
