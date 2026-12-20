package tv.getportico.portico.native

import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PorticoMedia3AudioMatchTest {
  private fun candidate(
    tag: String,
    id: String? = null,
    language: String? = null,
    mime: String? = null,
    channels: Int = Format.NO_VALUE,
  ): PorticoMedia3AudioMatch.Candidate<String> = PorticoMedia3AudioMatch.Candidate(
      payload = tag,
      id = id,
      language = language,
      sampleMimeType = mime,
      channelCount = channels,
  )

  @Test
  fun singleAudioMpegTsMatchesWithoutIndexingByRawStreamIndex() {
    val tracks = listOf(candidate("ts-257", id = "1/257", language = "eng", mime = MimeTypes.AUDIO_AC3, channels = 6))

    // With full options metadata (video=0, audio=1 => streamIndex=1, audioOrdinal=0)
    val verified = PorticoMedia3AudioMatch.match(
        tracks,
        PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 1, language = "eng", codec = "ac3", channels = 6),
    )
    assertEquals(PorticoMedia3AudioMatch.Result.Matched("ts-257", "ordinal_verified"), verified)

    // Even without options metadata, a single-audio TS never fails by looking up flat[1]
    val bare = PorticoMedia3AudioMatch.match(tracks, PorticoMedia3AudioMatch.Request(streamIndex = 1))
    assertEquals(PorticoMedia3AudioMatch.Result.Matched("ts-257", "single_track"), bare)
  }

  @Test
  fun multiAudioMpegTsSelectsExactOrdinalAndRecoversFromReorderedPmt() {
    val tracks = listOf(
        candidate("ts-257-en", id = "1/257", language = "en", mime = MimeTypes.AUDIO_AC3, channels = 6),
        candidate("ts-258-es", id = "1/258", language = "es", mime = MimeTypes.AUDIO_AC3, channels = 2),
    )

    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("ts-257-en", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 2, language = "eng", codec = "ac3", channels = 6),
        ),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("ts-258-es", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 2, language = "spa", codec = "ac3", channels = 2),
        ),
    )

    // PMT order reversed relative to server probe order: ordinal 0 has Spanish, so verification
    // rejects it and unique metadata match locates English at index 1 instead of playing Spanish.
    val reordered = listOf(tracks[1], tracks[0])
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("ts-257-en", "metadata_exact"),
        PorticoMedia3AudioMatch.match(
            reordered,
            PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 2, language = "eng", codec = "ac3", channels = 6),
        ),
    )
  }

  @Test
  fun remuxedMkvWithNonSequentialTrackNumbersNeverMatchesFormatIdAgainstStreamIndex() {
    // Track 0 has Matroska TrackNumber "2" (equal to streamIndex=2 of Track 1!), Track 1 has "5".
    val tracks = listOf(
        candidate("mkv-en-dts", id = "2", language = "eng", mime = MimeTypes.AUDIO_DTS_HD, channels = 6),
        candidate("mkv-fr-ac3", id = "5", language = "fre", mime = MimeTypes.AUDIO_AC3, channels = 6),
    )

    val result = PorticoMedia3AudioMatch.match(
        tracks,
        PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 2, language = "fra", codec = "ac3", channels = 6),
    )
    assertEquals(PorticoMedia3AudioMatch.Result.Matched("mkv-fr-ac3", "ordinal_verified"), result)
  }

  @Test
  fun mp4WithTimecodeTrackShiftingTkhdIdMatchesByOrdinalAndMetadata() {
    // video tkhd.id=1, tmcd tkhd.id=2, audio0 tkhd.id=3, audio1 tkhd.id=4
    val tracks = listOf(
        candidate("mp4-en", id = "3", language = "en", mime = MimeTypes.AUDIO_AAC, channels = 2),
        candidate("mp4-ja", id = "4", language = "ja", mime = MimeTypes.AUDIO_AAC, channels = 2),
    )

    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("mp4-en", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 2, language = "en-US", codec = "aac", channels = 2),
        ),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("mp4-ja", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 2, language = "jpn", codec = "aac", channels = 2),
        ),
    )
  }

  @Test
  fun countMismatchUsesUniqueMetadataMatchAndReturnsUnmappedWhenMissingOrAmbiguous() {
    // Server saw 3 tracks [0: TrueHD en 8ch, 1: AC-3 en 6ch, 2: AC-3 es 2ch], Media3 exposed 2.
    val exposed = listOf(
        candidate("ac3-en", id = "2", language = "eng", mime = MimeTypes.AUDIO_AC3, channels = 6),
        candidate("ac3-es", id = "3", language = "spa", mime = MimeTypes.AUDIO_AC3, channels = 2),
    )

    // Present track (ordinal 1 in server, index 0 in Media3) resolves uniquely by metadata.
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("ac3-en", "metadata_exact"),
        PorticoMedia3AudioMatch.match(
            exposed,
            PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 3, language = "eng", codec = "ac3", channels = 6),
        ),
    )

    // Dropped TrueHD track returns Unmapped instead of silently playing AC-3.
    val missing = PorticoMedia3AudioMatch.match(
        exposed,
        PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 3, language = "eng", codec = "truehd", channels = 8),
    )
    assertTrue("expected Unmapped for missing TrueHD, got $missing", missing is PorticoMedia3AudioMatch.Result.Unmapped)

    // Two indistinguishable English AC-3 5.1 tracks (Main + Commentary) with count mismatch must
    // return Unmapped rather than guessing.
    val ambiguous = listOf(
        candidate("main", id = "2", language = "en", mime = MimeTypes.AUDIO_AC3, channels = 6),
        candidate("commentary", id = "3", language = "en", mime = MimeTypes.AUDIO_AC3, channels = 6),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Unmapped("ambiguous_metadata"),
        PorticoMedia3AudioMatch.match(
            ambiguous,
            PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 3, language = "eng", codec = "ac3", channels = 6),
        ),
    )

    // Multi-audio container with no ordinal or metadata returns Unmapped instead of indexing by streamIndex.
    assertEquals(
        PorticoMedia3AudioMatch.Result.Unmapped("missing_metadata"),
        PorticoMedia3AudioMatch.match(exposed, PorticoMedia3AudioMatch.Request(streamIndex = 1)),
    )
  }

  @Test
  fun atmosJocChannelsAndUnknownTsChannelCountMatchCleanly() {
    val joc = listOf(
        candidate("eac3-joc", id = "1/257", language = "en", mime = MimeTypes.AUDIO_E_AC3_JOC, channels = 16),
        candidate("ts-no-ch", id = "1/258", language = "es", mime = MimeTypes.AUDIO_AC3, channels = Format.NO_VALUE),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("eac3-joc", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            joc,
            PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 2, language = "eng", codec = "eac3", channels = 6),
        ),
    )
    // Relaxed metadata match handles TS tracks where Media3 has not yet populated channelCount.
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("ts-no-ch", "metadata_unique"),
        PorticoMedia3AudioMatch.match(
            joc,
            PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 2, audioCount = 3, language = "spa", codec = "ac3", channels = 2),
        ),
    )
  }

  @Test
  fun parseRequestValidatesWireFields() {
    val parsed = PorticoMedia3AudioMatch.parseRequest(mapOf(
        "revision" to 4.0,
        "streamIndex" to 2.0,
        "audioOrdinal" to 1.0,
        "audioCount" to 3.0,
        "language" to " spa ",
        "codec" to "eac3",
        "channels" to 6.0,
    ))
    assertEquals(
        PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 3, language = "spa", codec = "eac3", channels = 6),
        parsed,
    )
    assertNull(PorticoMedia3AudioMatch.parseRequest(mapOf("streamIndex" to -1.0)))
    assertNull(PorticoMedia3AudioMatch.parseRequest(mapOf("streamIndex" to 65536.0)))
    assertNull(PorticoMedia3AudioMatch.parseRequest(emptyMap<String, Any?>()))
  }

  @Test
  fun iso6392AndMacrolanguageNormalizationAndChannelDifferencesNeverVetoValidOrdinalMatches() {
    // Slovak (slk -> sk), Indonesian (ind -> ms-ind), Norwegian Bokmal (nob -> no-nob), plus DTS-HD core 6ch vs ffprobe 8ch.
    val tracks = listOf(
        candidate("sk-track", id = "1", language = "sk", mime = MimeTypes.AUDIO_AC3, channels = 6),
        candidate("id-track", id = "2", language = "ms-ind", mime = MimeTypes.AUDIO_AAC, channels = 2),
        candidate("nb-track", id = "3", language = "no-nob", mime = MimeTypes.AUDIO_DTS_HD, channels = 6),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("sk-track", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 1, audioOrdinal = 0, audioCount = 3, language = "slk", codec = "ac3", channels = 6),
        ),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("id-track", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 2, audioOrdinal = 1, audioCount = 3, language = "ind", codec = "aac", channels = 2),
        ),
    )
    assertEquals(
        PorticoMedia3AudioMatch.Result.Matched("nb-track", "ordinal_verified"),
        PorticoMedia3AudioMatch.match(
            tracks,
            PorticoMedia3AudioMatch.Request(streamIndex = 3, audioOrdinal = 2, audioCount = 3, language = "nob", codec = "dts", channels = 8),
        ),
    )
  }
}
