#if os(iOS) && canImport(CarPlay)
import CarPlay
import Foundation
import UIKit

/// Apple CarPlay template scene delegate for Music and Audiobooks (iOS only).
///
/// Presents a four-tab `CPTabBarTemplate` (Continue Listening, Downloads, Audiobooks, Music) backed
/// by `PorticoCarPlayCatalog`, routes selections through `PorticoCarPlayPlaybackRouter`, and
/// configures `CPNowPlayingTemplate.shared` with audiobook playback speed and skip/chapter buttons.
@objc(PorticoCarPlaySceneDelegate)
final class PorticoCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate, CPNowPlayingTemplateObserver {
  private var interfaceController: CPInterfaceController?
  private var continueTab: CPListTemplate?
  private var downloadsTab: CPListTemplate?
  private var audiobooksTab: CPListTemplate?
  private var musicTab: CPListTemplate?
  private var observers: [NSObjectProtocol] = []

  func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didConnect interfaceController: CPInterfaceController
  ) {
    self.interfaceController = interfaceController
    // Ensure offline downloads are loaded even on a cold CarPlay launch before the phone scene opens.
    PorticoBackgroundEvents.startDownloads()

    let continueList = makeTabTemplate(
      title: "Continue Listening",
      symbolName: "play.circle",
      emptyTitle: "Nothing playing yet",
      emptySubtitle: "Start an audiobook or album in Portico to resume here."
    )
    let downloadsList = makeTabTemplate(
      title: "Downloads",
      symbolName: "arrow.down.circle",
      emptyTitle: "No offline audio",
      emptySubtitle: "Download audiobooks or music in Portico for offline listening."
    )
    let audiobooksList = makeTabTemplate(
      title: "Audiobooks",
      symbolName: "book",
      emptyTitle: "No audiobooks",
      emptySubtitle: "Sign in to Portico or download audiobooks on your iPhone."
    )
    let musicList = makeTabTemplate(
      title: "Music",
      symbolName: "music.note",
      emptyTitle: "No music",
      emptySubtitle: "Sign in to Portico or download albums on your iPhone."
    )

    continueTab = continueList
    downloadsTab = downloadsList
    audiobooksTab = audiobooksList
    musicTab = musicList

    let tabBar = CPTabBarTemplate(templates: [continueList, downloadsList, audiobooksList, musicList])
    interfaceController.setRootTemplate(tabBar, animated: true, completion: nil)

    CPNowPlayingTemplate.shared.add(self)
    updateNowPlayingTemplate()
    observeCatalogChanges()
    reloadTabs()
  }

  func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didDisconnectInterfaceController interfaceController: CPInterfaceController
  ) {
    let center = NotificationCenter.default
    for observer in observers { center.removeObserver(observer) }
    observers.removeAll()
    CPNowPlayingTemplate.shared.remove(self)
    self.interfaceController = nil
    continueTab = nil
    downloadsTab = nil
    audiobooksTab = nil
    musicTab = nil
  }

  // MARK: - CPNowPlayingTemplateObserver

  func nowPlayingTemplateUpNextButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {
    Task { @MainActor in
      PorticoCarPlayPlaybackRouter.stepChapter(forward: true)
    }
  }

  // MARK: - Templates & Refresh

  private func makeTabTemplate(
    title: String,
    symbolName: String,
    emptyTitle: String,
    emptySubtitle: String
  ) -> CPListTemplate {
    let template = CPListTemplate(title: title, sections: [])
    template.tabTitle = title
    template.tabImage = UIImage(systemName: symbolName)
    template.emptyViewTitleVariants = [emptyTitle]
    template.emptyViewSubtitleVariants = [emptySubtitle]
    return template
  }

  private func observeCatalogChanges() {
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: PorticoCarPlayCatalogDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.reloadTabs()
      self?.updateNowPlayingTemplate()
    })
  }

  private func reloadTabs() {
    PorticoCarPlayCatalog.shared.loadTabs { [weak self] continuing, downloads, audiobooks, music in
      guard let self else { return }
      self.continueTab?.updateSections(self.sections(for: continuing))
      self.downloadsTab?.updateSections(self.sections(for: downloads))
      self.audiobooksTab?.updateSections(self.sections(for: audiobooks))
      self.musicTab?.updateSections(self.sections(for: music))
    }
  }

  private func sections(for items: [PorticoCarAudioItem]) -> [CPListSection] {
    guard !items.isEmpty else { return [] }
    let activeItemId = PorticoListeningSessionOwner.shared?.currentItemId
      ?? PorticoCarPlayOfflinePlayer.shared.currentItem?.itemId
    let listItems: [CPListItem] = items.map { entry in
      let detail = entry.subtitle.isEmpty ? entry.album : entry.subtitle
      let placeholderName = entry.kind == .audiobook ? "book" : "music.note"
      let thumbnail = entry.artworkURL.flatMap { PorticoCarPlayCatalog.shared.loadThumbnail(for: $0, maxPixelSize: 120) }
        ?? UIImage(systemName: placeholderName)
      let row = CPListItem(text: entry.title, detailText: detail.isEmpty ? nil : detail, image: thumbnail)
      row.accessoryType = entry.isBrowsable ? .disclosureIndicator : .none
      row.isPlaying = entry.isPlayable && entry.itemId == activeItemId
      if entry.isPlayable && entry.progressFraction > 0 {
        row.playbackProgress = CGFloat(entry.progressFraction)
      }
      row.handler = { [weak self] _, completion in
        self?.handleSelection(entry, completion: completion)
      }
      return row
    }
    return [CPListSection(items: listItems)]
  }

  private func handleSelection(_ item: PorticoCarAudioItem, completion: @escaping () -> Void) {
    if item.isBrowsable {
      let detailTemplate = CPListTemplate(title: item.title, sections: sections(for: item.children))
      detailTemplate.emptyViewTitleVariants = ["No tracks available"]
      interfaceController?.pushTemplate(detailTemplate, animated: true) { _, _ in
        completion()
      }
      return
    }

    Task { @MainActor [weak self] in
      let started = PorticoCarPlayPlaybackRouter.play(item)
      self?.updateNowPlayingTemplate()
      if started {
        self?.presentNowPlayingIfNeeded(completion: completion)
      } else {
        completion()
      }
    }
  }

  private func presentNowPlayingIfNeeded(completion: @escaping () -> Void) {
    guard let controller = interfaceController else {
      completion()
      return
    }
    if controller.topTemplate is CPNowPlayingTemplate {
      completion()
      return
    }
    controller.pushTemplate(CPNowPlayingTemplate.shared, animated: true) { _, _ in
      completion()
    }
  }

  private func updateNowPlayingTemplate() {
    Task { @MainActor in
      let template = CPNowPlayingTemplate.shared
      let isAudiobook = PorticoCarPlayPlaybackRouter.isAudiobookActive
      template.isUpNextButtonEnabled = isAudiobook

      var buttons: [CPNowPlayingButton] = []
      if isAudiobook {
        let rateButton = CPNowPlayingPlaybackRateButton { _ in
          Task { @MainActor in
            _ = PorticoCarPlayPlaybackRouter.cycleAudiobookPlaybackRate()
          }
        }
        buttons.append(rateButton)

        if let backImage = UIImage(systemName: "gobackward.15") {
          buttons.append(CPNowPlayingImageButton(image: backImage) { _ in
            Task { @MainActor in PorticoCarPlayPlaybackRouter.skip(by: -15) }
          })
        }
        if let forwardImage = UIImage(systemName: "goforward.30") {
          buttons.append(CPNowPlayingImageButton(image: forwardImage) { _ in
            Task { @MainActor in PorticoCarPlayPlaybackRouter.skip(by: 30) }
          })
        }
      }
      template.updateNowPlayingButtons(buttons)
    }
  }
}
#endif
