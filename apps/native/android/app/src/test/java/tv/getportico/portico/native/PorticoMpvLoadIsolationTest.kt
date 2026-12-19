package tv.getportico.portico.native

import org.junit.Assert.*
import org.junit.Test

/** Exhaustive per-load protocol_whitelist and access-references isolation tests for Android MPV (A7 P0-4). */
class PorticoMpvLoadIsolationTest {
  private fun extractProtocols(lavfOption: String): Set<String> {
    val prefix = "protocol_whitelist="
    val start = lavfOption.indexOf(prefix)
    assertTrue("Missing protocol_whitelist in '$lavfOption'", start >= 0)
    val rest = lavfOption.substring(start + prefix.length)
    val raw = if (rest.startsWith("%")) {
      val endLen = rest.indexOf('%', 1)
      assertTrue("Malformed %len% escape in '$lavfOption'", endLen > 1)
      val len = rest.substring(1, endLen).toInt()
      val valueStart = endLen + 1
      rest.substring(valueStart, valueStart + len)
    } else {
      rest.substringBefore(',')
    }
    return raw.split(',').filter { it.isNotEmpty() }.toSet()
  }

  private fun assertIsolation(plan: PorticoMpvController.Companion.LoadPlan, expectLocal: Boolean, expectRefs: Boolean) {
    assertEquals(expectLocal, plan.isLocal)
    assertEquals(expectRefs, plan.referencesAllowed)
    assertEquals(if (expectRefs) "yes" else "no", plan.options["access-references"])
    assertEquals(plan.streamLavfO, plan.options["stream-lavf-o"])
    assertEquals(plan.demuxerLavfO, plan.options["demuxer-lavf-o"])
    val streamProtocols = extractProtocols(plan.streamLavfO)
    val demuxerProtocols = extractProtocols(plan.demuxerLavfO)
    for (protocols in listOf(streamProtocols, demuxerProtocols)) {
      for (forbidden in listOf("https", "tls", "ftp", "udp", "rtmps", "data", "pipe", "fd")) {
        assertFalse("Forbidden protocol '$forbidden' in $protocols", forbidden in protocols)
      }
      if (expectLocal) {
        assertEquals(setOf("file"), protocols)
        assertFalse("Local load must never allow http", "http" in protocols)
        assertFalse("Local load must never allow tcp", "tcp" in protocols)
        assertFalse("Local load must never allow crypto", "crypto" in protocols)
      } else {
        assertEquals(setOf("http", "tcp", "crypto"), protocols)
        assertFalse("Remote load must never allow file", "file" in protocols)
      }
    }
  }

  @Test fun remoteDirectLoadForbidsFileAndDisablesReferences() {
    val plan = PorticoMpvController.buildLoadPlan(
        source = "https://server.example:8443/v1/media/grant123/source",
        address = "http://127.0.0.1:41234/v1/media/grant123/source",
    )
    assertIsolation(plan, expectLocal = false, expectRefs = false)
    assertNull(plan.options["demuxer-lavf-format"])
  }

  @Test fun remoteRelayHlsLoadForbidsFileAndAllowsReferencesOnlyThroughLoopbackRelay() {
    val plan = PorticoMpvController.buildLoadPlan(
        source = "https://server.example:8443/v1/media/grant123/master.m3u8?token=x",
        address = "http://127.0.0.1:41234/v1/media/grant123/master.m3u8?token=x",
    )
    assertIsolation(plan, expectLocal = false, expectRefs = true)
    assertEquals("hls", plan.options["demuxer-lavf-format"])
    assertEquals("yes", plan.options["force-seekable"])
    assertEquals("yes", plan.options["demuxer-seekable-cache"])
  }

  @Test fun remoteLinearOpenedAtSetsLiveStartIndexWithoutFileProtocol() {
    val plan = PorticoMpvController.buildLoadPlan(
        source = "https://server.example:8443/v1/live/ch1/master.m3u8",
        address = "http://127.0.0.1:41234/v1/live/ch1/master.m3u8?at=12000",
        linear = true,
        linearOpenedAt = true,
    )
    assertIsolation(plan, expectLocal = false, expectRefs = true)
    assertTrue(plan.demuxerLavfO.endsWith(",live_start_index=0"))
    assertFalse("file" in plan.demuxerLavfO)
    assertEquals("no", plan.options["rebase-start-time"])
    assertEquals("yes", plan.options["demuxer-seekable-cache"])
    assertNull(plan.options["force-seekable"])
  }

  @Test fun remoteNonRelayM3u8NeverEnablesAccessReferences() {
    val plan = PorticoMpvController.buildLoadPlan(
        source = "https://untrusted.example/playlist.m3u8",
        address = "https://untrusted.example/playlist.m3u8",
    )
    assertIsolation(plan, expectLocal = false, expectRefs = false)
    assertNull(plan.options["demuxer-lavf-format"])
  }

  @Test fun localSingleFileLoadForbidsNetworkProtocolsAndDisablesReferences() {
    val plan = PorticoMpvController.buildLoadPlan(
        source = "file:///data/user/0/tv.getportico.app/no_backup/Downloads/dl1/movie.mkv",
        address = "/data/user/0/tv.getportico.app/no_backup/Downloads/dl1/movie.mkv",
        start = 42.5,
    )
    assertIsolation(plan, expectLocal = true, expectRefs = false)
    assertNull(plan.options["demuxer-lavf-format"])
    assertEquals("42.500", plan.options["start"])
  }

  @Test fun localEdlPlaylistAllowsReferencesWithFileProtocolOnly() {
    val plan = PorticoMpvController.buildLoadPlan(
        source = "file:///data/user/0/tv.getportico.app/no_backup/Downloads/dl1/part1.mkv",
        address = "edl:///data/user/0/tv.getportico.app/no_backup/Downloads/dl1/part1.mkv;/data/user/0/tv.getportico.app/no_backup/Downloads/dl1/part2.mkv",
    )
    assertIsolation(plan, expectLocal = true, expectRefs = true)
    assertNull(plan.options["demuxer-lavf-format"])
  }

  @Test fun encodeLoadOptionsLengthPrefixesCommaValuesForMpvLoadfile() {
    val remote = PorticoMpvController.buildLoadPlan(
        source = "https://server.example/v1/live/ch1/master.m3u8",
        address = "http://127.0.0.1:41234/v1/live/ch1/master.m3u8",
        linear = true,
        linearOpenedAt = true,
    )
    val encoded = PorticoMpvCore.encodeLoadOptions(remote.options)
    val expectedStream = "protocol_whitelist=%15%http,tcp,crypto"
    val expectedDemuxer = "protocol_whitelist=%15%http,tcp,crypto,live_start_index=0"
    assertTrue(encoded.contains("stream-lavf-o=%${expectedStream.length}%$expectedStream"))
    assertTrue(encoded.contains("demuxer-lavf-o=%${expectedDemuxer.length}%$expectedDemuxer"))

    val local = PorticoMpvController.buildLoadPlan(
        source = "file:///data/app/movie.mkv",
        address = "/data/app/movie.mkv",
    )
    val localEncoded = PorticoMpvCore.encodeLoadOptions(local.options)
    assertTrue(localEncoded.contains("stream-lavf-o=protocol_whitelist=file"))
    assertTrue(localEncoded.contains("demuxer-lavf-o=protocol_whitelist=file"))
  }
}
