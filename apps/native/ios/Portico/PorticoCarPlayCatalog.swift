#if os(iOS)
import AVFoundation
import Foundation
import ImageIO
import MediaPlayer
import UIKit

/// Posted on the main queue when the CarPlay audio catalog or offline playback state changes.
let PorticoCarPlayCatalogDidChangeNotification = Notification.Name("PorticoCarPlayCatalogDidChangeNotification")

private let porticoListeningStateNotification = Notification.Name("PorticoListeningStateDidChangeNotification")
private let porticoCarCatalogPurgeNotification = Notification.Name("PorticoCarAudioCatalogPurgeNotification")

/// One audio item or browsable container (album / playlist) shown in Apple CarPlay.
struct PorticoCarAudioItem {
  enum Kind: String {
    case audiobook
    case music
    case container
  }

  struct LocalPart {
    let url: URL
    let offsetSeconds: Double
    let durationSeconds: Double
    let startSeconds: Double
  }

  let id: String
  let itemId: String
  let downloadId: String?
  let title: String
  let subtitle: String
  let album: String
  let kind: Kind
  let durationSeconds: Double
  let resumePositionSeconds: Double
  let playbackRate: Double
  let localFileURL: URL?
  let localParts: [LocalPart]
  let artworkURL: URL?
  let children: [PorticoCarAudioItem]
  let updatedAtMs: Int64

  var isBrowsable: Bool {
    kind == .container || !children.isEmpty
  }

  var isPlayable: Bool {
    !isBrowsable
  }

  var progressFraction: Double {
    guard durationSeconds > 0, resumePositionSeconds > 0 else { return 0 }
    return min(1.0, max(0.0, resumePositionSeconds / durationSeconds))
  }
}

/// Shared native audio browse data store for Apple CarPlay (iOS only).
///
/// Aggregates:
/// 1. Active listening playback from `PorticoListeningSessionOwner.shared`
/// 2. Verified offline audio downloads persisted in `Application Support/Downloads/manifest.json`
///    and `state.json`, available with zero cellular connectivity
/// 3. Native recent listening history and an optional sanitized browse snapshot pushed by the app
///
/// Security invariant: bearer tokens, download grant URLs, and credentials are never stored in the
/// browse cache.
@objc(PorticoCarPlayCatalog)
final class PorticoCarPlayCatalog: NSObject {
  @objc static let shared = PorticoCarPlayCatalog()

  private static let maxCatalogBytes = 2 * 1024 * 1024
  private static let maxManifestBytes = 4 * 1024 * 1024
  private static let maxStateBytes = 2 * 1024 * 1024
  private static let maxRecentBytes = 256 * 1024
  private static let maxArtworkBytes = 4 * 1024 * 1024
  private static let maxCategoryItems = 100
  private static let maxRecentItems = 25
  private static let audiobookKinds: Set<String> = ["audiobook", "audiobook_file", "chapter"]
  private static let musicKinds: Set<String> = ["song", "track", "music"]
  private static let containerKinds: Set<String> = ["album", "playlist", "book", "artist"]

  private let queue = DispatchQueue(label: "tv.getportico.carplay.catalog")
  private var observers: [NSObjectProtocol] = []

