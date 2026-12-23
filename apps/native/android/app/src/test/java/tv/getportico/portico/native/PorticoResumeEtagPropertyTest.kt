package tv.getportico.portico.native

import org.junit.Assert.*
import org.junit.Test

/** Property matrix verifying matchesResumeEtag aligns with resumeIfRangeHeader, so a resumed download accepts exactly the entity it asked for. */
class PorticoResumeEtagPropertyTest {
  @Test fun matchesResumeEtagAlwaysAcceptsExactIfRangeValidatorAndRejectsMismatches() {
    val digestLower = "a1b2c3d4".repeat(8)
    val digestUpper = digestLower.uppercase()
    val originalTag = "\"1048576-1710000000\""
    val otherStrong = "\"2097152-1710000999\""
    val digests = listOf("", digestLower, digestUpper)
    val savedEtags = listOf(
        "",
        "   ",
        "W/\"weak-etag\"",
        originalTag,
        "  $originalTag  ",
        "\"$digestLower\"",
        otherStrong,
    )

    for (digest in digests) {
      for (saved in savedEtags) {
        val header = resumeIfRangeHeader(digest, saved)
        if (header != null) {
          assertTrue(
              "206 response echoing If-Range ($header) must match for digest='$digest', saved='$saved'",
              matchesResumeEtag(header, digest, saved),
          )
          assertTrue(
              "Trimmed 206 ETag echoing If-Range ($header) must match",
              matchesResumeEtag("  $header  ", digest, saved),
          )
          assertFalse(
              "Mismatched 206 ETag must fail for digest='$digest', saved='$saved'",
              matchesResumeEtag("\"9999999-mismatched\"", digest, saved),
          )
        } else {
          assertFalse(
              "Unexpected strong ETag without validator must not match",
              matchesResumeEtag(originalTag, digest, saved),
          )
        }
        assertTrue(
            "Empty response ETag stays accepted for digest='$digest', saved='$saved'",
            matchesResumeEtag("", digest, saved),
        )
        assertTrue(
            "Null response ETag stays accepted for digest='$digest', saved='$saved'",
            matchesResumeEtag(null, digest, saved),
        )
      }
    }
  }

  @Test fun strongSavedEtagTakesPrecedenceOverExpectedDigestMatchingIfRange() {
    val digest = "a".repeat(64)
    val savedEtag = "\"1048576-1710000000\""
    assertEquals(savedEtag, resumeIfRangeHeader(digest, savedEtag))
    assertTrue(matchesResumeEtag(savedEtag, digest, savedEtag))
    assertFalse(matchesResumeEtag("\"$digest\"", digest, savedEtag))
  }
}
