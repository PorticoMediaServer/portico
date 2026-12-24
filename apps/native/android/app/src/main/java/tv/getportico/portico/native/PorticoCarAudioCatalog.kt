@file:OptIn(UnstableApi::class)

package tv.getportico.portico.native

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaSession
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.Executors
import tv.getportico.portico.TelevisionDisplay

/**
 * Caller validation for [PorticoListeningService].
 *
 * Prevents untrusted third-party apps from enumerating the viewer's audio library while allowing
 * Portico itself, Android system media controllers, Android Auto, and Google Assistant.
 * Television builds only accept Portico itself and the system media UI.
 */
internal object PorticoAutoCallerPolicy {
  private val SYSTEM_MEDIA_PACKAGES = setOf(
      "android.media.session.MediaSessionManager",
      "com.android.systemui",
      "com.android.bluetooth",
  )

  private val AUTO_AND_ASSISTANT_PACKAGES = setOf(
      "com.google.android.projection.gearhead",
      "com.google.android.googlequicksearchbox",
      "com.google.android.autosimulator",
      "com.android.car.media",
      "com.google.android.gms",
      "com.google.android.apps.automotive.templates.host",
  )

  internal var televisionOverride: Boolean? = null

  fun isTelevision(): Boolean = televisionOverride ?: TelevisionDisplay.isTelevision

  fun isAllowedController(
      context: Context,
      controller: MediaSession.ControllerInfo,
  ): Boolean = isAllowed(
      ownPackage = context.packageName,
      callerPackage = controller.packageName,
      isTrusted = controller.isTrusted,
      television = isTelevision(),
  )

  internal fun isAllowed(
      ownPackage: String,
      callerPackage: String?,
      isTrusted: Boolean,
      television: Boolean,
  ): Boolean {
    if (callerPackage.isNullOrBlank()) return false
    if (callerPackage == ownPackage) return true
    if (callerPackage in SYSTEM_MEDIA_PACKAGES) return true
    if (television) return false
    if (callerPackage in AUTO_AND_ASSISTANT_PACKAGES) return true
    return isTrusted
  }
}

/**
 * Audio browse catalog for Android Auto (`MediaLibraryService`).
 *
 * Aggregates:
 * 1. The active native listening session ([PorticoListeningOwner.shared] / [PorticoListeningSession])
 * 2. Verified offline audio downloads from [PorticoDownloadCenter] storage (`Downloads/manifest.json`
 *    and `Downloads/state.json`), available even with zero cellular signal
 * 3. Recently played native audio history (`car-audio-recent.json`) and an optional synced catalog
 *    snapshot (`car-audio-catalog.json`) pushed by the app
 *
 * Security invariant: bearer tokens, download grant URLs, and raw filesystem paths are never placed
 * into [MediaMetadata.extras] or persisted into the browse cache.
 */
