# Reference template — regenerate with scripts/generate-distribution-manifests.py
# homebrew --version <semver> --checksums <SHA256SUMS> before publishing to homebrew-tap.
cask "portico-server" do
  version "0.1.0"
  sha256 :no_check

  url "https://github.com/PorticoMediaServer/portico/releases/download/v#{version}/Portico-Media-Server-macOS-arm64.dmg",
      verified: "github.com/PorticoMediaServer/portico/"
  name "Portico Media Server"
  desc "Self-hosted media server for movies, shows, music, and books"
  homepage "https://getportico.tv/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  pkg "Portico-Media-Server-macOS-arm64.pkg"

  uninstall launchctl: "tv.getportico.server.service",
            pkgutil:   "tv.getportico.server",
            delete:    [
              "/Library/LaunchDaemons/tv.getportico.server.service.plist",
              "~/Library/LaunchAgents/tv.getportico.server.service.plist",
            ]

  zap trash: [
    "~/Library/Application Support/Portico",
    "~/Library/Caches/Portico",
    "~/Library/Logs/Portico",
    "~/Library/Preferences/tv.getportico.server.plist",
  ]

  caveats <<~EOS
    Portico Media Server runs as a LaunchAgent on port 32500.
    Open http://127.0.0.1:32500/ to finish first-run setup.
    Uninstalling keeps your server data in ~/Library/Application Support/Portico;
    run `brew uninstall --zap portico-server` to remove it as well.
  EOS
end
