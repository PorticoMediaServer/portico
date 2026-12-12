package tv.getportico.portico.native

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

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
}
