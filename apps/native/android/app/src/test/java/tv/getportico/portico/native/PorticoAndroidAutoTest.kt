@file:OptIn(UnstableApi::class)

package tv.getportico.portico.native

import android.content.Context
import android.os.Looper
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionError
import java.io.File
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/** Unit tests for Android Auto MediaLibraryService browsing, offline downloads, voice search, and security. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class PorticoAndroidAutoTest {
  @get:Rule val temporary = TemporaryFolder()

  private lateinit var context: Context
  private lateinit var storageDir: File
  private var activeSnapshot: PorticoCarAudioCatalog.ActiveAudioSnapshot? = null
  private val played = ArrayList<PorticoCarAudioCatalog.Entry>()

  @Before fun setUp() {
    context = RuntimeEnvironment.getApplication()
    storageDir = temporary.newFolder("car-storage")
    activeSnapshot = null
    played.clear()
    PorticoAutoCallerPolicy.televisionOverride = false
  }

  @After fun tearDown() {
    PorticoAutoCallerPolicy.televisionOverride = null
  }

  private fun catalog(): PorticoCarAudioCatalog =
      PorticoCarAudioCatalog(context, storageDir) { activeSnapshot }

  private fun writeDownloadManifest(
      entries: Map<String, Map<String, Any?>>,
      resumeByOwner: Map<String, Map<String, Double>> = emptyMap(),
  ) {
    val downloadsDir = File(storageDir, "Downloads").apply { mkdirs() }
    for ((id, row) in entries) {
      val dir = File(downloadsDir, id).apply { mkdirs() }
      val fileName = (row["file"] as? String) ?: "audio.m4b"
      if (row["state"] == "ready") {
        File(dir, fileName).writeBytes(ByteArray(32) { 1 })
      }
    }
    File(downloadsDir, "manifest.json").writeText(PorticoListeningOwner.json(entries), Charsets.UTF_8)
    if (resumeByOwner.isNotEmpty()) {
      val state = mapOf("version" to 3, "resume" to resumeByOwner)
      File(downloadsDir, "state.json").writeText(PorticoListeningOwner.json(state), Charsets.UTF_8)
    }
  }

  private fun readyDownloadRow(
      id: String,
      itemId: String,
      title: String,
      artist: String,
      album: String,
      kind: String,
      durationSeconds: Double = 3600.0,
      fileName: String = "audio.m4b",
      state: String = "ready",
      owner: String = "viewer-1",
      contentType: String = "audio/mp4",
  ): Map<String, Any?> {
    val meta = PorticoListeningOwner.json(mapOf(
        "owner" to owner,
        "kind" to kind,
        "title" to mapOf(
            "kind" to kind,
            "title" to title,
            "artist" to artist,
            "parentTitle" to album,
            "durationSeconds" to durationSeconds,
        ),
    ))
    return mapOf(
        "id" to id,
        "itemId" to itemId,
        "title" to title,
        "subtitle" to artist,
        "state" to state,
        "sha256" to "a".repeat(64),
        "bytes" to 1024.0,
        "file" to fileName,
        "contentType" to contentType,
        "grantUrl" to "https://secret.example.invalid/token=PRIVATE_SECRET",
        "addedAt" to 1_700_000_000_000.0,
        "meta" to meta,
    )
  }

  @Test fun libraryRootAndCategoriesMatchCarLayout() {
    val cat = catalog()
    val root = cat.rootMediaItem()
    assertEquals(PorticoCarAudioCatalog.ROOT_ID, root.mediaId)
    assertEquals(true, root.mediaMetadata.isBrowsable)
    assertEquals(false, root.mediaMetadata.isPlayable)

    val extras = cat.rootLibraryExtras()
    assertTrue(extras.getBoolean(PorticoCarAudioCatalog.EXTRA_CONTENT_STYLE_SUPPORTED))
    assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM, extras.getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE))
    assertTrue(extras.getBoolean(PorticoCarAudioCatalog.EXTRA_SEARCH_SUPPORTED))

    val categories = cat.childrenOf(PorticoCarAudioCatalog.ROOT_ID)
    assertNotNull(categories)
    assertEquals(
        listOf(
            PorticoCarAudioCatalog.CONTINUE_ID,
            PorticoCarAudioCatalog.DOWNLOADS_ID,
            PorticoCarAudioCatalog.AUDIOBOOKS_ID,
            PorticoCarAudioCatalog.MUSIC_ID,
        ),
        categories!!.map { it.mediaId },
    )
    assertEquals(
        listOf("Continue Listening", "Downloads", "Audiobooks", "Music"),
        categories.map { it.mediaMetadata.title?.toString() },
    )
    assertTrue(categories.all { it.mediaMetadata.isBrowsable == true && it.mediaMetadata.isPlayable == false })
    assertNull(cat.childrenOf("unknown_node"))
  }

  @Test fun downloadsListIncludesOnlyReadyAudioAndPreservesAudiobookResumeWithoutLeakingTokens() {
    writeDownloadManifest(
        entries = mapOf(
            "dl-book" to readyDownloadRow(
                id = "dl-book", itemId = "book-1", title = "Project Hail Mary",
                artist = "Andy Weir", album = "Project Hail Mary", kind = "audiobook_file", durationSeconds = 54000.0,
            ),
            "dl-song" to readyDownloadRow(
                id = "dl-song", itemId = "song-1", title = "Time",
                artist = "Pink Floyd", album = "The Dark Side of the Moon", kind = "song", durationSeconds = 420.0, fileName = "time.flac",
            ),
            "dl-movie" to readyDownloadRow(
                id = "dl-movie", itemId = "movie-1", title = "Blade Runner",
                artist = "Ridley Scott", album = "", kind = "movie", durationSeconds = 7000.0, fileName = "movie.mkv", contentType = "video/x-matroska",
            ),
            "dl-ebook" to readyDownloadRow(
                id = "dl-ebook", itemId = "ebook-1", title = "Foundation",
                artist = "Isaac Asimov", album = "", kind = "ebook", durationSeconds = 0.0, fileName = "book.epub", contentType = "application/epub+zip",
            ),
            "dl-paused" to readyDownloadRow(
                id = "dl-paused", itemId = "song-2", title = "Unfinished Track",
                artist = "Artist", album = "Album", kind = "song", state = "paused",
            ),
        ),
        resumeByOwner = mapOf("viewer-1" to mapOf("book-1" to 1234.5)),
    )

    val cat = catalog()
    val downloads = cat.childrenOf(PorticoCarAudioCatalog.DOWNLOADS_ID)!!
    assertEquals(listOf("portico_download:dl-book", "portico_download:dl-song"), downloads.map { it.mediaId })

    val bookItem = downloads.first()
    assertEquals("Project Hail Mary", bookItem.mediaMetadata.title?.toString())
    assertEquals("Andy Weir", bookItem.mediaMetadata.artist?.toString())
    assertEquals(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK_CHAPTER, bookItem.mediaMetadata.mediaType)
    assertEquals(true, bookItem.mediaMetadata.isPlayable)

    // Verify resume progress metadata is exposed, and no tokens/URLs/paths leak into extras.
    val extras = bookItem.mediaMetadata.extras
    assertNotNull(extras)
    assertEquals(MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_PARTIALLY_PLAYED, extras!!.getInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS))
    val keys = extras.keySet()
    assertFalse(keys.any { it.contains("token", ignoreCase = true) || it.contains("grant", ignoreCase = true) || it.contains("path", ignoreCase = true) })
    for (key in keys) {
      val value = extras.get(key)?.toString().orEmpty()
      assertFalse("leaked private grant URL", value.contains("PRIVATE_SECRET"))
    }

    // Downloaded audiobook with saved resume appears in Continue Listening even offline.
    val continuing = cat.childrenOf(PorticoCarAudioCatalog.CONTINUE_ID)!!
    assertEquals(listOf("portico_download:dl-book"), continuing.map { it.mediaId })

    // Offline audiobooks and music populate their respective tabs too.
    assertEquals(listOf("portico_download:dl-book"), cat.childrenOf(PorticoCarAudioCatalog.AUDIOBOOKS_ID)!!.map { it.mediaId })
    assertEquals(listOf("portico_download:dl-song"), cat.childrenOf(PorticoCarAudioCatalog.MUSIC_ID)!!.map { it.mediaId })

    val entry = cat.entryById("portico_download:dl-book")!!
    assertEquals(1_234_500L, entry.resumePositionMs)
    assertNotNull(entry.localFileUri)
  }

  @Test fun activeSessionAndSyncedCatalogPopulateCategoriesAndContainers() {
    activeSnapshot = PorticoCarAudioCatalog.ActiveAudioSnapshot(
        itemId = "active-book",
        title = "Dune",
        subtitle = "Frank Herbert",
        album = "Dune Chronicles",
        kind = PorticoCarAudioCatalog.AudioKind.AUDIOBOOK,
        durationMs = 72_000_000L,
        positionMs = 3_600_000L,
        playbackRate = 1.5f,
        artworkBytes = null,
    )
    PorticoCarAudioCatalog.saveSnapshotSync(
        storageDir,
        mapOf(
            "continueListening" to listOf(
                mapOf("itemId" to "active-book", "title" to "Dune", "subtitle" to "Frank Herbert", "kind" to "audiobook_file"),
                mapOf("itemId" to "book-2", "title" to "Children of Time", "subtitle" to "Adrian Tchaikovsky", "kind" to "audiobook_file", "durationSeconds" to 58000.0, "resumePositionSeconds" to 900.0),
            ),
            "audiobooks" to listOf(
                mapOf("itemId" to "book-2", "title" to "Children of Time", "subtitle" to "Adrian Tchaikovsky", "kind" to "audiobook_file"),
            ),
            "music" to listOf(
                mapOf(
                    "itemId" to "album-1",
                    "title" to "Random Access Memories",
                    "subtitle" to "Daft Punk",
                    "kind" to "album",
                    "browsable" to true,
                    "children" to listOf(
                        mapOf("itemId" to "track-1", "title" to "Give Life Back to Music", "subtitle" to "Daft Punk", "album" to "Random Access Memories", "kind" to "song"),
                        mapOf("itemId" to "track-2", "title" to "Giorgio by Moroder", "subtitle" to "Daft Punk", "album" to "Random Access Memories", "kind" to "song"),
                    ),
                ),
            ),
        ),
    )

    val cat = catalog()
    val continuing = cat.childrenOf(PorticoCarAudioCatalog.CONTINUE_ID)!!
    assertEquals(listOf("portico_item:active-book", "portico_item:book-2"), continuing.map { it.mediaId })

    val music = cat.childrenOf(PorticoCarAudioCatalog.MUSIC_ID)!!
    assertEquals(1, music.size)
    assertEquals("portico_container:album-1", music[0].mediaId)
    assertEquals(true, music[0].mediaMetadata.isBrowsable)

    val tracks = cat.childrenOf("portico_container:album-1")!!
    assertEquals(listOf("portico_item:track-1", "portico_item:track-2"), tracks.map { it.mediaId })

    // Pagination works cleanly.
    val page1 = cat.childrenOf("portico_container:album-1", page = 1, pageSize = 1)!!
    assertEquals(listOf("portico_item:track-2"), page1.map { it.mediaId })
  }

  @Test fun voiceSearchFindsMatchesAcrossAudiobooksMusicAndDownloadsWithDiacritics() {
    writeDownloadManifest(
        entries = mapOf(
            "dl-cafe" to readyDownloadRow(
                id = "dl-cafe", itemId = "song-cafe", title = "Café del Mar",
                artist = "Energy 52", album = "Ibiza Classics", kind = "song", fileName = "cafe.mp3",
            ),
        ),
    )
    PorticoCarAudioCatalog.saveSnapshotSync(
        storageDir,
        mapOf(
            "audiobooks" to listOf(
                mapOf("itemId" to "book-dune", "title" to "Dune", "subtitle" to "Frank Herbert", "kind" to "audiobook_file"),
                mapOf("itemId" to "book-dune-messiah", "title" to "Dune Messiah", "subtitle" to "Frank Herbert", "kind" to "audiobook_file"),
            ),
            "music" to listOf(
                mapOf(
                    "itemId" to "album-2",
                    "title" to "Discovery",
                    "subtitle" to "Daft Punk",
                    "kind" to "album",
                    "children" to listOf(
                        mapOf("itemId" to "track-aero", "title" to "Aerodynamic", "subtitle" to "Daft Punk", "album" to "Discovery", "kind" to "song"),
                    ),
                ),
            ),
        ),
    )

    val cat = catalog()
    val duneResults = cat.search("dune")
    assertEquals(listOf("portico_item:book-dune", "portico_item:book-dune-messiah"), duneResults.map { it.mediaId })

    val cafeResults = cat.search("cafe")
    assertEquals(listOf("portico_download:dl-cafe"), cafeResults.map { it.mediaId })

    val artistResults = cat.search("daft punk")
    assertEquals(listOf("portico_item:track-aero"), artistResults.map { it.mediaId })

    assertTrue(cat.search("nonexistent xyz").isEmpty())
    assertTrue(cat.search("   ").isEmpty())
  }

  @Test fun signedOutAndEmptyStatesReturnEmptyCategoriesCleanly() {
    PorticoCarAudioCatalog.saveSnapshotSync(
        storageDir,
        mapOf("audiobooks" to listOf(mapOf("itemId" to "b1", "title" to "Book", "kind" to "audiobook_file"))),
    )
    PorticoCarAudioCatalog.clearSync(storageDir)

    val cat = catalog()
    assertTrue(cat.childrenOf(PorticoCarAudioCatalog.CONTINUE_ID)!!.isEmpty())
    assertTrue(cat.childrenOf(PorticoCarAudioCatalog.DOWNLOADS_ID)!!.isEmpty())
    assertTrue(cat.childrenOf(PorticoCarAudioCatalog.AUDIOBOOKS_ID)!!.isEmpty())
    assertTrue(cat.childrenOf(PorticoCarAudioCatalog.MUSIC_ID)!!.isEmpty())
    assertNull(cat.itemById("portico_item:b1"))
  }

  @Test fun callerPolicyAllowsAutoAndBlocksUntrustedAndTelevisionExternalBrowsers() {
    assertTrue(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "tv.getportico.app", isTrusted = false, television = false))
    assertTrue(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "com.google.android.projection.gearhead", isTrusted = false, television = false))
    assertTrue(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "com.google.android.googlequicksearchbox", isTrusted = false, television = false))
    assertTrue(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "com.android.systemui", isTrusted = false, television = true))
    assertTrue(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "tv.getportico.app", isTrusted = false, television = true))

    assertFalse(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "com.random.untrusted.app", isTrusted = false, television = false))
    assertFalse(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "com.google.android.projection.gearhead", isTrusted = false, television = true))
    assertFalse(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", "", isTrusted = true, television = false))
    assertFalse(PorticoAutoCallerPolicy.isAllowed("tv.getportico.app", null, isTrusted = true, television = false))
  }

  @Test fun mediaLibraryCallbackResolvesBrowseSearchAndVoicePlayback() {
    writeDownloadManifest(
        entries = mapOf(
            "dl-hobbit" to readyDownloadRow(
                id = "dl-hobbit", itemId = "book-hobbit", title = "The Hobbit",
                artist = "J.R.R. Tolkien", album = "The Hobbit", kind = "audiobook_file", durationSeconds = 36000.0,
            ),
        ),
        resumeByOwner = mapOf("viewer-1" to mapOf("book-hobbit" to 600.0)),
    )

    val service = Robolectric.buildService(PorticoListeningService::class.java).create().get()
    val callback = PorticoMediaLibraryCallback(
        context = context,
        catalog = catalog(),
        onPlayEntry = { entry -> played.add(entry); true },
        callerAllowed = { true },
    )
    val session = MediaLibraryService.MediaLibrarySession.Builder(
        service,
        PorticoListeningSession.player(),
        callback,
    ).setId("test.portico.auto").build()

    try {
      val fakeController = MediaSession.ControllerInfo.createTestOnlyControllerInfo(
          "com.google.android.projection.gearhead",
          1000,
          1000,
          MediaSession.ControllerInfo.LEGACY_CONTROLLER_VERSION,
          MediaSession.ControllerInfo.LEGACY_CONTROLLER_INTERFACE_VERSION,
          true,
          android.os.Bundle.EMPTY,
          false,
      )

      val rootResult = callback.onGetLibraryRoot(session, fakeController, null).get(5, TimeUnit.SECONDS)
      assertEquals(LibraryResult.RESULT_SUCCESS, rootResult.resultCode)
      assertEquals(PorticoCarAudioCatalog.ROOT_ID, rootResult.value?.mediaId)

      val downloadsResult = callback.onGetChildren(session, fakeController, PorticoCarAudioCatalog.DOWNLOADS_ID, 0, 20, null).get(5, TimeUnit.SECONDS)
      assertEquals(LibraryResult.RESULT_SUCCESS, downloadsResult.resultCode)
      assertEquals(1, downloadsResult.value?.size)
      assertEquals("portico_download:dl-hobbit", downloadsResult.value?.first()?.mediaId)

      val missingResult = callback.onGetItem(session, fakeController, "portico_item:missing").get(5, TimeUnit.SECONDS)
      assertEquals(SessionError.ERROR_BAD_VALUE, missingResult.resultCode)

      val searchVoid = callback.onSearch(session, fakeController, "hobbit", null).get(5, TimeUnit.SECONDS)
      assertEquals(LibraryResult.RESULT_SUCCESS, searchVoid.resultCode)
      val searchResults = callback.onGetSearchResult(session, fakeController, "hobbit", 0, 10, null).get(5, TimeUnit.SECONDS)
      assertEquals(LibraryResult.RESULT_SUCCESS, searchResults.resultCode)
      assertEquals(listOf("portico_download:dl-hobbit"), searchResults.value?.map { it.mediaId })

      // Voice play by search query dispatches playback with saved resume position.
      val voiceItem = MediaItem.Builder()
          .setRequestMetadata(MediaItem.RequestMetadata.Builder().setSearchQuery("hobbit").build())
          .build()
      val setResult = callback.onSetMediaItems(session, fakeController, mutableListOf(voiceItem), 0, androidx.media3.common.C.TIME_UNSET).get(5, TimeUnit.SECONDS)
      Shadows.shadowOf(Looper.getMainLooper()).idle()
      assertEquals(1, setResult.mediaItems.size)
      assertEquals(600_000L, setResult.startPositionMs)
      assertEquals(1, played.size)
      assertEquals("book-hobbit", played[0].itemId)
      assertEquals(600_000L, played[0].resumePositionMs)
    } finally {
      session.release()
      service.onDestroy()
    }
  }
}