  private override init() {
    super.init()
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: porticoListeningStateNotification, object: nil, queue: .main) { [weak self] _ in
      self?.recordActiveListeningSession()
      center.post(name: PorticoCarPlayCatalogDidChangeNotification, object: nil)
    })
    observers.append(center.addObserver(forName: porticoCarCatalogPurgeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.clearCatalog()
      PorticoCarPlayOfflinePlayer.shared.stop()
    })
  }

  deinit {
    let center = NotificationCenter.default
    for observer in observers { center.removeObserver(observer) }
  }

  // MARK: - Storage locations

  private var applicationSupportURL: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
  }

  private var downloadsDirectoryURL: URL? {
    applicationSupportURL?.appendingPathComponent("Downloads", isDirectory: true)
  }

  private var carAudioDirectoryURL: URL? {
    applicationSupportURL?.appendingPathComponent("PorticoCarAudio", isDirectory: true)
  }

  private var catalogFileURL: URL? { carAudioDirectoryURL?.appendingPathComponent("catalog.json") }
  private var recentFileURL: URL? { carAudioDirectoryURL?.appendingPathComponent("recent.json") }
  private var resumeFileURL: URL? { carAudioDirectoryURL?.appendingPathComponent("resume.json") }

  // MARK: - Bridge updates

  @objc func updateCatalog(_ raw: NSDictionary?) {
    guard let dictionary = raw as? [String: Any] else { return }
    let sanitized = Self.sanitizeSnapshot(dictionary)
    queue.async { [weak self] in
      guard let self, let url = self.catalogFileURL else { return }
      self.writeJSON(sanitized, to: url)
      DispatchQueue.main.async {
        NotificationCenter.default.post(name: PorticoCarPlayCatalogDidChangeNotification, object: nil)
      }
    }
  }

  @objc func clearCatalog() {
    queue.async { [weak self] in
      guard let self else { return }
      for url in [self.catalogFileURL, self.recentFileURL, self.resumeFileURL].compactMap({ $0 }) {
        try? FileManager.default.removeItem(at: url)
      }
      DispatchQueue.main.async {
        NotificationCenter.default.post(name: PorticoCarPlayCatalogDidChangeNotification, object: nil)
      }
    }
  }

  func saveOfflineResume(itemId: String, downloadId: String?, positionSeconds: Double, rate: Double) {
    guard Self.isSafeIdentifier(itemId), positionSeconds.isFinite, positionSeconds >= 0 else { return }
    let clampedRate = rate.isFinite ? min(3.0, max(0.5, rate)) : 1.0
    let entry: [String: Any] = [
      "positionSeconds": positionSeconds,
      "rate": clampedRate,
      "updatedAtMs": Int64(Date().timeIntervalSince1970 * 1000.0),
    ]
    queue.async { [weak self] in
      guard let self, let url = self.resumeFileURL else { return }
      var existing = self.readJSONDictionary(at: url, maxBytes: Self.maxRecentBytes) ?? [:]
      existing[itemId] = entry
      if let downloadId, Self.isSafeIdentifier(downloadId) {
        existing[downloadId] = entry
      }
      self.writeJSON(existing, to: url)
    }
  }

  func recordRecent(itemId: String, title: String, subtitle: String, album: String, isAudiobook: Bool, durationSeconds: Double, positionSeconds: Double, rate: Double) {
    guard Self.isSafeIdentifier(itemId), let cleanTitle = Self.cleanText(title, limit: 256) else { return }
    let row: [String: Any] = [
      "itemId": itemId,
      "title": cleanTitle,
      "subtitle": Self.cleanText(subtitle, limit: 256) ?? "",
      "album": Self.cleanText(album, limit: 256) ?? "",
      "kind": isAudiobook ? "audiobook_file" : "song",
      "durationSeconds": durationSeconds.isFinite && durationSeconds > 0 ? durationSeconds : 0.0,
      "resumePositionSeconds": positionSeconds.isFinite && positionSeconds > 0 ? positionSeconds : 0.0,
      "playbackRate": rate.isFinite ? min(3.0, max(0.5, rate)) : 1.0,
      "updatedAtMs": Int64(Date().timeIntervalSince1970 * 1000.0),
    ]
    queue.async { [weak self] in
      guard let self, let url = self.recentFileURL else { return }
      let stored = self.readJSONDictionary(at: url, maxBytes: Self.maxRecentBytes)
      let prior = (stored?["items"] as? [[String: Any]] ?? []).filter { ($0["itemId"] as? String) != itemId }
      let merged = [row] + Array(prior.prefix(Self.maxRecentItems - 1))
      self.writeJSON(["version": 1, "items": merged], to: url)
    }
  }

  private func recordActiveListeningSession() {
    guard let owner = PorticoListeningSessionOwner.shared,
          let itemId = owner.currentItemId,
          let meta = owner.currentMetadata as? [String: Any],
          let title = meta["title"] as? String,
          !title.isEmpty else { return }
    recordRecent(
      itemId: itemId,
      title: title,
      subtitle: (meta["artist"] as? String) ?? "",
      album: (meta["album"] as? String) ?? "",
      isAudiobook: owner.isAudiobookActive,
      durationSeconds: owner.currentDurationSeconds,
      positionSeconds: owner.currentPositionSeconds,
      rate: owner.currentPlaybackRate
    )
  }

  // MARK: - Tab data queries

  func loadTabs(completion: @escaping (_ continueListening: [PorticoCarAudioItem], _ downloads: [PorticoCarAudioItem], _ audiobooks: [PorticoCarAudioItem], _ music: [PorticoCarAudioItem]) -> Void) {
    let activeItem = activeSessionItemOnMain()
    queue.async { [weak self] in
      guard let self else { return }
      let downloads = self.loadDownloadedItems()
      var downloadsByItem: [String: PorticoCarAudioItem] = [:]
      for entry in downloads { downloadsByItem[entry.itemId] = entry }
      let snapshot = self.loadSnapshot()
      let recent = self.loadRecentItems()

      let continuing = self.buildContinueListening(active: activeItem, recent: recent, synced: snapshot.continueListening, downloads: downloads, downloadsByItem: downloadsByItem)
      let audiobooks = self.buildAudiobooks(synced: snapshot.audiobooks, downloads: downloads, downloadsByItem: downloadsByItem)
      let music = self.buildMusic(synced: snapshot.music, downloads: downloads, downloadsByItem: downloadsByItem)

      DispatchQueue.main.async {
        completion(continuing, downloads, audiobooks, music)
      }
    }
  }

  private func activeSessionItemOnMain() -> PorticoCarAudioItem? {
    if let owner = PorticoListeningSessionOwner.shared,
       let itemId = owner.currentItemId,
       Self.isSafeIdentifier(itemId) {
      let meta = owner.currentMetadata as? [String: Any]
      let title = (meta?["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      return PorticoCarAudioItem(
        id: "item:\(itemId)",
        itemId: itemId,
        downloadId: nil,
        title: (title?.isEmpty == false ? title! : "Portico Audio"),
        subtitle: (meta?["artist"] as? String) ?? "",
        album: (meta?["album"] as? String) ?? "",
        kind: owner.isAudiobookActive ? .audiobook : .music,
        durationSeconds: owner.currentDurationSeconds,
        resumePositionSeconds: owner.currentPositionSeconds,
        playbackRate: owner.currentPlaybackRate,
        localFileURL: nil,
        localParts: [],
        artworkURL: nil,
        children: [],
        updatedAtMs: Int64.max
      )
    }
    return PorticoCarPlayOfflinePlayer.shared.currentItem
  }

  private func buildContinueListening(
    active: PorticoCarAudioItem?,
    recent: [PorticoCarAudioItem],
    synced: [PorticoCarAudioItem],
    downloads: [PorticoCarAudioItem],
    downloadsByItem: [String: PorticoCarAudioItem]
  ) -> [PorticoCarAudioItem] {
    var seen = Set<String>()
    var out: [PorticoCarAudioItem] = []

    if let active, seen.insert(active.itemId).inserted {
      out.append(attachDownload(active, downloadsByItem: downloadsByItem))
    }
    for entry in recent where seen.insert(entry.itemId).inserted {
      out.append(attachDownload(entry, downloadsByItem: downloadsByItem))
    }
    for entry in synced where seen.insert(entry.itemId).inserted {
      out.append(attachDownload(entry, downloadsByItem: downloadsByItem))
    }
    for download in downloads where download.resumePositionSeconds > 0 && seen.insert(download.itemId).inserted {
      out.append(download)
    }
    return Array(out.prefix(Self.maxCategoryItems))
  }

  private func buildAudiobooks(
    synced: [PorticoCarAudioItem],
    downloads: [PorticoCarAudioItem],
    downloadsByItem: [String: PorticoCarAudioItem]
  ) -> [PorticoCarAudioItem] {
    var seen = Set<String>()
    var out: [PorticoCarAudioItem] = []
    for entry in synced where seen.insert(entry.itemId).inserted {
      out.append(attachDownload(entry, downloadsByItem: downloadsByItem))
    }
    for download in downloads where download.kind == .audiobook && seen.insert(download.itemId).inserted {
      out.append(download)
    }
    return Array(out.prefix(Self.maxCategoryItems))
  }

  private func buildMusic(
    synced: [PorticoCarAudioItem],
    downloads: [PorticoCarAudioItem],
    downloadsByItem: [String: PorticoCarAudioItem]
  ) -> [PorticoCarAudioItem] {
    var seen = Set<String>()
    var out: [PorticoCarAudioItem] = []
    for entry in synced where seen.insert(entry.itemId).inserted {
      let resolvedChildren = entry.children.map { attachDownload($0, downloadsByItem: downloadsByItem) }
      let merged = PorticoCarAudioItem(
        id: entry.id,
        itemId: entry.itemId,
        downloadId: entry.downloadId,
        title: entry.title,
        subtitle: entry.subtitle,
        album: entry.album,
        kind: entry.kind,
        durationSeconds: entry.durationSeconds,
        resumePositionSeconds: entry.resumePositionSeconds,
        playbackRate: entry.playbackRate,
        localFileURL: entry.localFileURL,
        localParts: entry.localParts,
        artworkURL: entry.artworkURL,
        children: resolvedChildren,
        updatedAtMs: entry.updatedAtMs
      )
      out.append(attachDownload(merged, downloadsByItem: downloadsByItem))
    }
    for download in downloads where download.kind == .music && seen.insert(download.itemId).inserted {
      out.append(download)
    }
    return Array(out.prefix(Self.maxCategoryItems))
  }

  private func attachDownload(_ item: PorticoCarAudioItem, downloadsByItem: [String: PorticoCarAudioItem]) -> PorticoCarAudioItem {
    guard item.downloadId == nil, item.isPlayable, let local = downloadsByItem[item.itemId] else { return item }
    return PorticoCarAudioItem(
      id: local.id,
      itemId: item.itemId,
      downloadId: local.downloadId,
      title: item.title.isEmpty ? local.title : item.title,
      subtitle: item.subtitle.isEmpty ? local.subtitle : item.subtitle,
      album: item.album.isEmpty ? local.album : item.album,
      kind: item.kind,
      durationSeconds: item.durationSeconds > 0 ? item.durationSeconds : local.durationSeconds,
      resumePositionSeconds: max(item.resumePositionSeconds, local.resumePositionSeconds),
      playbackRate: local.playbackRate != 1.0 ? local.playbackRate : item.playbackRate,
      localFileURL: local.localFileURL,
      localParts: local.localParts,
      artworkURL: local.artworkURL,
      children: item.children,
      updatedAtMs: max(item.updatedAtMs, local.updatedAtMs)
    )
  }

  // MARK: - Downloads reading

  private func loadDownloadedItems() -> [PorticoCarAudioItem] {
    guard let downloadsDir = downloadsDirectoryURL else { return [] }
    let manifestURL = downloadsDir.appendingPathComponent("manifest.json")
    guard let manifest = readJSONDictionary(at: manifestURL, maxBytes: Self.maxManifestBytes) else { return [] }
    let stateResumes = loadDownloadStateResumes(at: downloadsDir.appendingPathComponent("state.json"))
    let carResumes = loadCarResumes()
    let fm = FileManager.default
    var out: [PorticoCarAudioItem] = []

    for (downloadId, rawValue) in manifest {
      guard Self.isSafeIdentifier(downloadId),
            let row = rawValue as? [String: Any],
            (row["state"] as? String) == "ready",
            let rawFile = row["file"] as? String else { continue }

      let entryDir = downloadsDir.appendingPathComponent(downloadId, isDirectory: true)
      let fileURL = entryDir.appendingPathComponent(Self.safeFileName(rawFile))
      guard fm.fileExists(atPath: fileURL.path) else { continue }

      let meta = Self.parseJSONString(row["meta"] as? String)
      let titleObj = meta?["title"] as? [String: Any]
      let rawKind = (titleObj?["kind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? (meta?["kind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? ""
      let contentType = ((row["contentType"] as? String) ?? "").lowercased()
      guard let kind = Self.classifyAudioKind(rawKind: rawKind, contentType: contentType) else { continue }

      let itemId = (row["itemId"] as? String).flatMap { Self.isSafeIdentifier($0) ? $0 : nil } ?? downloadId
      let title = Self.nonEmpty(titleObj?["title"] as? String)
        ?? Self.nonEmpty(row["title"] as? String)
        ?? "Portico Audio"
      let artist = Self.nonEmpty(titleObj?["artist"] as? String)
        ?? Self.nonEmpty(row["subtitle"] as? String)
        ?? ""
      let album = Self.nonEmpty(titleObj?["parentTitle"] as? String) ?? ""
      let ownerKey = meta?["owner"] as? String

      let parts = buildLocalParts(entryDir: entryDir, row: row)
      let partsDuration = parts.last.map { $0.offsetSeconds + $0.durationSeconds } ?? 0.0
      let metaDuration = (titleObj?["durationSeconds"] as? NSNumber)?.doubleValue ?? 0.0
      let duration = max(partsDuration, metaDuration.isFinite && metaDuration > 0 ? metaDuration : 0.0)

      let stateResume = resolveStateResume(resumes: stateResumes, ownerKey: ownerKey, itemId: itemId)
      let carResume = carResumes[itemId] ?? carResumes[downloadId]
      let resumeSeconds = max(stateResume, carResume?.positionSeconds ?? 0.0)
      let rate = kind == .audiobook ? min(3.0, max(0.5, carResume?.rate ?? 1.0)) : 1.0
      let artworkURL = findLocalArtwork(in: entryDir)
      let addedAt = (row["addedAt"] as? NSNumber)?.int64Value ?? 0

      out.append(PorticoCarAudioItem(
        id: "download:\(downloadId)",
        itemId: itemId,
        downloadId: downloadId,
        title: title,
        subtitle: artist,
        album: album,
        kind: kind,
        durationSeconds: duration,
        resumePositionSeconds: resumeSeconds,
        playbackRate: rate,
        localFileURL: fileURL,
        localParts: parts,
        artworkURL: artworkURL,
        children: [],
        updatedAtMs: max(addedAt, carResume?.updatedAtMs ?? 0)
      ))
    }

    return out.sorted { lhs, rhs in
      if lhs.kind != rhs.kind { return lhs.kind == .audiobook }
      if lhs.updatedAtMs != rhs.updatedAtMs { return lhs.updatedAtMs > rhs.updatedAtMs }
      return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
    }
  }

  private func buildLocalParts(entryDir: URL, row: [String: Any]) -> [PorticoCarAudioItem.LocalPart] {
    guard let rawFiles = row["files"] as? [[String: Any]], !rawFiles.isEmpty else { return [] }
    let fm = FileManager.default
    let converted = (row["quality"] as? String) != "original"
    var cursor = 0.0
    var out: [PorticoCarAudioItem.LocalPart] = []

    for part in rawFiles {
      guard let rawName = part["file"] as? String,
            let expectedBytes = (part["bytes"] as? NSNumber)?.int64Value else { return [] }
      let partURL = entryDir.appendingPathComponent(Self.safeFileName(rawName))
      guard let attrs = try? fm.attributesOfItem(atPath: partURL.path),
            let actualSize = (attrs[.size] as? NSNumber)?.int64Value,
            actualSize == expectedBytes else { return [] }
      let start = (part["startSeconds"] as? NSNumber)?.doubleValue ?? 0.0
      let duration = (converted ? (part["measuredDurationSeconds"] as? NSNumber)?.doubleValue : nil)
        ?? (part["durationSeconds"] as? NSNumber)?.doubleValue
        ?? 0.0
      let offset = converted ? cursor : ((part["offsetSeconds"] as? NSNumber)?.doubleValue ?? cursor)
      cursor = offset + max(0.0, duration)
      out.append(PorticoCarAudioItem.LocalPart(url: partURL, offsetSeconds: max(0.0, offset), durationSeconds: max(0.0, duration), startSeconds: max(0.0, start)))
    }
    return out
  }

  private func findLocalArtwork(in entryDir: URL) -> URL? {
    let extras = entryDir.appendingPathComponent("extras", isDirectory: true)
    let fm = FileManager.default
    for name in ["cover", "poster", "cover.jpg", "poster.jpg"] {
      let url = extras.appendingPathComponent(name)
      if let attrs = try? fm.attributesOfItem(atPath: url.path),
         let size = (attrs[.size] as? NSNumber)?.intValue,
         size > 0 && size <= Self.maxArtworkBytes {
        return url
      }
    }
    return nil
  }

  func loadThumbnail(for url: URL, maxPixelSize: Int = 256) -> UIImage? {
    guard let data = try? Data(contentsOf: url), data.count <= Self.maxArtworkBytes else { return nil }
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
      kCGImageSourceCreateThumbnailWithTransform: true,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    return UIImage(cgImage: cgImage)
  }

  // MARK: - Snapshot & resume helpers

  private struct SyncedSnapshot {
    var continueListening: [PorticoCarAudioItem] = []
    var audiobooks: [PorticoCarAudioItem] = []
    var music: [PorticoCarAudioItem] = []
  }

  private struct CarResumeEntry {
    let positionSeconds: Double
    let rate: Double
    let updatedAtMs: Int64
  }

  private func loadSnapshot() -> SyncedSnapshot {
    guard let url = catalogFileURL,
          let root = readJSONDictionary(at: url, maxBytes: Self.maxCatalogBytes) else { return SyncedSnapshot() }
    return SyncedSnapshot(
      continueListening: parseCatalogItems(root["continueListening"], allowContainers: false),
      audiobooks: parseCatalogItems(root["audiobooks"], allowContainers: true),
      music: parseCatalogItems(root["music"], allowContainers: true)
    )
  }

  private func loadRecentItems() -> [PorticoCarAudioItem] {
    guard let url = recentFileURL,
          let root = readJSONDictionary(at: url, maxBytes: Self.maxRecentBytes) else { return [] }
    return parseCatalogItems(root["items"], allowContainers: false).sorted { $0.updatedAtMs > $1.updatedAtMs }
  }

  private func parseCatalogItems(_ raw: Any?, allowContainers: Bool) -> [PorticoCarAudioItem] {
    guard let list = raw as? [[String: Any]] else { return [] }
    var out: [PorticoCarAudioItem] = []
    for map in list.prefix(Self.maxCategoryItems) {
      guard let itemId = (map["itemId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            Self.isSafeIdentifier(itemId),
            let title = Self.cleanText(map["title"], limit: 256) else { continue }
      let subtitle = Self.cleanText(map["subtitle"] ?? map["artist"], limit: 256) ?? ""
      let album = Self.cleanText(map["album"], limit: 256) ?? ""
      let rawKind = ((map["kind"] as? String) ?? "").lowercased()
      let children = allowContainers ? parseCatalogItems(map["children"], allowContainers: false) : []
      let browsable = allowContainers && ((map["browsable"] as? Bool) == true || Self.containerKinds.contains(rawKind) || !children.isEmpty)
      let kind: PorticoCarAudioItem.Kind
      if Self.audiobookKinds.contains(rawKind) { kind = .audiobook }
      else if Self.musicKinds.contains(rawKind) { kind = .music }
      else if browsable { kind = .container }
      else { continue }

      let durationSeconds: Double
      if let seconds = (map["durationSeconds"] as? NSNumber)?.doubleValue, seconds.isFinite && seconds > 0 {
        durationSeconds = seconds
      } else if let ms = (map["durationMs"] as? NSNumber)?.doubleValue, ms.isFinite && ms > 0 {
        durationSeconds = ms / 1000.0
      } else {
        durationSeconds = 0.0
      }

      let resumeSeconds: Double
      if let seconds = (map["resumePositionSeconds"] as? NSNumber)?.doubleValue, seconds.isFinite && seconds > 0 {
        resumeSeconds = seconds
      } else if let ms = (map["resumePositionMs"] as? NSNumber)?.doubleValue, ms.isFinite && ms > 0 {
        resumeSeconds = ms / 1000.0
      } else {
        resumeSeconds = 0.0
      }

      let rate = min(3.0, max(0.5, (map["playbackRate"] as? NSNumber)?.doubleValue ?? 1.0))
      let updatedAtMs = (map["updatedAtMs"] as? NSNumber)?.int64Value ?? 0
      out.append(PorticoCarAudioItem(
        id: browsable ? "container:\(itemId)" : "item:\(itemId)",
        itemId: itemId,
        downloadId: nil,
        title: title,
        subtitle: subtitle,
        album: album,
        kind: kind,
        durationSeconds: durationSeconds,
        resumePositionSeconds: resumeSeconds,
        playbackRate: rate,
        localFileURL: nil,
        localParts: [],
        artworkURL: nil,
        children: children,
        updatedAtMs: updatedAtMs
      ))
    }
    return out
  }

  private func loadDownloadStateResumes(at url: URL) -> [String: [String: Double]] {
    guard let root = readJSONDictionary(at: url, maxBytes: Self.maxStateBytes),
          let resume = root["resume"] as? [String: Any] else { return [:] }
    var out: [String: [String: Double]] = [:]
    for (owner, rawMap) in resume {
      guard let byItem = rawMap as? [String: Any] else { continue }
      var parsed: [String: Double] = [:]
      for (itemId, rawPos) in byItem {
        if let seconds = (rawPos as? NSNumber)?.doubleValue, seconds.isFinite && seconds > 0 {
          parsed[itemId] = seconds
        }
      }
      out[owner] = parsed
    }
    return out
  }

  private func resolveStateResume(resumes: [String: [String: Double]], ownerKey: String?, itemId: String) -> Double {
    if let ownerKey, let exact = resumes[ownerKey]?[itemId] { return exact }
    var best = 0.0
    for byItem in resumes.values {
      if let pos = byItem[itemId], pos > best { best = pos }
    }
    return best
  }

  private func loadCarResumes() -> [String: CarResumeEntry] {
    guard let url = resumeFileURL,
          let root = readJSONDictionary(at: url, maxBytes: Self.maxRecentBytes) else { return [:] }
    var out: [String: CarResumeEntry] = [:]
    for (key, value) in root {
      guard let map = value as? [String: Any],
            let pos = (map["positionSeconds"] as? NSNumber)?.doubleValue,
            pos.isFinite && pos >= 0 else { continue }
      let rate = min(3.0, max(0.5, (map["rate"] as? NSNumber)?.doubleValue ?? 1.0))
      let updated = (map["updatedAtMs"] as? NSNumber)?.int64Value ?? 0
      out[key] = CarResumeEntry(positionSeconds: pos, rate: rate, updatedAtMs: updated)
    }
    return out
  }

  private func readJSONDictionary(at url: URL, maxBytes: Int) -> [String: Any]? {
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
          let size = (attrs[.size] as? NSNumber)?.intValue,
          size > 0 && size <= maxBytes,
          let data = try? Data(contentsOf: url),
          let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
          let dict = parsed as? [String: Any] else { return nil }
    return dict
  }

  private func writeJSON(_ object: Any, to url: URL) {
    let dir = url.deletingLastPathComponent()
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  private static func parseJSONString(_ raw: String?) -> [String: Any]? {
    guard let raw, !raw.isEmpty, let data = raw.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
          let dict = parsed as? [String: Any] else { return nil }
    return dict
  }

  private static func sanitizeSnapshot(_ raw: [String: Any]) -> [String: Any] {
    func cleanList(_ value: Any?, allowContainers: Bool) -> [[String: Any]] {
      guard let items = value as? [[String: Any]] else { return [] }
      var out: [[String: Any]] = []
      for map in items.prefix(maxCategoryItems) {
        guard let id = (map["itemId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              isSafeIdentifier(id),
              let title = cleanText(map["title"], limit: 256) else { continue }
        let kind = ((map["kind"] as? String) ?? "").lowercased()
        guard audiobookKinds.contains(kind) || musicKinds.contains(kind) || (allowContainers && containerKinds.contains(kind)) else { continue }
        var row: [String: Any] = ["itemId": id, "title": title, "kind": kind]
        if let subtitle = cleanText(map["subtitle"] ?? map["artist"], limit: 256) { row["subtitle"] = subtitle }
        if let album = cleanText(map["album"], limit: 256) { row["album"] = album }
        if allowContainers && ((map["browsable"] as? Bool) == true || containerKinds.contains(kind)) { row["browsable"] = true }
        if let n = (map["durationSeconds"] as? NSNumber)?.doubleValue, n.isFinite && n >= 0 { row["durationSeconds"] = n }
        if let n = (map["durationMs"] as? NSNumber)?.doubleValue, n.isFinite && n >= 0 { row["durationMs"] = n }
        if let n = (map["resumePositionSeconds"] as? NSNumber)?.doubleValue, n.isFinite && n >= 0 { row["resumePositionSeconds"] = n }
        if let n = (map["resumePositionMs"] as? NSNumber)?.doubleValue, n.isFinite && n >= 0 { row["resumePositionMs"] = n }
        if let n = (map["playbackRate"] as? NSNumber)?.doubleValue, n.isFinite && n >= 0.5 && n <= 3.0 { row["playbackRate"] = n }
        if let n = (map["updatedAtMs"] as? NSNumber)?.int64Value, n >= 0 { row["updatedAtMs"] = n }
        if allowContainers, let kids = map["children"] {
          let cleanedKids = cleanList(kids, allowContainers: false)
          if !cleanedKids.isEmpty {
            row["browsable"] = true
            row["children"] = cleanedKids
          }
        }
        out.append(row)
      }
      return out
    }
    return [
      "version": 1,
      "continueListening": cleanList(raw["continueListening"], allowContainers: false),
      "audiobooks": cleanList(raw["audiobooks"], allowContainers: true),
      "music": cleanList(raw["music"], allowContainers: true),
    ]
  }

  private static func classifyAudioKind(rawKind: String, contentType: String) -> PorticoCarAudioItem.Kind? {
    let kind = rawKind.lowercased()
    if audiobookKinds.contains(kind) { return .audiobook }
    if musicKinds.contains(kind) { return .music }
    if kind.isEmpty && contentType.hasPrefix("audio/") { return .music }
    return nil
  }

  private static func isSafeIdentifier(_ value: String) -> Bool {
    guard !value.isEmpty, value.count <= 160 else { return false }
    return value.unicodeScalars.allSatisfy { scalar in
      (scalar >= "A" && scalar <= "Z") || (scalar >= "a" && scalar <= "z") ||
        (scalar >= "0" && scalar <= "9") || scalar == "_" || scalar == "-" || scalar == "."
    }
  }

  private static func safeFileName(_ value: String) -> String {
    let last = (value as NSString).lastPathComponent
    let cleaned = last.replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .replacingOccurrences(of: ":", with: "_")
      .replacingOccurrences(of: "\0", with: "_")
    if cleaned.isEmpty || cleaned.hasPrefix(".") || cleaned.count > 200 { return "media" }
    return cleaned
  }

  private static func cleanText(_ value: Any?, limit: Int) -> String? {
    guard let raw = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty, raw.count <= limit else { return nil }
    let filtered = String(raw.unicodeScalars.filter { $0.value >= 32 && $0.value != 127 })
    return filtered.isEmpty ? nil : filtered
  }

  private static func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return trimmed
  }
}

/// Native offline audio player for verified downloads launched from Apple CarPlay.
///
/// Coordinates audio session ownership, `MPNowPlayingInfoCenter`, and `MPRemoteCommandCenter`
/// through `PorticoAudioSurfaceCoordinator`, and automatically yields if the main listening
/// session (`PorticoListeningSessionOwner`) starts playing.
final class PorticoCarPlayOfflinePlayer {
  static let shared = PorticoCarPlayOfflinePlayer()
  static let audiobookRates: [Double] = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5]

  private var player: AVQueuePlayer?
  private var partItems: [AVPlayerItem] = []
  private var parts: [PorticoCarAudioItem.LocalPart] = []
  private(set) var currentItem: PorticoCarAudioItem?
  private var artwork: MPMediaItemArtwork?
  private var rate: Double = 1.0
  private var playing: Bool = false
  private var timeObserver: Any?
  private var endObserver: NSObjectProtocol?
  private var surfaceObserver: NSObjectProtocol?
  private var lastSaveTime: TimeInterval = 0

  var isActive: Bool { currentItem != nil && player != nil }
  var isAudiobook: Bool { currentItem?.kind == .audiobook }
  var currentRate: Double { rate }

  private init() {
    surfaceObserver = NotificationCenter.default.addObserver(forName: porticoListeningStateNotification, object: nil, queue: .main) { [weak self] _ in
      if PorticoListeningSessionOwner.shared?.activeOwner() != nil {
        self?.stop()
      }
    }
  }

  @discardableResult
  func play(_ item: PorticoCarAudioItem) -> Bool {
    guard let fileURL = item.localFileURL, FileManager.default.fileExists(atPath: fileURL.path) else { return false }
    stop()

    let resolvedParts: [PorticoCarAudioItem.LocalPart]
    if !item.localParts.isEmpty {
      resolvedParts = item.localParts
    } else {
      resolvedParts = [PorticoCarAudioItem.LocalPart(url: fileURL, offsetSeconds: 0, durationSeconds: item.durationSeconds, startSeconds: 0)]
    }

    do {
      try PorticoAudioSurfaceCoordinator.shared.beginMusic()
    } catch {
      return false
    }

    let (startIndex, startOffset) = locatePart(in: resolvedParts, positionSeconds: item.resumePositionSeconds)
    let allPlayerItems = resolvedParts.map { AVPlayerItem(url: $0.url) }
    let queued = Array(allPlayerItems[startIndex...])
    let queuePlayer = AVQueuePlayer(items: queued)

    currentItem = item
    parts = resolvedParts
    partItems = allPlayerItems
    rate = item.kind == .audiobook ? min(3.0, max(0.5, item.playbackRate)) : 1.0
    player = queuePlayer
    artwork = item.artworkURL.flatMap { url in
      PorticoCarPlayCatalog.shared.loadThumbnail(for: url, maxPixelSize: 512).map { img in
        MPMediaItemArtwork(boundsSize: img.size) { _ in img }
      }
    }

    installRemoteCommands(isAudiobook: item.kind == .audiobook, hasParts: resolvedParts.count > 1)

    if startOffset > 0.5 {
      let target = CMTime(seconds: startOffset, preferredTimescale: 600)
      queuePlayer.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    queuePlayer.playImmediately(atRate: Float(rate))
    playing = true

    timeObserver = queuePlayer.addPeriodicTimeObserver(forInterval: CMTime(seconds: 2, preferredTimescale: 1), queue: .main) { [weak self] _ in
      self?.publishNowPlaying()
      self?.persistProgress(force: false)
    }
    endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: nil, queue: .main) { [weak self] note in
      guard let self, let finished = note.object as? AVPlayerItem else { return }
      if finished == self.partItems.last {
        self.playing = false
        self.persistProgress(force: true)
        self.publishNowPlaying()
      }
    }

    PorticoCarPlayCatalog.shared.recordRecent(
      itemId: item.itemId,
      title: item.title,
      subtitle: item.subtitle,
      album: item.album,
      isAudiobook: item.kind == .audiobook,
      durationSeconds: item.durationSeconds,
      positionSeconds: item.resumePositionSeconds,
      rate: rate
    )
    publishNowPlaying()
    NotificationCenter.default.post(name: PorticoCarPlayCatalogDidChangeNotification, object: nil)
    return true
  }

  func stop() {
    guard isActive else { return }
    persistProgress(force: true)
    if let observer = timeObserver {
      player?.removeTimeObserver(observer)
      timeObserver = nil
    }
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    player?.pause()
    player?.removeAllItems()
    player = nil
    partItems = []
    parts = []
    currentItem = nil
    artwork = nil
    playing = false
    PorticoAudioSurfaceCoordinator.shared.removeCommands(for: .music)
    PorticoAudioSurfaceCoordinator.shared.clearNowPlaying(for: .music)
    PorticoAudioSurfaceCoordinator.shared.musicEnded()
    NotificationCenter.default.post(name: PorticoCarPlayCatalogDidChangeNotification, object: nil)
  }

  func resume() {
    guard let player else { return }
    player.playImmediately(atRate: Float(rate))
    playing = true
    publishNowPlaying()
  }

  func pause() {
    guard let player else { return }
    player.pause()
    playing = false
    persistProgress(force: true)
    publishNowPlaying()
  }

  func togglePlayPause() {
    if playing { pause() } else { resume() }
  }

  func seek(to globalSeconds: Double) {
    guard let player, !parts.isEmpty else { return }
    let clamped = max(0.0, globalSeconds)
    let (targetIndex, partOffset) = locatePart(in: parts, positionSeconds: clamped)
    let currentIndex = currentPartIndex()
    if targetIndex != currentIndex {
      rebuildQueue(startingAt: targetIndex, offsetSeconds: partOffset)
    } else {
      let target = CMTime(seconds: partOffset, preferredTimescale: 600)
      player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
        self?.publishNowPlaying()
      }
    }
    persistProgress(force: true)
    publishNowPlaying()
  }

  func skip(by deltaSeconds: Double) {
    seek(to: currentGlobalPosition() + deltaSeconds)
  }

  func nextPart() {
    let idx = currentPartIndex()
    if idx + 1 < parts.count {
      rebuildQueue(startingAt: idx + 1, offsetSeconds: 0)
    } else if isAudiobook {
      skip(by: 30)
    }
  }

  func previousPart() {
    let idx = currentPartIndex()
    let localTime = CMTimeGetSeconds(player?.currentTime() ?? .zero)
    if localTime.isFinite && localTime > 3 {
      seek(to: parts.indices.contains(idx) ? parts[idx].offsetSeconds : 0)
    } else if idx > 0 {
      rebuildQueue(startingAt: idx - 1, offsetSeconds: 0)
    } else if isAudiobook {
      skip(by: -15)
    }
  }

  @discardableResult
  func setPlaybackRate(_ newRate: Double) -> Double {
    guard isAudiobook, newRate.isFinite, newRate >= 0.5, newRate <= 3.0 else { return rate }
    rate = newRate
    if playing {
      player?.rate = Float(rate)
    }
    persistProgress(force: true)
    publishNowPlaying()
    return rate
  }

  private func rebuildQueue(startingAt index: Int, offsetSeconds: Double) {
    guard let player, index >= 0, index < parts.count else { return }
    let freshItems = parts.map { AVPlayerItem(url: $0.url) }
    partItems = freshItems
    player.removeAllItems()
    for item in freshItems[index...] {
      player.insert(item, after: nil)
    }
    if offsetSeconds > 0.5 {
      let target = CMTime(seconds: offsetSeconds, preferredTimescale: 600)
      player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    }
    if playing {
      player.playImmediately(atRate: Float(rate))
    }
    publishNowPlaying()
  }

  private func currentPartIndex() -> Int {
    guard let active = player?.currentItem, let idx = partItems.firstIndex(of: active) else { return 0 }
    return idx
  }

  private func currentGlobalPosition() -> Double {
    let idx = currentPartIndex()
    let base = parts.indices.contains(idx) ? parts[idx].offsetSeconds : 0.0
    let local = CMTimeGetSeconds(player?.currentTime() ?? .zero)
    return max(0.0, base + (local.isFinite ? local : 0.0))
  }

  private func totalDurationSeconds() -> Double {
    if let d = currentItem?.durationSeconds, d > 0 { return d }
    if let last = parts.last, last.durationSeconds > 0 { return last.offsetSeconds + last.durationSeconds }
    let raw = CMTimeGetSeconds(player?.currentItem?.duration ?? .zero)
    return raw.isFinite && raw > 0 ? raw : 0.0
  }

  private func locatePart(in spans: [PorticoCarAudioItem.LocalPart], positionSeconds: Double) -> (Int, Double) {
    guard spans.count > 1, positionSeconds > 0 else { return (0, max(0, positionSeconds)) }
    for i in spans.indices {
      let span = spans[i]
      let end = span.durationSeconds > 0 ? span.offsetSeconds + span.durationSeconds : Double.greatestFiniteMagnitude
      if positionSeconds < end || i == spans.count - 1 {
        return (i, max(0, positionSeconds - span.offsetSeconds))
      }
    }
    return (0, 0)
  }

  private func persistProgress(force: Bool) {
    guard let item = currentItem else { return }
    let now = Date().timeIntervalSince1970
    if !force && now - lastSaveTime < 5.0 { return }
    lastSaveTime = now
    PorticoCarPlayCatalog.shared.saveOfflineResume(
      itemId: item.itemId,
      downloadId: item.downloadId,
      positionSeconds: currentGlobalPosition(),
      rate: rate
    )
  }

  private func publishNowPlaying() {
    guard let item = currentItem else { return }
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: item.title,
      MPMediaItemPropertyArtist: item.subtitle,
      MPMediaItemPropertyAlbumTitle: item.album,
      MPMediaItemPropertyPlaybackDuration: totalDurationSeconds(),
      MPNowPlayingInfoPropertyElapsedPlaybackTime: currentGlobalPosition(),
      MPNowPlayingInfoPropertyPlaybackRate: playing ? rate : 0.0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
      MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
    ]
    if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
    PorticoAudioSurfaceCoordinator.shared.publishNowPlaying(info, surface: .music)
  }

  private func installRemoteCommands(isAudiobook: Bool, hasParts: Bool) {
    let coordinator = PorticoAudioSurfaceCoordinator.shared
    coordinator.removeCommands(for: .music)
    let center = MPRemoteCommandCenter.shared()

    coordinator.addCommand(center.playCommand, surface: .music) { [weak self] _ in
      self?.resume()
      return .success
    }
    coordinator.addCommand(center.pauseCommand, surface: .music) { [weak self] _ in
      self?.pause()
      return .success
    }
    coordinator.addCommand(center.togglePlayPauseCommand, surface: .music) { [weak self] _ in
      self?.togglePlayPause()
      return .success
    }
    coordinator.addCommand(center.stopCommand, surface: .music) { [weak self] _ in
      self?.stop()
      return .success
    }

    center.skipBackwardCommand.preferredIntervals = [NSNumber(value: isAudiobook ? 15 : 10)]
    center.skipForwardCommand.preferredIntervals = [NSNumber(value: 30)]
    coordinator.addCommand(center.skipBackwardCommand, surface: .music) { [weak self] event in
      let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? (isAudiobook ? 15 : 10)
      self?.skip(by: -interval)
      return .success
    }
    coordinator.addCommand(center.skipForwardCommand, surface: .music) { [weak self] event in
      let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? 30
      self?.skip(by: interval)
      return .success
    }
    coordinator.addCommand(center.changePlaybackPositionCommand, surface: .music) { [weak self] event in
      guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
      self?.seek(to: posEvent.positionTime)
      return .success
    }
    if hasParts || isAudiobook {
      coordinator.addCommand(center.nextTrackCommand, surface: .music) { [weak self] _ in
        self?.nextPart()
        return .success
      }
      coordinator.addCommand(center.previousTrackCommand, surface: .music) { [weak self] _ in
        self?.previousPart()
        return .success
      }
    }
    if isAudiobook {
      center.changePlaybackRateCommand.supportedPlaybackRates = Self.audiobookRates.map { NSNumber(value: $0) }
      coordinator.addCommand(center.changePlaybackRateCommand, surface: .music) { [weak self] event in
        guard let rateEvent = event as? MPChangePlaybackRateCommandEvent else { return .commandFailed }
        _ = self?.setPlaybackRate(Double(rateEvent.playbackRate))
        return .success
      }
    }
  }
}

/// Routes playback selections and audiobook speed/chapter controls from CarPlay to Portico's
/// canonical native listening owner, offline download player, or allowlisted deep-link router.
enum PorticoCarPlayPlaybackRouter {
  @MainActor
  @discardableResult
  static func play(_ item: PorticoCarAudioItem) -> Bool {
    if let owner = PorticoListeningSessionOwner.shared,
       owner.activeOwner() != nil,
       owner.currentItemId == item.itemId {
      return owner.performRemoteAction("resume", value: nil)
    }
    if item.localFileURL != nil {
      if PorticoCarPlayOfflinePlayer.shared.play(item) {
        return true
      }
    }
    guard let url = URL(string: "portico://play/\(item.itemId)") else { return false }
    PorticoLink.open(url)
    return true
  }

  @MainActor
  static var isAudiobookActive: Bool {
    if let owner = PorticoListeningSessionOwner.shared, owner.activeOwner() != nil {
      return owner.isAudiobookActive
    }
    return PorticoCarPlayOfflinePlayer.shared.isAudiobook
  }

  @MainActor
  static var currentPlaybackRate: Double {
    if let owner = PorticoListeningSessionOwner.shared, owner.activeOwner() != nil {
      return owner.currentPlaybackRate
    }
    return PorticoCarPlayOfflinePlayer.shared.currentRate
  }

  @MainActor
  @discardableResult
  static func cycleAudiobookPlaybackRate() -> Double {
    let rates = PorticoCarPlayOfflinePlayer.audiobookRates
    let current = currentPlaybackRate
    let nextIndex = (rates.firstIndex(where: { abs($0 - current) < 0.05 }).map { ($0 + 1) % rates.count }) ?? 2
    let nextRate = rates[nextIndex]
    if let owner = PorticoListeningSessionOwner.shared, owner.activeOwner() != nil {
      _ = owner.performRemoteAction("rate", value: NSNumber(value: nextRate))
      return nextRate
    }
    return PorticoCarPlayOfflinePlayer.shared.setPlaybackRate(nextRate)
  }

  @MainActor
  static func skip(by seconds: Double) {
    if let owner = PorticoListeningSessionOwner.shared, owner.activeOwner() != nil {
      _ = owner.performRemoteAction("skip", value: NSNumber(value: seconds))
      return
    }
    PorticoCarPlayOfflinePlayer.shared.skip(by: seconds)
  }

  @MainActor
  static func stepChapter(forward: Bool) {
    if let owner = PorticoListeningSessionOwner.shared, owner.activeOwner() != nil {
      _ = owner.performRemoteAction(forward ? "next" : "previous", value: nil)
      return
    }
    if forward {
      PorticoCarPlayOfflinePlayer.shared.nextPart()
    } else {
      PorticoCarPlayOfflinePlayer.shared.previousPart()
    }
  }
}
#endif
