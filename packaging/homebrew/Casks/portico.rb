# Reference template — regenerate with scripts/generate-distribution-manifests.py
# homebrew --version <semver> --checksums <SHA256SUMS> before publishing to homebrew-tap.
cask "portico" do
  version "0.1.0"
  sha256 :no_check

  url "https://github.com/PorticoMediaServer/portico/releases/download/v#{version}/Portico-Desktop-macOS-arm64.dmg",
      verified: "github.com/PorticoMediaServer/portico/"
  name "Portico"
  desc "Desktop media client for Portico Media Server"
  homepage "https://getportico.tv/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  app "Portico.app"

  zap trash: [
    "~/Library/Application Support/tv.getportico.desktop",
    "~/Library/Caches/tv.getportico.desktop",
    "~/Library/HTTPStorages/tv.getportico.desktop",
    "~/Library/Logs/tv.getportico.desktop",
    "~/Library/Preferences/tv.getportico.desktop.plist",
    "~/Library/Saved Application State/tv.getportico.desktop.savedState",
    "~/Library/WebKit/tv.getportico.desktop",
  ]
end