internal class PorticoCarAudioCatalog(
    private val context: Context,
    private val storageDir: File = context.noBackupFilesDir,
    private val activeStateProvider: () -> ActiveAudioSnapshot? = ::defaultActiveAudioSnapshot,
) {
  enum class AudioKind { AUDIOBOOK, MUSIC, CONTAINER }

  data class ActiveAudioSnapshot(
      val itemId: String,
      val title: String,
      val subtitle: String,
      val album: String,
      val kind: AudioKind,
      val durationMs: Long,
      val positionMs: Long,
      val playbackRate: Float,
      val artworkBytes: ByteArray?,
  )

  data class Entry(
      val mediaId: String,
      val itemId: String,
      val downloadId: String? = null,
      val title: String,
      val subtitle: String = "",
      val album: String = "",
      val kind: AudioKind,
      val browsable: Boolean = false,
      val playable: Boolean = true,
      val durationMs: Long = 0L,
      val resumePositionMs: Long = 0L,
      val playbackRate: Float = 1.0f,
      val artworkFile: File? = null,
      val artworkBytes: ByteArray? = null,
      val localFileUri: String? = null,
      val localParts: List<Map<String, Any?>> = emptyList(),
      val children: List<Entry> = emptyList(),
      val updatedAtMs: Long = 0L,
  )

  private data class SyncedSnapshot(
      val continueListening: List<Entry> = emptyList(),
      val audiobooks: List<Entry> = emptyList(),
      val music: List<Entry> = emptyList(),
  )

  private data class OfflineResumeEntry(
      val positionMs: Long,
      val rate: Float,
      val updatedAtMs: Long,
  )

  private val downloadsDir: File get() = File(storageDir, "Downloads")
  private val catalogFile: File get() = File(storageDir, CATALOG_FILE_NAME)
  private val recentFile: File get() = File(storageDir, RECENT_FILE_NAME)
  private val resumeFile: File get() = File(storageDir, RESUME_FILE_NAME)

  fun rootMediaItem(): MediaItem {
    val metadata = MediaMetadata.Builder()
        .setTitle("Portico")
        .setIsBrowsable(true)
        .setIsPlayable(false)
        .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        .build()
    return MediaItem.Builder()
        .setMediaId(ROOT_ID)
        .setMediaMetadata(metadata)
        .build()
  }

  fun rootLibraryExtras(): Bundle = Bundle().apply {
    putBoolean(EXTRA_CONTENT_STYLE_SUPPORTED, true)
    putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM)
    putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM)
    putBoolean(EXTRA_SEARCH_SUPPORTED, true)
  }

  fun categoryMediaItems(): List<MediaItem> = listOf(
      categoryItem(CONTINUE_ID, "Continue Listening", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED),
      categoryItem(DOWNLOADS_ID, "Downloads", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED),
      categoryItem(AUDIOBOOKS_ID, "Audiobooks", MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS),
      categoryItem(MUSIC_ID, "Music", MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS),
  )

  private fun categoryItem(id: String, title: String, mediaType: Int): MediaItem {
    val metadata = MediaMetadata.Builder()
        .setTitle(title)
        .setIsBrowsable(true)
        .setIsPlayable(false)
        .setMediaType(mediaType)
        .build()
    return MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(metadata)
        .build()
  }

  fun childrenOf(parentId: String, page: Int = 0, pageSize: Int = Int.MAX_VALUE): List<MediaItem>? {
    if (page < 0 || pageSize <= 0) return emptyList()
    if (parentId == ROOT_ID) return paginate(categoryMediaItems(), page, pageSize)
    val entries = entriesForParent(parentId) ?: return null
    return paginate(entries, page, pageSize).map(::toMediaItem)
  }

  fun itemById(mediaId: String): MediaItem? {
    if (mediaId == ROOT_ID) return rootMediaItem()
    categoryMediaItems().firstOrNull { it.mediaId == mediaId }?.let { return it }
    return entryById(mediaId)?.let(::toMediaItem)
  }

  fun entryById(mediaId: String): Entry? {
    val all = collectAllEntries()
    all.firstOrNull { it.mediaId == mediaId }?.let { return it }
    if (mediaId.startsWith(ITEM_PREFIX)) {
      val itemId = mediaId.removePrefix(ITEM_PREFIX)
      all.firstOrNull { it.itemId == itemId && it.downloadId != null }?.let { return it }
      all.firstOrNull { it.itemId == itemId }?.let { return it }
    }
    if (mediaId.startsWith(DOWNLOAD_PREFIX)) {
      val downloadId = mediaId.removePrefix(DOWNLOAD_PREFIX)
      all.firstOrNull { it.downloadId == downloadId }?.let { return it }
    }
    return null
  }

  fun searchEntries(rawQuery: String): List<Entry> {
    val query = normalize(rawQuery)
    if (query.isEmpty()) return emptyList()
    val tokens = query.split(' ').filter { it.isNotEmpty() }
    val candidates = collectAllEntries().filter { it.playable }
    val deduped = LinkedHashMap<String, Entry>()
    for (entry in candidates) {
      val key = entry.itemId.ifEmpty { entry.mediaId }
      val existing = deduped[key]
      if (existing == null || (existing.downloadId == null && entry.downloadId != null)) {
        deduped[key] = entry
      }
    }
    val scored = ArrayList<Pair<Int, Entry>>()
    for (entry in deduped.values) {
      val score = matchScore(entry, query, tokens)
      if (score > 0) scored.add(score to entry)
    }
    return scored
        .sortedWith(compareByDescending<Pair<Int, Entry>> { it.first }
            .thenByDescending { it.second.downloadId != null }
            .thenBy { it.second.title.lowercase(Locale.US) })
        .take(MAX_SEARCH_RESULTS)
        .map { it.second }
  }

  fun search(rawQuery: String, page: Int = 0, pageSize: Int = Int.MAX_VALUE): List<MediaItem> {
    if (page < 0 || pageSize <= 0) return emptyList()
    return paginate(searchEntries(rawQuery), page, pageSize).map(::toMediaItem)
  }

  private fun entriesForParent(parentId: String): List<Entry>? {
    val downloads = loadDownloads()
    val downloadsByItemId = downloads.associateBy { it.itemId }
    val synced = loadSnapshot()
    return when (parentId) {
      CONTINUE_ID -> buildContinueListening(downloads, synced)
      DOWNLOADS_ID -> downloads
      AUDIOBOOKS_ID -> buildAudiobooks(downloads, downloadsByItemId, synced)
      MUSIC_ID -> buildMusic(downloads, downloadsByItemId, synced)
      else -> findContainerChildren(parentId, downloads, downloadsByItemId, synced)
    }
  }

  private fun buildContinueListening(downloads: List<Entry>, synced: SyncedSnapshot): List<Entry> {
    val downloadsByItemId = downloads.associateBy { it.itemId }
    val seen = LinkedHashSet<String>()
    val out = ArrayList<Entry>()

    activeStateProvider()?.let { active ->
      if (seen.add(active.itemId)) {
        val local = downloadsByItemId[active.itemId]
        out.add(Entry(
            mediaId = local?.mediaId ?: "$ITEM_PREFIX${active.itemId}",
            itemId = active.itemId,
            downloadId = local?.downloadId,
            title = active.title.ifBlank { local?.title ?: "Portico Audio" },
            subtitle = active.subtitle.ifBlank { local?.subtitle ?: "" },
            album = active.album.ifBlank { local?.album ?: "" },
            kind = active.kind,
            browsable = false,
            playable = true,
            durationMs = if (active.durationMs > 0) active.durationMs else local?.durationMs ?: 0L,
            resumePositionMs = active.positionMs.coerceAtLeast(0L),
            playbackRate = active.playbackRate,
            artworkFile = local?.artworkFile,
            artworkBytes = active.artworkBytes,
            localFileUri = local?.localFileUri,
            localParts = local?.localParts.orEmpty(),
            updatedAtMs = Long.MAX_VALUE,
        ))
      }
    }

    for (entry in loadRecent()) {
      val key = entry.itemId.ifEmpty { entry.mediaId }
      if (!seen.add(key)) continue
      out.add(attachDownload(entry, downloadsByItemId))
    }

    for (entry in synced.continueListening) {
      val key = entry.itemId.ifEmpty { entry.mediaId }
      if (!seen.add(key)) continue
      out.add(attachDownload(entry, downloadsByItemId))
    }

    for (download in downloads) {
      if (download.resumePositionMs <= 0L) continue
      if (!seen.add(download.itemId)) continue
      out.add(download)
    }

    return out.take(MAX_CATEGORY_ITEMS)
  }

  private fun buildAudiobooks(
      downloads: List<Entry>,
      downloadsByItemId: Map<String, Entry>,
      synced: SyncedSnapshot,
  ): List<Entry> {
    val seen = LinkedHashSet<String>()
    val out = ArrayList<Entry>()
    for (entry in synced.audiobooks) {
      val key = entry.itemId.ifEmpty { entry.mediaId }
      if (!seen.add(key)) continue
      out.add(attachDownload(entry, downloadsByItemId))
    }
    for (download in downloads) {
      if (download.kind != AudioKind.AUDIOBOOK) continue
      if (!seen.add(download.itemId)) continue
      out.add(download)
    }
    return out.take(MAX_CATEGORY_ITEMS)
  }

  private fun buildMusic(
      downloads: List<Entry>,
      downloadsByItemId: Map<String, Entry>,
      synced: SyncedSnapshot,
  ): List<Entry> {
    val seen = LinkedHashSet<String>()
    val out = ArrayList<Entry>()
    for (entry in synced.music) {
      val key = entry.itemId.ifEmpty { entry.mediaId }
      if (!seen.add(key)) continue
      val resolvedChildren = entry.children.map { attachDownload(it, downloadsByItemId) }
      out.add(attachDownload(entry.copy(children = resolvedChildren), downloadsByItemId))
    }
    for (download in downloads) {
      if (download.kind != AudioKind.MUSIC) continue
      if (!seen.add(download.itemId)) continue
      out.add(download)
    }
    return out.take(MAX_CATEGORY_ITEMS)
  }

  private fun findContainerChildren(
      parentId: String,
      downloads: List<Entry>,
      downloadsByItemId: Map<String, Entry>,
      synced: SyncedSnapshot,
  ): List<Entry>? {
    val allContainers = synced.music + synced.audiobooks + synced.continueListening
    val match = allContainers.firstOrNull { it.browsable && it.mediaId == parentId } ?: return null
    return match.children.map { attachDownload(it, downloadsByItemId) }
  }

  private fun attachDownload(entry: Entry, downloadsByItemId: Map<String, Entry>): Entry {
    if (entry.downloadId != null || entry.browsable) return entry
    val local = downloadsByItemId[entry.itemId] ?: return entry
    return entry.copy(
        mediaId = local.mediaId,
        downloadId = local.downloadId,
        durationMs = if (entry.durationMs > 0) entry.durationMs else local.durationMs,
        resumePositionMs = maxOf(entry.resumePositionMs, local.resumePositionMs),
        playbackRate = if (local.playbackRate != 1.0f) local.playbackRate else entry.playbackRate,
        artworkFile = local.artworkFile,
        localFileUri = local.localFileUri,
        localParts = local.localParts,
    )
  }

  private fun collectAllEntries(): List<Entry> {
    val downloads = loadDownloads()
    val downloadsByItemId = downloads.associateBy { it.itemId }
    val synced = loadSnapshot()
    val out = ArrayList<Entry>()
    val top = buildContinueListening(downloads, synced) +
        downloads +
        buildAudiobooks(downloads, downloadsByItemId, synced) +
        buildMusic(downloads, downloadsByItemId, synced)
    for (entry in top) {
      out.add(entry)
      for (child in entry.children) out.add(child)
    }
    return out
  }

  fun toMediaItem(entry: Entry): MediaItem {
    val mediaType = when {
      entry.browsable && entry.kind == AudioKind.AUDIOBOOK -> MediaMetadata.MEDIA_TYPE_AUDIO_BOOK
      entry.browsable -> MediaMetadata.MEDIA_TYPE_ALBUM
      entry.kind == AudioKind.AUDIOBOOK -> MediaMetadata.MEDIA_TYPE_AUDIO_BOOK_CHAPTER
      else -> MediaMetadata.MEDIA_TYPE_MUSIC
    }
    val extras = Bundle()
    if (entry.playable && entry.durationMs > 0L && entry.resumePositionMs > 0L) {
      val fraction = (entry.resumePositionMs.toDouble() / entry.durationMs.toDouble()).coerceIn(0.0, 1.0)
      val status = when {
        fraction >= 0.98 -> MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_FULLY_PLAYED
        fraction > 0.0 -> MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_PARTIALLY_PLAYED
        else -> MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_NOT_PLAYED
      }
      extras.putInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS, status)
      extras.putDouble(MediaConstants.EXTRAS_KEY_COMPLETION_PERCENTAGE, fraction)
    }
    val subtitle = when {
      entry.subtitle.isNotBlank() -> entry.subtitle
      entry.album.isNotBlank() -> entry.album
      else -> ""
    }
    val builder = MediaMetadata.Builder()
        .setTitle(entry.title)
        .setSubtitle(subtitle.takeIf { it.isNotEmpty() })
        .setArtist(entry.subtitle.takeIf { it.isNotEmpty() })
        .setAlbumTitle(entry.album.takeIf { it.isNotEmpty() })
        .setIsBrowsable(entry.browsable)
        .setIsPlayable(entry.playable)
        .setMediaType(mediaType)
    if (!extras.isEmpty) builder.setExtras(extras)
    val art = entry.artworkBytes ?: entry.artworkFile?.let(::readBoundedThumbnail)
    if (art != null) builder.setArtworkData(art, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
    return MediaItem.Builder()
        .setMediaId(entry.mediaId)
        .setMediaMetadata(builder.build())
        .build()
  }

  // --- Downloads storage (offline-capable) -----------------------------------------------

  internal fun loadDownloads(): List<Entry> {
    val manifestFile = File(downloadsDir, "manifest.json")
    if (!manifestFile.isFile || manifestFile.length() > MAX_MANIFEST_BYTES) return emptyList()
    val decoded = try {
      val raw = manifestFile.readText(Charsets.UTF_8)
      decodeDownloadManifest(PorticoListeningOwner.parse(raw.toByteArray(Charsets.UTF_8)))
    } catch (_: Exception) {
      return emptyList()
    }
    val stateResumes = readDownloadsStateResumes(File(downloadsDir, "state.json"))
    val carResumes = readCarResumes(resumeFile)
    val out = ArrayList<Entry>()
    for ((downloadId, row) in decoded) {
      if (row["state"] != "ready") continue
      val entryDir = File(downloadsDir, downloadId)
      val fileName = safeFileName(row["file"] as? String)
      val primaryFile = File(entryDir, fileName)
      if (!primaryFile.isFile) continue

      val meta = parseJsonObject(row["meta"] as? String)
      val titleObj = meta?.get("title") as? Map<*, *>
      val rawKind = (titleObj?.get("kind") as? String)
          ?.takeIf { it.isNotBlank() }
          ?: (meta?.get("kind") as? String)?.takeIf { it.isNotBlank() }
          ?: ""
      val contentType = (row["contentType"] as? String).orEmpty().lowercase(Locale.US)
      val audioKind = classifyAudioKind(rawKind, contentType) ?: continue

      val itemId = (row["itemId"] as? String)?.takeIf { SAFE_ID.matches(it) } ?: downloadId
      val title = (titleObj?.get("title") as? String)?.takeIf { it.isNotBlank() }
          ?: (row["title"] as? String)?.takeIf { it.isNotBlank() }
          ?: "Portico Audio"
      val artist = (titleObj?.get("artist") as? String)?.takeIf { it.isNotBlank() }
          ?: (row["subtitle"] as? String)?.takeIf { it.isNotBlank() }
          ?: ""
      val album = (titleObj?.get("parentTitle") as? String)?.takeIf { it.isNotBlank() } ?: ""
      val ownerKey = meta?.get("owner") as? String
      val localParts = buildLocalParts(entryDir, row)
      val partsDurationSeconds = localParts.lastOrNull()?.let {
        ((it["offsetSeconds"] as? Number)?.toDouble() ?: 0.0) + ((it["durationSeconds"] as? Number)?.toDouble() ?: 0.0)
      } ?: 0.0
      val metaDurationSeconds = (titleObj?.get("durationSeconds") as? Number)?.toDouble()?.takeIf { it.isFinite() && it > 0.0 } ?: 0.0
      val durationMs = Math.round(maxOf(partsDurationSeconds, metaDurationSeconds) * 1000.0)

      val stateResumeMs = resolveStateResumeMs(stateResumes, ownerKey, itemId)
      val carResume = carResumes[itemId] ?: carResumes[downloadId]
      val resumeMs = maxOf(stateResumeMs, carResume?.positionMs ?: 0L)
      val rate = if (audioKind == AudioKind.AUDIOBOOK) (carResume?.rate ?: 1.0f).coerceIn(0.5f, 3.0f) else 1.0f
      val artworkFile = findLocalArtwork(entryDir)
      val addedAt = (row["addedAt"] as? Number)?.toLong() ?: 0L

      out.add(Entry(
          mediaId = "$DOWNLOAD_PREFIX$downloadId",
          itemId = itemId,
          downloadId = downloadId,
          title = title,
          subtitle = artist,
          album = album,
          kind = audioKind,
          browsable = false,
          playable = true,
          durationMs = durationMs,
          resumePositionMs = resumeMs,
          playbackRate = rate,
          artworkFile = artworkFile,
          localFileUri = Uri.fromFile(primaryFile).toString(),
          localParts = localParts,
          updatedAtMs = maxOf(addedAt, carResume?.updatedAtMs ?: 0L),
      ))
    }
    return out.sortedWith(compareBy<Entry> { it.kind != AudioKind.AUDIOBOOK }
        .thenByDescending { it.updatedAtMs }
        .thenBy { it.title.lowercase(Locale.US) })
  }

  private fun buildLocalParts(entryDir: File, row: Map<String, Any?>): List<Map<String, Any?>> {
    val rawFiles = row["files"] as? List<*> ?: return emptyList()
    var cursor = 0.0
    val converted = row["quality"] != "original"
    val out = ArrayList<Map<String, Any?>>(rawFiles.size)
    for (raw in rawFiles) {
      val part = raw as? Map<*, *> ?: return emptyList()
      val file = File(entryDir, safeFileName(part["file"] as? String))
      val expectedBytes = (part["bytes"] as? Number)?.toLong() ?: return emptyList()
      if (!file.isFile || file.length() != expectedBytes) return emptyList()
      val start = (part["startSeconds"] as? Number)?.toDouble() ?: 0.0
      val duration = (if (converted) (part["measuredDurationSeconds"] as? Number)?.toDouble() else null)
          ?: (part["durationSeconds"] as? Number)?.toDouble()
          ?: 0.0
      val offset = if (converted) cursor else (part["offsetSeconds"] as? Number)?.toDouble() ?: cursor
      cursor = offset + duration
      val mapped = HashMap<String, Any?>()
      mapped["url"] = Uri.fromFile(file).toString()
      mapped["startSeconds"] = start
      mapped["durationSeconds"] = duration
      mapped["offsetSeconds"] = offset
      (part["endSeconds"] as? Number)?.toDouble()?.let { mapped["endSeconds"] = it }
      out.add(mapped)
    }
    return out
  }

  private fun findLocalArtwork(entryDir: File): File? {
    val extras = File(entryDir, "extras")
    for (name in listOf("cover", "poster", "cover.jpg", "poster.jpg")) {
      val file = File(extras, name)
      if (file.isFile && file.length() in 1L..MAX_ARTWORK_BYTES) return file
    }
    return null
  }

  // --- Synced catalog & recent history ---------------------------------------------------

  private fun loadSnapshot(): SyncedSnapshot {
    val map = readJsonFile(catalogFile, MAX_CATALOG_BYTES) ?: return SyncedSnapshot()
    return SyncedSnapshot(
        continueListening = parseEntryList(map["continueListening"], allowContainers = false),
        audiobooks = parseEntryList(map["audiobooks"], allowContainers = true),
        music = parseEntryList(map["music"], allowContainers = true),
    )
  }

  private fun loadRecent(): List<Entry> {
    val map = readJsonFile(recentFile, MAX_RECENT_BYTES) ?: return emptyList()
    return parseEntryList(map["items"], allowContainers = false)
        .sortedByDescending { it.updatedAtMs }
  }

  private fun parseEntryList(raw: Any?, allowContainers: Boolean): List<Entry> {
    val list = raw as? List<*> ?: return emptyList()
    val out = ArrayList<Entry>()
    for (item in list.take(MAX_CATEGORY_ITEMS)) {
      val map = item as? Map<*, *> ?: continue
      parseCatalogEntry(map, allowContainers)?.let { out.add(it) }
    }
    return out
  }

  private fun parseCatalogEntry(map: Map<*, *>, allowContainers: Boolean): Entry? {
    val itemId = (map["itemId"] as? String)?.trim()?.takeIf { SAFE_ID.matches(it) } ?: return null
    val title = cleanText(map["title"], 256) ?: return null
    val subtitle = cleanText(map["subtitle"] ?: map["artist"], 256) ?: ""
    val album = cleanText(map["album"], 256) ?: ""
    val rawKind = (map["kind"] as? String).orEmpty().lowercase(Locale.US)
    val children = if (allowContainers) parseEntryList(map["children"], allowContainers = false) else emptyList()
    val browsable = allowContainers && (map["browsable"] == true || rawKind in CONTAINER_KINDS || children.isNotEmpty())
    val kind = when {
      rawKind in AUDIOBOOK_KINDS -> AudioKind.AUDIOBOOK
      rawKind in MUSIC_KINDS -> AudioKind.MUSIC
      browsable -> AudioKind.CONTAINER
      else -> return null
    }
    val durationMs = ((map["durationMs"] as? Number)?.toLong()
        ?: ((map["durationSeconds"] as? Number)?.toDouble()?.let { Math.round(it * 1000.0) })
        ?: 0L).coerceAtLeast(0L)
    val resumeMs = ((map["resumePositionMs"] as? Number)?.toLong()
        ?: ((map["resumePositionSeconds"] as? Number)?.toDouble()?.let { Math.round(it * 1000.0) })
        ?: 0L).coerceAtLeast(0L)
    val rate = ((map["playbackRate"] as? Number)?.toFloat() ?: 1.0f).coerceIn(0.5f, 3.0f)
    val updatedAtMs = (map["updatedAtMs"] as? Number)?.toLong() ?: 0L
    val mediaId = if (browsable) "$CONTAINER_PREFIX$itemId" else "$ITEM_PREFIX$itemId"
    return Entry(
        mediaId = mediaId,
        itemId = itemId,
        title = title,
        subtitle = subtitle,
        album = album,
        kind = kind,
        browsable = browsable,
        playable = !browsable,
        durationMs = durationMs,
        resumePositionMs = resumeMs,
        playbackRate = rate,
        children = children,
        updatedAtMs = updatedAtMs,
    )
  }

  private fun readDownloadsStateResumes(file: File): Map<String, Map<String, Long>> {
    val root = readJsonFile(file, MAX_STATE_BYTES) ?: return emptyMap()
    val resume = root["resume"] as? Map<*, *> ?: return emptyMap()
    val out = HashMap<String, Map<String, Long>>()
    for ((owner, value) in resume) {
      val ownerKey = owner as? String ?: continue
      val byItem = value as? Map<*, *> ?: continue
      val items = HashMap<String, Long>()
      for ((itemId, pos) in byItem) {
        val id = itemId as? String ?: continue
        val seconds = (pos as? Number)?.toDouble()?.takeIf { it.isFinite() && it > 0.0 } ?: continue
        items[id] = Math.round(seconds * 1000.0)
      }
      out[ownerKey] = items
    }
    return out
  }

  private fun resolveStateResumeMs(
      resumes: Map<String, Map<String, Long>>,
      ownerKey: String?,
      itemId: String,
  ): Long {
    if (!ownerKey.isNullOrEmpty()) {
      resumes[ownerKey]?.get(itemId)?.let { return it }
    }
    var best = 0L
    for (byItem in resumes.values) {
      byItem[itemId]?.let { if (it > best) best = it }
    }
    return best
  }

  private fun readCarResumes(file: File): Map<String, OfflineResumeEntry> {
    val root = readJsonFile(file, MAX_RECENT_BYTES) ?: return emptyMap()
    val out = HashMap<String, OfflineResumeEntry>()
    for ((key, raw) in root) {
      val id = key as? String ?: continue
      val row = raw as? Map<*, *> ?: continue
      val pos = (row["positionMs"] as? Number)?.toLong()?.coerceAtLeast(0L) ?: continue
      val rate = ((row["rate"] as? Number)?.toFloat() ?: 1.0f).coerceIn(0.5f, 3.0f)
      val updated = (row["updatedAtMs"] as? Number)?.toLong() ?: 0L
      out[id] = OfflineResumeEntry(pos, rate, updated)
    }
    return out
  }

  companion object {
    const val ROOT_ID = "portico_root"
    const val CONTINUE_ID = "portico_continue"
    const val DOWNLOADS_ID = "portico_downloads"
    const val AUDIOBOOKS_ID = "portico_audiobooks"
    const val MUSIC_ID = "portico_music"
    const val DOWNLOAD_PREFIX = "portico_download:"
    const val ITEM_PREFIX = "portico_item:"
    const val CONTAINER_PREFIX = "portico_container:"

    internal const val EXTRA_CONTENT_STYLE_SUPPORTED = "android.media.browse.CONTENT_STYLE_SUPPORTED"
    internal const val EXTRA_SEARCH_SUPPORTED = "android.media.browse.SEARCH_SUPPORTED"
    private const val CATALOG_FILE_NAME = "car-audio-catalog.json"
    private const val RECENT_FILE_NAME = "car-audio-recent.json"
    private const val RESUME_FILE_NAME = "car-audio-resume.json"
    private const val MAX_CATALOG_BYTES = 2L * 1024 * 1024
    private const val MAX_MANIFEST_BYTES = 4L * 1024 * 1024
    private const val MAX_STATE_BYTES = 2L * 1024 * 1024
    private const val MAX_RECENT_BYTES = 256L * 1024
    private const val MAX_ARTWORK_BYTES = 4L * 1024 * 1024
    private const val MAX_CATEGORY_ITEMS = 100
    private const val MAX_RECENT_ITEMS = 25
    private const val MAX_SEARCH_RESULTS = 25

    private val SAFE_ID = Regex("^[A-Za-z0-9_.-]{1,160}$")
    private val AUDIOBOOK_KINDS = setOf("audiobook", "audiobook_file", "chapter")
    private val MUSIC_KINDS = setOf("song", "track", "music")
    private val CONTAINER_KINDS = setOf("album", "playlist", "book", "artist")
    private val ioExecutor = Executors.newSingleThreadExecutor { Thread(it, "portico-car-catalog") }

    internal fun classifyAudioKind(rawKind: String, contentType: String): AudioKind? {
      val kind = rawKind.lowercase(Locale.US)
      return when {
        kind in AUDIOBOOK_KINDS -> AudioKind.AUDIOBOOK
        kind in MUSIC_KINDS -> AudioKind.MUSIC
        kind.isEmpty() && contentType.startsWith("audio/") -> AudioKind.MUSIC
        else -> null
      }
    }

    internal fun defaultActiveAudioSnapshot(): ActiveAudioSnapshot? {
      val owner = PorticoListeningOwner.shared ?: return null
      val state = owner.systemState() ?: return null
      val itemId = owner.currentItemId()?.takeIf { SAFE_ID.matches(it) } ?: return null
      return ActiveAudioSnapshot(
          itemId = itemId,
          title = state.title,
          subtitle = state.artist,
          album = state.album,
          kind = if (state.spoken) AudioKind.AUDIOBOOK else AudioKind.MUSIC,
          durationMs = state.durationMs,
          positionMs = state.positionMs,
          playbackRate = state.rate,
          artworkBytes = state.artwork,
      )
    }

    /** Persists a sanitized browse catalog snapshot (never containing credentials or URLs). */
    fun saveSnapshot(context: Context, snapshot: Map<String, Any?>, storageDir: File = context.noBackupFilesDir) {
      val sanitized = sanitizeSnapshot(snapshot)
      ioExecutor.execute {
        writeAtomic(File(storageDir, CATALOG_FILE_NAME), PorticoListeningOwner.json(sanitized))
      }
    }

    internal fun saveSnapshotSync(storageDir: File, snapshot: Map<String, Any?>) {
      writeAtomic(File(storageDir, CATALOG_FILE_NAME), PorticoListeningOwner.json(sanitizeSnapshot(snapshot)))
    }

    /** Records an actively heard audio item into the native Continue Listening cache. */
    fun recordRecent(
        context: Context,
        itemId: String,
        title: String,
        subtitle: String,
        album: String,
        spoken: Boolean,
        durationMs: Long,
        positionMs: Long,
        rate: Float,
        storageDir: File = context.noBackupFilesDir,
    ) {
      if (!SAFE_ID.matches(itemId)) return
      val cleanTitle = cleanText(title, 256) ?: return
      val row = mapOf<String, Any?>(
          "itemId" to itemId,
          "title" to cleanTitle,
          "subtitle" to (cleanText(subtitle, 256) ?: ""),
          "album" to (cleanText(album, 256) ?: ""),
          "kind" to if (spoken) "audiobook_file" else "song",
          "durationMs" to durationMs.coerceAtLeast(0L).toDouble(),
          "resumePositionMs" to positionMs.coerceAtLeast(0L).toDouble(),
          "playbackRate" to rate.coerceIn(0.5f, 3.0f).toDouble(),
          "updatedAtMs" to System.currentTimeMillis().toDouble(),
      )
      ioExecutor.execute {
        val file = File(storageDir, RECENT_FILE_NAME)
        val existing = (readJsonFile(file, MAX_RECENT_BYTES)?.get("items") as? List<*>)
            ?.filterIsInstance<Map<*, *>>()
            ?.filter { it["itemId"] != itemId }
            ?.take(MAX_RECENT_ITEMS - 1)
            .orEmpty()
        val updated = listOf(row) + existing
        writeAtomic(file, PorticoListeningOwner.json(mapOf("version" to 1, "items" to updated)))
      }
    }

    /** Saves an offline playback resume position and playback speed for Android Auto sessions. */
    fun saveOfflineResume(
        context: Context,
        itemId: String,
        downloadId: String?,
        positionMs: Long,
        rate: Float,
        storageDir: File = context.noBackupFilesDir,
    ) {
      if (!SAFE_ID.matches(itemId)) return
      val payload = mapOf<String, Any?>(
          "positionMs" to positionMs.coerceAtLeast(0L).toDouble(),
          "rate" to rate.coerceIn(0.5f, 3.0f).toDouble(),
          "updatedAtMs" to System.currentTimeMillis().toDouble(),
      )
      ioExecutor.execute {
        val file = File(storageDir, RESUME_FILE_NAME)
        val existing = HashMap<String, Any?>()
        readJsonFile(file, MAX_RECENT_BYTES)?.forEach { (k, v) -> if (k is String && v is Map<*, *>) existing[k] = v }
        existing[itemId] = payload
        if (downloadId != null && SAFE_ID.matches(downloadId)) existing[downloadId] = payload
        writeAtomic(file, PorticoListeningOwner.json(existing))
      }
    }

    /** Removes all cached car browse data on sign-out, profile switch, or server switch. */
    fun clear(context: Context, storageDir: File = context.noBackupFilesDir) {
      ioExecutor.execute {
        File(storageDir, CATALOG_FILE_NAME).delete()
        File(storageDir, RECENT_FILE_NAME).delete()
        File(storageDir, RESUME_FILE_NAME).delete()
      }
    }

    internal fun clearSync(storageDir: File) {
      File(storageDir, CATALOG_FILE_NAME).delete()
      File(storageDir, RECENT_FILE_NAME).delete()
      File(storageDir, RESUME_FILE_NAME).delete()
    }

    private fun sanitizeSnapshot(raw: Map<String, Any?>): Map<String, Any?> {
      fun sanitizeList(input: Any?, allowContainers: Boolean): List<Map<String, Any?>> {
        val items = input as? List<*> ?: return emptyList()
        val out = ArrayList<Map<String, Any?>>()
        for (item in items.take(MAX_CATEGORY_ITEMS)) {
          val map = item as? Map<*, *> ?: continue
          val id = (map["itemId"] as? String)?.trim()?.takeIf { SAFE_ID.matches(it) } ?: continue
          val title = cleanText(map["title"], 256) ?: continue
          val kind = (map["kind"] as? String)?.lowercase(Locale.US)?.takeIf {
            it in AUDIOBOOK_KINDS || it in MUSIC_KINDS || (allowContainers && it in CONTAINER_KINDS)
          } ?: continue
          val row = HashMap<String, Any?>()
          row["itemId"] = id
          row["title"] = title
          cleanText(map["subtitle"] ?: map["artist"], 256)?.let { row["subtitle"] = it }
          cleanText(map["album"], 256)?.let { row["album"] = it }
          row["kind"] = kind
          if (allowContainers && (map["browsable"] == true || kind in CONTAINER_KINDS)) row["browsable"] = true
          (map["durationMs"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0.0 }?.let { row["durationMs"] = it }
          (map["durationSeconds"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0.0 }?.let { row["durationSeconds"] = it }
          (map["resumePositionMs"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0.0 }?.let { row["resumePositionMs"] = it }
          (map["resumePositionSeconds"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0.0 }?.let { row["resumePositionSeconds"] = it }
          (map["playbackRate"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it in 0.5..3.0 }?.let { row["playbackRate"] = it }
          (map["updatedAtMs"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0.0 }?.let { row["updatedAtMs"] = it }
          if (allowContainers && map["children"] is List<*>) {
            val kids = sanitizeList(map["children"], allowContainers = false)
            if (kids.isNotEmpty()) {
              row["browsable"] = true
              row["children"] = kids
            }
          }
          out.add(row)
        }
        return out
      }
      return mapOf(
          "version" to 1,
          "continueListening" to sanitizeList(raw["continueListening"], allowContainers = false),
          "audiobooks" to sanitizeList(raw["audiobooks"], allowContainers = true),
          "music" to sanitizeList(raw["music"], allowContainers = true),
      )
    }

    private fun readJsonFile(file: File, limitBytes: Long): Map<*, *>? {
      if (!file.isFile || file.length() <= 0L || file.length() > limitBytes) return null
      return try {
        PorticoListeningOwner.parse(file.readBytes()) as? Map<*, *>
      } catch (_: Exception) {
        null
      }
    }

    private fun parseJsonObject(raw: String?): Map<*, *>? {
      if (raw.isNullOrBlank()) return null
      return try {
        PorticoListeningOwner.parse(raw.toByteArray(Charsets.UTF_8)) as? Map<*, *>
      } catch (_: Exception) {
        null
      }
    }

    private fun writeAtomic(file: File, text: String) {
      try {
        file.parentFile?.mkdirs()
        val tmp = File(file.path + ".tmp")
        FileOutputStream(tmp).use { it.write(text.toByteArray(Charsets.UTF_8)); it.fd.sync() }
        tmp.renameTo(file)
      } catch (_: Exception) {}
    }

    private fun safeFileName(value: String?): String {
      val name = value?.substringAfterLast('/')?.substringAfterLast('\\')
          ?.replace(Regex("[:\\u0000]"), "_") ?: ""
      return if (name.isEmpty() || name.startsWith(".") || name.length > 200) "media" else name
    }

    private fun cleanText(value: Any?, limit: Int): String? {
      val text = (value as? String)?.trim() ?: return null
      if (text.isEmpty() || text.length > limit) return null
      return text.filter { it >= ' ' && it != '\u007f' }.takeIf { it.isNotEmpty() }
    }

    private fun normalize(value: String): String {
      val decomposed = Normalizer.normalize(value.trim(), Normalizer.Form.NFD)
      val stripped = buildString(decomposed.length) {
        for (ch in decomposed) {
          if (Character.getType(ch) != Character.NON_SPACING_MARK.toInt()) append(ch)
        }
      }
      return stripped.lowercase(Locale.US).replace(Regex("\\s+"), " ").trim()
    }

    private fun matchScore(entry: Entry, query: String, tokens: List<String>): Int {
      val title = normalize(entry.title)
      val subtitle = normalize(entry.subtitle)
      val album = normalize(entry.album)
      val combined = "$title $subtitle $album".trim()
      if (tokens.any { it !in combined }) return 0
      return when {
        title == query -> 100
        title.startsWith(query) -> 80
        query in title -> 60
        subtitle == query || album == query -> 50
        subtitle.startsWith(query) || album.startsWith(query) -> 40
        else -> 20
      }
    }

    private fun <T> paginate(items: List<T>, page: Int, pageSize: Int): List<T> {
      val start = page.toLong() * pageSize.toLong()
      if (start >= items.size) return emptyList()
      val end = minOf(items.size.toLong(), start + pageSize.toLong()).toInt()
      return items.subList(start.toInt(), end)
    }

    private fun readBoundedThumbnail(file: File): ByteArray? = try {
      if (!file.isFile || file.length() > MAX_ARTWORK_BYTES) null
      else {
        val bytes = file.readBytes()
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) null
        else {
          var sample = 1
          while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= 512) sample *= 2
          val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
          bitmap?.let {
            ByteArrayOutputStream().also { out ->
              it.compress(Bitmap.CompressFormat.JPEG, 85, out)
              it.recycle()
            }.toByteArray()
          }
        }
      }
    } catch (_: Exception) {
      null
    } catch (_: OutOfMemoryError) {
      null
    }
  }
}

/**
 * Optional React Native bridge (`NativeModules.PorticoCarAudio`) allowing the app to push a
 * sanitized audio browse snapshot (Continue Listening, Audiobooks, Music) for Android Auto and
 * clear it on sign-out.
 */
class PorticoCarAudio(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName(): String = "PorticoCarAudio"

  @ReactMethod
  fun updateCatalog(snapshot: ReadableMap?) {
    val map = snapshot?.toHashMap() ?: return
    PorticoCarAudioCatalog.saveSnapshot(reactApplicationContext.applicationContext, map)
  }

  @ReactMethod
  fun clearCatalog() {
    PorticoCarAudioCatalog.clear(reactApplicationContext.applicationContext)
  }
}
