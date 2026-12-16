' One request to a server, as Roku's roUrlTransfer: JSON both ways, the system's certificates for
' HTTPS. Its own file so the task's tests can stand in for the network (tests/serverid.brs).
function newTransfer(url as string) as object
    x = createObject("roUrlTransfer")
    x.setMessagePort(m.port)
    x.setUrl(url)
    x.retainBodyOnError(true)
    x.enableEncodings(true)
    if left(url, 5) = "https"
        x.setCertificatesFile("common:/certs/ca-bundle.crt")
        x.initClientCertificates()
    end if
    x.addHeader("Accept", "application/json")
    x.addHeader("Content-Type", "application/json")
    return x
end function

' One authenticated binary file download (e.g. a trickplay JPEG sprite sheet written to tmp:/).
function newFileTransfer(url as string, accept = "image/jpeg" as string) as object
    x = createObject("roUrlTransfer")
    x.setMessagePort(m.port)
    x.setUrl(url)
    x.retainBodyOnError(false)
    if left(url, 5) = "https"
        x.setCertificatesFile("common:/certs/ca-bundle.crt")
        x.initClientCertificates()
    end if
    if accept <> "" then x.addHeader("Accept", accept)
    return x
end function

function sha256Bytes(bytes as object) as object
    digest = createObject("roEVPDigest")
    digest.Setup("sha256")
    out = createObject("roByteArray")
    out.fromHexString(digest.Process(bytes))
    return out
end function

function rsaVerifyDigest(keyId as string, digest as object, sigBytes as object) as boolean
    rsa = createObject("roRSA")
    if rsa = invalid then return false
    if rsa.SetPublicKey("pkg:/source/services-list-" + keyId + ".pem") <> 1 then return false
    rsa.SetDigestAlgorithm("sha256")
    return rsa.Verify(digest, sigBytes) = 1
end function
