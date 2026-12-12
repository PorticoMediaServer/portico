package tv.getportico.portico.native

import java.net.InetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class PorticoNetworkTest {
  private val validId = "srv_Wl4E3ID18LNZFgw_Gjc3R0liIOV67Gd2vD54Ubw6OAY"
  private val validFp = "Yw3NKWbEM2aRElRIu7JbT_QSpJxzLbLIq8G4WBvXEN0"

  @Test
  fun parseServerDiscoveryTxt_acceptsExplicitPortAndPath() {
    val parsed = PorticoNetwork.parseServerDiscoveryTxt(
      mapOf(
        "v" to "1".toByteArray(),
        "id" to validId.toByteArray(),
        "fp" to validFp.toByteArray(),
        "port" to "32500".toByteArray(),
        "path" to "/".toByteArray(),
      ),
      servicePort = 32500,
    )
    assertEquals(PorticoNetwork.ParsedServerDiscovery(validId, validFp, 32500, "/"), parsed)
  }

  @Test
  fun parseServerDiscoveryTxt_fallsBackToSrvPortAndRootPathWhenOmitted() {
    val parsed = PorticoNetwork.parseServerDiscoveryTxt(
      mapOf(
        "v" to "1".toByteArray(),
        "id" to validId.toByteArray(),
        "fp" to validFp.toByteArray(),
      ),
      servicePort = 32500,
    )
    assertEquals(PorticoNetwork.ParsedServerDiscovery(validId, validFp, 32500, "/"), parsed)
  }

  @Test
  fun parseServerDiscoveryTxt_rejectsMismatchedTxtPortOrInvalidVersion() {
    assertNull(
      PorticoNetwork.parseServerDiscoveryTxt(
        mapOf(
          "v" to "1".toByteArray(),
          "id" to validId.toByteArray(),
          "fp" to validFp.toByteArray(),
          "port" to "32400".toByteArray(),
        ),
        servicePort = 32500,
      ),
    )
    assertNull(
      PorticoNetwork.parseServerDiscoveryTxt(
        mapOf(
          "v" to "2".toByteArray(),
          "id" to validId.toByteArray(),
          "fp" to validFp.toByteArray(),
        ),
        servicePort = 32500,
      ),
    )
    assertNull(
      PorticoNetwork.parseServerDiscoveryTxt(
        mapOf(
          "v" to "1".toByteArray(),
          "id" to validId.toByteArray(),
          "fp" to validFp.toByteArray(),
        ),
        servicePort = 0,
      ),
    )
  }

  @Test
  fun pathTopology_ignoresIpv6TemporaryRotationsLinkLocalAndLoopback() {
    val stable = InetAddress.getByName("2605:a144:2327:3137:1111:2222:3333:4444")
    val temp1 = InetAddress.getByName("2605:a144:2327:3137:aaaa:bbbb:cccc:0001")
    val temp2 = InetAddress.getByName("2605:a144:2327:3137:dddd:eeee:ffff:0002")
    val linkLocal = InetAddress.getByName("fe80::1234:5678")
    val loopback4 = InetAddress.getByName("127.0.0.1")
    val loopback6 = InetAddress.getByName("::1")
    val lan4 = InetAddress.getByName("192.168.1.42")

    val before = PorticoNetwork.pathTopology(true, "wifi", "wlan0", listOf(lan4, stable, temp1, linkLocal, loopback4))
    val afterRotation = PorticoNetwork.pathTopology(true, "wifi", "wlan0", listOf(lan4, stable, temp1, temp2, loopback6))
    val tempOnlyNext = PorticoNetwork.pathTopology(true, "wifi", "wlan0", listOf(lan4, temp2))
    assertEquals(before, afterRotation)
    assertEquals(before, tempOnlyNext)

    // Real topology changes (new IPv6 /64 prefix, new IPv4, transport, or online status) must differ.
    val otherPrefix = PorticoNetwork.pathTopology(true, "wifi", "wlan0", listOf(lan4, InetAddress.getByName("2001:db8:cafe:1::1")))
    val otherV4 = PorticoNetwork.pathTopology(true, "wifi", "wlan0", listOf(InetAddress.getByName("10.0.0.5"), stable))
    val cellular = PorticoNetwork.pathTopology(true, "cellular", "rmnet0", listOf(stable))
    val offline = PorticoNetwork.pathTopology(false, "wifi", "wlan0", listOf(lan4, stable))
    assertNotEquals(before, otherPrefix)
    assertNotEquals(before, otherV4)
    assertNotEquals(before, cellular)
    assertNotEquals(before, offline)
  }

  @Test
  fun transportClientsSharePoolsAndDispatchers() {
    assertSame(PorticoTransport.client.connectionPool, PorticoEventStream.client.connectionPool)
    assertSame(PorticoTransport.client.dispatcher, PorticoEventStream.client.dispatcher)
    assertSame(PorticoTransport.client.dispatcher, PorticoNetwork.proofBaseClient.dispatcher)
    assertEquals(60_000, PorticoEventStream.client.readTimeoutMillis)
    assertEquals(2_100_000, PorticoEventStream.client.callTimeoutMillis)
    assertEquals(5_000, PorticoNetwork.proofBaseClient.callTimeoutMillis)
  }

  @Test
  fun validProofRequest_acceptsStrictGetAndPostAndRejectsTampering() {
    val origin = "https://media.example:32500"
    val getOnlyNonce = "$origin/v1/system/identity-proof?nonce=$validFp"
    val getWithBase = "$origin/v1/system/identity-proof?nonce=$validFp&baseUrl=https%3A%2F%2Fmedia.example%3A32500"
    val postUrl = "$origin/v1/system/identity-proof"
    val postBody = """{"baseUrl":"$origin","nonce":"$validFp"}"""

    assertEquals(getOnlyNonce, PorticoNetwork.validProofRequest(origin, getOnlyNonce, "GET", "")?.toString())
    assertEquals(getWithBase, PorticoNetwork.validProofRequest(origin, getWithBase, "GET", null)?.toString())
    assertEquals(postUrl, PorticoNetwork.validProofRequest(origin, postUrl, "POST", postBody)?.toString())

    // Missing nonce, non-canonical trailing bits, extra query param, wrong baseUrl, non-empty GET body, or wrong method must be rejected.
    assertNull(PorticoNetwork.validProofRequest(origin, postUrl, "GET", ""))
    val nonCanonicalNonce = validFp.dropLast(1) + "1"
    assertNull(PorticoNetwork.validProofRequest(origin, "$origin/v1/system/identity-proof?nonce=$nonCanonicalNonce", "GET", ""))
    assertNull(PorticoNetwork.validProofRequest(origin, "$getOnlyNonce&extra=1", "GET", ""))
    assertNull(PorticoNetwork.validProofRequest(origin, "$origin/v1/system/identity-proof?nonce=$validFp&baseUrl=https%3A%2F%2Fother.example", "GET", ""))
    assertNull(PorticoNetwork.validProofRequest(origin, getOnlyNonce, "GET", "{}"))
    assertNull(PorticoNetwork.validProofRequest(origin, postUrl, "DELETE", postBody))
    assertNull(PorticoNetwork.validProofRequest("http://192.168.1.5:32500", "http://192.168.1.5:32500/v1/system/identity-proof?nonce=$validFp", "GET", ""))
  }
}
