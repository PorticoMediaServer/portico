package tv.getportico.portico.native

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PorticoCapabilityFactsTest {
  @Test
  fun dolbyVisionProfilesStayWithTheirReportedBaseCodec() {
    val reported = setOf(4, 5, 7, 8, 9, 10)
    for ((codec, expected) in listOf("hevc" to setOf(4, 5, 7, 8), "h264" to setOf(9), "av1" to setOf(10), "vp9" to emptySet())) {
      val decoder = PorticoVideoDecoder(codec)
      decoder.addDolbyVisionProfiles(reported)
      assertEquals(codec, expected, decoder.dolbyVision)
    }
    val hevc = PorticoVideoDecoder("hevc").apply { addDolbyVisionProfiles(setOf(10)) }
    assertTrue("an AV1-only Dolby Vision report cannot qualify HEVC", hevc.decodedRanges().isEmpty())
    val av1 = PorticoVideoDecoder("av1").apply { addDolbyVisionProfiles(setOf(8, 9)) }
    assertTrue("AV1 needs an actual profile 10 report", av1.decodedRanges().isEmpty())
    av1.addDolbyVisionProfiles(setOf(10))
    assertEquals(listOf("dolby_vision"), av1.decodedRanges())
  }

  @Test
  fun everyDolbyVisionDecoderPublishesItsDecodedRangeWithoutADisplayGate() {
    for ((codec, profile) in listOf("hevc" to 8, "h264" to 9, "av1" to 10)) {
      val decoder = PorticoVideoDecoder(codec)
      decoder.dolbyVision.add(profile)
      assertEquals(listOf("dolby_vision"), decoder.decodedRanges())
      decoder.hdr.add("hdr10")
      assertEquals(listOf("hdr10", "dolby_vision"), decoder.decodedRanges())
      decoder.hdr.add("dolby_vision")
      assertEquals("no duplicate range", 1, decoder.decodedRanges().count { it == "dolby_vision" })
    }
    assertTrue("no decoder evidence means no Dolby Vision claim", PorticoVideoDecoder("hevc").decodedRanges().isEmpty())
  }

  private fun decoder(width: Int, height: Int, hardware: Boolean = true) = PorticoVideoDecoder("hevc").apply {
    this.hardware = hardware
    maxWidth = width; maxHeight = height; maxFrameRate = 30; maxBitrate = 40_000_000
  }

  @Test
  fun largerDecoderNeverBorrowsTheSmallerDecodersProfilesOrLimits() {
    val large = decoder(3840, 2160).apply { profiles.add("main"); maxLevel = 153 }
    val small = decoder(1920, 1080).apply {
      profiles.add("main_10"); tenBit = true; hdr.add("hdr10")
      maxFrameRate = 120; maxLevel = 186; maxBitrate = 100_000_000
    }
    assertTrue(large.preferredOver(small))
    assertFalse(small.preferredOver(large))
    assertEquals(setOf("main"), large.profiles)
    assertEquals(153, large.maxLevel)
    assertEquals(40_000_000, large.maxBitrate)
    assertFalse(large.tenBit)
    assertTrue(large.decodedRanges().isEmpty())
  }

  @Test
  fun hardwareWinsOverSoftwareAndTiesPreferTheFasterSingleDecoder() {
    val chip = decoder(1920, 1080)
    val software = decoder(7680, 4320, hardware = false)
    assertTrue(chip.preferredOver(software))
    assertFalse(software.preferredOver(chip))
    assertTrue(decoder(1920, 1080).apply { maxFrameRate = 60 }.preferredOver(chip))
    assertTrue(decoder(1920, 1080).apply { maxBitrate = 80_000_000 }.preferredOver(chip))
    assertFalse(decoder(0, 0).preferredOver(null))
  }

  @Test
  fun dtsHdCarriesTheLosslessVariantsButNeverInventsDtsx() {
    val hd = PorticoCapabilityAudio.passthrough(listOf(AudioFormat.ENCODING_DTS_HD), 8).single()
    assertEquals("dts", hd.codec)
    assertEquals(8, hd.channels)
    assertEquals(listOf("dts_core", "dts_hd_hra", "dts_hd_ma"), hd.variants)
    assertTrue(hd.objectAudio.isEmpty())
    val core = PorticoCapabilityAudio.passthrough(listOf(AudioFormat.ENCODING_DTS), 8).single()
    assertEquals(listOf("dts_core"), core.variants)
    assertEquals(6, core.channels)
  }

  @Test
  fun uhdAddsDtsxAndKeepsItsObjectAudioSeparate() {
    for (uhd in listOf(AudioFormat.ENCODING_DTS_UHD_P1, AudioFormat.ENCODING_DTS_UHD_P2)) {
      val formats = PorticoCapabilityAudio.passthrough(listOf(AudioFormat.ENCODING_DTS, AudioFormat.ENCODING_DTS_HD, uhd), 8).single()
      assertEquals(listOf("dts_core", "dts_hd_hra", "dts_hd_ma", "dtsx"), formats.variants)
      assertEquals(listOf("dtsx"), formats.objectAudio)
    }
    val dolby = PorticoCapabilityAudio.passthrough(listOf(AudioFormat.ENCODING_E_AC3, AudioFormat.ENCODING_E_AC3_JOC), 6).single()
    assertEquals(listOf("atmos"), dolby.objectAudio)
    assertEquals(6, dolby.channels)
    assertTrue(dolby.variants.isEmpty())
  }

  @Test
  fun truehdAndDtsHdMaAdvertiseAtmosAndDtsxForShieldHdmiReceivers() {
    val truehd = PorticoCapabilityAudio.passthrough(listOf(AudioFormat.ENCODING_DOLBY_TRUEHD), 8).single()
    assertEquals("truehd", truehd.codec)
    assertEquals(8, truehd.channels)
    assertEquals(listOf("truehd", "truehd_atmos"), truehd.variants)
    assertEquals(listOf("atmos"), truehd.objectAudio)

    val dtsHdMa = PorticoCapabilityAudio.passthrough(listOf(AudioFormat.ENCODING_DTS_HD_MA), 8).single()
    assertEquals("dts", dtsHdMa.codec)
    assertEquals(8, dtsHdMa.channels)
    assertEquals(listOf("dts_core", "dts_hd_ma", "dtsx"), dtsHdMa.variants)
    assertEquals(listOf("dtsx"), dtsHdMa.objectAudio)
  }

  @Test
  fun audioSampleRateFactsReportHonestRequestedAndOpenedRates() {
    val usbRoute = PorticoAudioSampleRate.RouteFacts(
      deviceId = 7,
      deviceType = AudioDeviceInfo.TYPE_USB_DEVICE,
      deviceName = "USB DAC",
      sampleRates = listOf(48_000, 96_000),
      ratesKnown = true,
      preferredSampleRate = 48_000,
    )
    val matched = PorticoAudioSampleRate.facts(
      mode = PorticoAudioSampleRate.SMART,
      sourceRate = 96_000,
      route = usbRoute,
      openedSampleRate = 96_000,
    )
    assertEquals(true, matched["modeImplemented"])
    assertEquals(96_000, matched["requestedSampleRate"])
    assertEquals(96_000, matched["outputSampleRate"])
    assertEquals(true, matched["openedSampleRateKnown"])
    assertEquals(true, matched["sampleRateMatched"])

    val speakerRoute = PorticoAudioSampleRate.RouteFacts(
      deviceId = 1,
      deviceType = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
      deviceName = "Speaker",
      sampleRates = listOf(48_000),
      ratesKnown = true,
      preferredSampleRate = 48_000,
    )
    val unknown = PorticoAudioSampleRate.facts(
      mode = PorticoAudioSampleRate.SMART,
      sourceRate = 96_000,
      route = speakerRoute,
      openedSampleRate = 0,
    )
    assertEquals(false, unknown["modeImplemented"])
    assertEquals(48_000, unknown["requestedSampleRate"])
    assertEquals(false, unknown["openedSampleRateKnown"])
    assertEquals(false, unknown["sampleRateMatched"])
  }

  private val speaker = PorticoOutputDevice(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, listOf(2), emptyList())
  private val optical = PorticoOutputDevice(AudioDeviceInfo.TYPE_LINE_DIGITAL, listOf(6), listOf(AudioFormat.ENCODING_AC3, AudioFormat.ENCODING_DTS))
  private val hdmi = PorticoHdmiPlug(8, listOf(AudioFormat.ENCODING_E_AC3, AudioFormat.ENCODING_DTS_HD))

  @Test
  fun opticalBeatsTheListedSpeakerAndUsesOnlyItsOwnEncodings() {
    val output = PorticoCapabilityAudio.output(listOf(speaker, optical), television = true, hdmi = hdmi)
    assertEquals("optical", output.route)
    assertTrue(output.digital)
    assertEquals(optical.encodings, output.encodings)
    assertEquals(6, output.channels)
    assertEquals(setOf("ac3", "dts"), PorticoCapabilityAudio.passthrough(output.encodings, output.channels).map { it.codec }.toSet())
  }

  @Test
  fun unlistedHdmiSinkIsTheSameOutputForRouteAndPassthrough() {
    val output = PorticoCapabilityAudio.output(listOf(speaker), television = true, hdmi = hdmi)
    assertEquals("hdmi", output.route)
    assertTrue(output.digital)
    assertEquals(8, output.channels)
    assertEquals(hdmi.encodings, output.encodings)
    assertTrue(PorticoCapabilityAudio.passthrough(output.encodings, output.channels).any { "dts_hd_ma" in it.variants })
    assertEquals("speaker", PorticoCapabilityAudio.output(listOf(speaker), television = false, hdmi = hdmi).route)
  }

  @Test
  fun headphonesBluetoothAndUsbKeepTheHdmiFallbackOut() {
    for (type in listOf(AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_USB_HEADSET)) {
      val output = PorticoCapabilityAudio.output(listOf(speaker, optical, PorticoOutputDevice(type, listOf(2), emptyList())), television = true, hdmi = hdmi)
      assertFalse(output.digital)
      assertTrue(output.encodings.isEmpty())
    }
    assertFalse(PorticoCapabilityAudio.output(emptyList(), television = true, hdmi = null).digital)
  }

  @Test
  fun brokenAmlogicMpeg2HardwareDecodersAreExcludedWithoutAffectingSoftwareOrOtherCodecs() {
    assertTrue(PorticoVideoCodecs.isBrokenHardwareDecoder("c2.amlogic.mpeg2.decoder", "video/mpeg2"))
    assertTrue(PorticoVideoCodecs.isBrokenHardwareDecoder("C2.AMLOGIC.MPEG2.DECODER", "VIDEO/MPEG2"))
    assertTrue(PorticoVideoCodecs.isBrokenHardwareDecoder("OMX.amlogic.mpeg2.decoder.awesome", "video/mpeg2"))
    assertFalse(PorticoVideoCodecs.isBrokenHardwareDecoder("c2.android.mpeg2.decoder", "video/mpeg2"))
    assertFalse(PorticoVideoCodecs.isBrokenHardwareDecoder("OMX.google.mpeg2.decoder", "video/mpeg2"))
    assertFalse(PorticoVideoCodecs.isBrokenHardwareDecoder("c2.amlogic.avc.decoder", "video/avc"))
    assertFalse(PorticoVideoCodecs.isBrokenHardwareDecoder("c2.amlogic.hevc.decoder", "video/hevc"))
    assertFalse(PorticoVideoCodecs.isBrokenHardwareDecoder("c2.amlogic.mpeg2.decoder", "video/avc"))
    assertFalse(PorticoVideoCodecs.isBrokenHardwareDecoder(null, "video/mpeg2"))
  }

  @Test
  fun media3SubtitleCapabilitiesAdvertiseBitmapKindsAndDynamicAssNeverMpvOrSsa() {
    val withoutLibass = PorticoMedia3BitmapSubtitles.capabilityRenderingKinds(libassAvailable = false)
    assertEquals(listOf("text", "pgs", "vobsub", "dvb"), withoutLibass)
    assertFalse("ass must only be advertised when native libass is available", "ass" in withoutLibass)
    assertFalse("ssa is not in server subtitleRenderingDomain", "ssa" in withoutLibass)
    assertFalse("mpv must never be advertised", "mpv" in withoutLibass)

    val withLibass = PorticoMedia3BitmapSubtitles.capabilityRenderingKinds(libassAvailable = true)
    assertEquals(listOf("text", "pgs", "vobsub", "dvb", "ass"), withLibass)
    assertFalse("ssa is not in server subtitleRenderingDomain", "ssa" in withLibass)
    assertFalse("mpv must never be advertised", "mpv" in withLibass)
  }

  @Test
  fun videoCapabilitiesProbeReflectsVerifiedLimitsAndFallsBackConservativelyTo1080p30() {
    // Verified 4K60 decoder keeps real probed values
    val uhd = PorticoVideoCapabilitiesProbe.resolve(
        supportedWidthsUpper = 3840,
        supportedHeightsUpper = 2160,
        supportedFrameRatesUpper = 240,
        heightForWidth = { 2160 },
        isSizeSupported = { w, h -> w <= 3840 && h <= 2160 },
        frameRateForSize = { _, _ -> 60 },
    )
    assertEquals(PorticoVideoCeiling(3840, 2160, 60), uhd)

    // Unverified top width falls back to largest verified standard size (1080p60), never invents 4K60
    val hdOnly = PorticoVideoCapabilitiesProbe.resolve(
        supportedWidthsUpper = 4096,
        supportedHeightsUpper = 2160,
        supportedFrameRatesUpper = 240,
        heightForWidth = { throw IllegalArgumentException("unsupported") },
        isSizeSupported = { w, h -> w <= 1920 && h <= 1080 },
        frameRateForSize = { _, _ -> 60 },
    )
    assertEquals(PorticoVideoCeiling(1920, 1080, 60), hdOnly)

    // Failed frameRateForSize never copies tiny-frame supportedFrameRatesUpper (960fps)
    val fpsFailed = PorticoVideoCapabilitiesProbe.resolve(
        supportedWidthsUpper = 3840,
        supportedHeightsUpper = 2160,
        supportedFrameRatesUpper = 960,
        heightForWidth = { 2160 },
        isSizeSupported = { w, h -> w == 3840 && h == 2160 },
        frameRateForSize = { _, _ -> throw IllegalArgumentException("no fps") },
    )
    assertEquals(PorticoVideoCeiling(3840, 2160, 30), fpsFailed)

    // Complete probe failure falls back conservatively to 1080p30, never 4K60
    val failed = PorticoVideoCapabilitiesProbe.resolve(
        supportedWidthsUpper = 4096,
        supportedHeightsUpper = 2160,
        supportedFrameRatesUpper = 120,
        heightForWidth = { throw IllegalStateException("broken hal") },
        isSizeSupported = { _, _ -> false },
        frameRateForSize = { _, _ -> null },
    )
    assertEquals(PorticoVideoCeiling(1920, 1080, 30), failed)
  }

  @Test
  fun hdr10PlusRequiresBothDisplayAndCodecSupport() {
    val hevcHdr10Plus = PorticoVideoDecoder("hevc").apply {
      hdr.add("hdr10"); hdr.add("hdr10plus"); hdr.add("hlg")
    }
    val hevcHdr10Only = PorticoVideoDecoder("hevc").apply {
      hdr.add("hdr10"); hdr.add("hlg")
    }

    // Both display and codec report HDR10+ -> allowed
    val bothAllowed = PorticoCapabilityHdr.allowHdr10Plus(listOf("hdr10", "hdr10plus"), listOf(hevcHdr10Plus))
    assertTrue(bothAllowed)
    assertEquals(listOf("hdr10", "hdr10plus"), PorticoCapabilityHdr.filterDisplayHdr(listOf("hdr10", "hdr10plus"), bothAllowed))
    assertTrue("hdr10plus" in hevcHdr10Plus.decodedRanges(bothAllowed))

    // Display reports HDR10+ but codec does not -> stripped from display
    val displayOnly = PorticoCapabilityHdr.allowHdr10Plus(listOf("hdr10", "hdr10plus"), listOf(hevcHdr10Only))
    assertFalse(displayOnly)
    assertEquals(listOf("hdr10"), PorticoCapabilityHdr.filterDisplayHdr(listOf("hdr10", "hdr10plus"), displayOnly))
    assertFalse("hdr10plus" in hevcHdr10Only.decodedRanges(displayOnly))

    // Codec reports HDR10+ but display does not -> stripped from codec
    val codecOnly = PorticoCapabilityHdr.allowHdr10Plus(listOf("hdr10", "hlg"), listOf(hevcHdr10Plus))
    assertFalse(codecOnly)
    assertEquals(listOf("hdr10", "hlg"), PorticoCapabilityHdr.filterDisplayHdr(listOf("hdr10", "hlg"), codecOnly))
    assertFalse("hdr10plus" in hevcHdr10Plus.decodedRanges(codecOnly))
    assertTrue("hdr10" in hevcHdr10Plus.decodedRanges(codecOnly))
  }

  @Test
  fun ffmpegAudioCapabilitiesAdvertiseOnlyPatentCleanCodecsBoundedByOutputChannels() {
    val mediaCodecOnly = mapOf("aac" to 8, "mp3" to 2)

    // When LGPL FFmpeg audio is unavailable, capabilities stay strictly MediaCodec-only
    val withoutFfmpeg = PorticoCapabilityAudio.mergeAudioDecoders(
        mediaCodecDecoders = mediaCodecOnly,
        ffmpegAvailable = false,
        maxOutputChannels = 8,
    )
    assertEquals(mediaCodecOnly, withoutFfmpeg)
    assertFalse("ac3" in withoutFfmpeg)
    assertFalse("alac" in withoutFfmpeg)

    // When LGPL FFmpeg audio is available on an 8-channel HDMI sink:
    val withFfmpegHdmi = PorticoCapabilityAudio.mergeAudioDecoders(
        mediaCodecDecoders = mediaCodecOnly,
        ffmpegAvailable = true,
        maxOutputChannels = 8,
    )
    assertEquals(8, withFfmpegHdmi["aac"])
    assertEquals(6, withFfmpegHdmi["ac3"])
    assertEquals(8, withFfmpegHdmi["alac"])
    assertEquals(8, withFfmpegHdmi["flac"])
    assertEquals(8, withFfmpegHdmi["opus"])
    assertEquals(8, withFfmpegHdmi["vorbis"])
    assertEquals(2, withFfmpegHdmi["mp2"])
    assertEquals(2, withFfmpegHdmi["mp3"])
    assertEquals(8, withFfmpegHdmi["pcm"])

    // Patented software decoders MUST NEVER be added by LGPL FFmpeg capabilities
    for (forbidden in listOf("eac3", "truehd", "mlp", "dts", "dca")) {
      assertFalse("$forbidden must NEVER be advertised from LGPL FFmpeg", forbidden in withFfmpegHdmi)
    }

    // Stereo phone speaker keeps decoder source channel capacity (matching MediaCodec semantics)
    // because PorticoFfmpegAudioDecoder downmixes 5.1/7.1 sources cleanly to stereo PCM.
    val withFfmpegStereo = PorticoCapabilityAudio.mergeAudioDecoders(
        mediaCodecDecoders = mediaCodecOnly,
        ffmpegAvailable = true,
        maxOutputChannels = 2,
    )
    assertEquals(6, withFfmpegStereo["ac3"])
    assertEquals(8, withFfmpegStereo["alac"])
    assertEquals(8, withFfmpegStereo["flac"])
    assertEquals(8, withFfmpegStereo["pcm"])
    assertFalse("eac3" in withFfmpegStereo)
    assertFalse("truehd" in withFfmpegStereo)
    assertFalse("dts" in withFfmpegStereo)
  }

  @Test
  fun libassAvailabilityReportsFalseOnJvmAndHonorsOverride() {
    try {
      tv.getportico.portico.media.PorticoLibassNative.setAvailabilityOverrideForTest(null)
      assertFalse(tv.getportico.portico.media.PorticoLibassNative.isAvailable())
      tv.getportico.portico.media.PorticoLibassNative.setAvailabilityOverrideForTest(true)
      assertTrue(tv.getportico.portico.media.PorticoLibassNative.isAvailable())
      tv.getportico.portico.media.PorticoLibassNative.setAvailabilityOverrideForTest(false)
      assertFalse(tv.getportico.portico.media.PorticoLibassNative.isAvailable())
    } finally {
      tv.getportico.portico.media.PorticoLibassNative.setAvailabilityOverrideForTest(null)
    }
  }

  @Test
  fun codecCapabilityScanIsCachedOncePerProcessAndRetriesAfterFailure() {
    PorticoCapabilities.resetCodecCacheForTest()
    try {
      var scans = 0
      // A failed scan returns empty without poisoning the cache.
      val failed = PorticoCapabilities.getOrComputeCodecScan {
        scans++
        null
      }
      assertTrue(failed.videoDecoders.isEmpty())
      assertTrue(failed.audioDecoders.isEmpty())
      assertEquals(1, scans)

      val expected = PorticoCapabilities.CachedCodecScan(
          videoDecoders = listOf(decoder(3840, 2160)),
          audioDecoders = mapOf("aac" to 8, "opus" to 6),
      )
      val first = PorticoCapabilities.getOrComputeCodecScan {
        scans++
        expected
      }
      val second = PorticoCapabilities.getOrComputeCodecScan {
        scans++
        error("cache hit must not rescan MediaCodecList")
      }
      assertEquals(2, scans)
      assertEquals(expected, first)
      assertEquals(expected, second)
    } finally {
      PorticoCapabilities.resetCodecCacheForTest()
    }
  }
}
