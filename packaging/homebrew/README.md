# Portico Homebrew Tap (`PorticoMediaServer/homebrew-tap`)

Install Portico Desktop or Portico Media Server on Apple Silicon Macs (macOS 13 Ventura or later) with Homebrew:

```sh
brew install --cask porticomediaserver/tap/portico
brew install --cask porticomediaserver/tap/portico-server
```

Or add the tap once and install either cask by name:

```sh
brew tap porticomediaserver/tap
brew install --cask portico
brew install --cask portico-server
```

## Updating or uninstalling

```sh
brew upgrade --cask portico portico-server
brew uninstall --cask portico
brew uninstall --cask portico-server
```

Uninstalling `portico-server` unloads the `tv.getportico.server.service` LaunchAgent and removes the application bundle while keeping your library database and settings in `~/Library/Application Support/Portico`. Pass `--zap` to remove server data and logs as well:

```sh
brew uninstall --cask --zap portico-server
```

## Regenerating casks for a release

The committed cask files in `packaging/homebrew/Casks/` are reference templates. After publishing a sealed release (`>= 0.1.0`), download its `SHA256SUMS` asset and regenerate the casks with exact SHA-256 digests directly into a checkout of `PorticoMediaServer/homebrew-tap`:

```sh
python3 scripts/generate-distribution-manifests.py homebrew \
  --version 0.1.0 \
  --checksums /path/to/SHA256SUMS \
  --output-dir /path/to/homebrew-tap
```

Verify the generated casks on macOS before pushing:

```sh
brew audit --cask --strict /path/to/homebrew-tap/Casks/portico.rb /path/to/homebrew-tap/Casks/portico-server.rb
brew style /path/to/homebrew-tap/Casks/portico.rb /path/to/homebrew-tap/Casks/portico-server.rb
```
