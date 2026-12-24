# Windows Package Manager (`winget`) Manifests

Multi-file Winget Package Manifest Schema **1.6.0** templates for submitting Portico releases to [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs):

- `Portico.Desktop` — installs `Portico-Desktop-Windows-x64.exe` (NSIS, per-user scope, silent `/S`).
- `Portico.Server` — installs `Portico-Media-Server-Windows-x64-Setup.exe` (NSIS, per-user scope under `%LOCALAPPDATA%\Programs\Portico Media Server`, silent `/S`).

Once published in `microsoft/winget-pkgs`, Windows users install with:

```powershell
winget install Portico.Desktop
winget install Portico.Server
```

## Generating release manifests

The files under `packaging/winget/manifests/` are reference templates carrying placeholder digests. For each sealed release (`>= 0.1.0`), download `SHA256SUMS` from the GitHub Release and generate exact manifests directly into your fork of `microsoft/winget-pkgs`:

```sh
python3 scripts/generate-distribution-manifests.py winget \
  --version 0.1.0 \
  --checksums /path/to/SHA256SUMS \
  --release-date 2026-12-23 \
  --output-dir /path/to/winget-pkgs
```

## Validating and opening a PR

On Windows, validate both manifest directories before pushing to your `microsoft/winget-pkgs` fork:

```powershell
winget validate --manifest manifests\p\Portico\Desktop\0.1.0
winget validate --manifest manifests\p\Portico\Server\0.1.0
```

Submit one PR per package (or per `microsoft/winget-pkgs` submission guidelines) containing only the new version directory under `manifests/p/Portico/Desktop/<version>/` or `manifests/p/Portico/Server/<version>/`.
