<div align="center">
  <a href="https://getportico.tv">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="website/public/brand/portico-wordmark-white.svg">
      <img src="website/public/brand/portico-wordmark-black.svg" alt="Portico" width="420">
    </picture>
  </a>

  <h1>Portico Media Server</h1>

  <p><strong>Stream your media anywhere.</strong><br>Portico is a free media server that brings your movies, shows, music and more to every screen.</p>

  <p>
    <a href="https://getportico.tv">Website</a> ·
    <a href="https://github.com/PorticoMediaServer/portico/releases">Releases</a> ·
    <a href="https://github.com/PorticoMediaServer/portico/discussions">Discussions</a> ·
    <a href="https://github.com/PorticoMediaServer/portico/issues">Report a bug</a>
  </p>

  <p>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-59636e?style=flat-square"></a>
    <img alt="Prerelease software" src="https://img.shields.io/badge/status-prerelease-e09f3e?style=flat-square">
  </p>
</div>

---

Portico is a fast, polished media server you run yourself for your movies, TV shows, anime, music, audiobooks, books, comics, and Live TV.

The goal is simple: it should feel great out of the box if you just want to sit down and watch your library on your phone, TV, desktop, or browser, while still having the depth power users care about (proper HDR and Dolby Vision handling, hardware transcoding, DVR, remote access, and a clean local API).

It's free and MIT open source. No app features are locked behind a paywall, and you don't need a Portico Account — local accounts and direct connections work on their own.

Portico is still prerelease, so expect some rough edges and check the release notes before installing or upgrading.

## What you get

- **All your media in one place.** Movies, TV shows, anime, music, audiobooks, books, comics, and Live TV / DVR on one server.
- **Apps for the screens you actually use.** Built-in web app, desktop app, iPhone, iPad, Apple TV, Android, Android TV, Fire TV, Vega TV, and Roku.
- **Fast and low-friction.** Direct play when your device supports the file, hardware-accelerated transcoding when it doesn't, and library matching that gets out of your way.
- **Local first, remote ready.** Run it strictly on your home network, over Tailscale or your own reverse proxy, or with optional Portico Services for easier remote access.
- **Open and easy to build on.** Local API keys, personal tokens, webhooks, an event feed, and an MCP endpoint for AI assistants — all MIT licensed and working locally without any cloud dependency.

## Getting started

- [Install Portico](INSTALLING.md)
- [Build from source](BUILDING.md)
- [Download a release](https://github.com/PorticoMediaServer/portico/releases)

Once installed, open `http://127.0.0.1:32500/` on the same machine to finish first-run setup before exposing the server elsewhere, then point it at your media folders. Make sure Portico's service account has read permission on those folders.

Not every platform has a signed or app-store build yet, even where the source is here. Check the release notes to see what's published for a given build.

## What's in this repository

| Folder | What it is |
| --- | --- |
| `server/` | The media server and API (Go) |
| `web/` | The web app bundled with every server |
| `apps/native/` | iPhone, iPad, Apple TV, Android, Android TV, and Fire TV apps |
| `apps/vega/` | Amazon Vega TV app |
| `apps/roku/` | Roku app |
| `apps/desktop/` | Desktop app |
| `packages/` | Shared client logic, generated API contracts, design tokens, i18n, player, and reader core |
| `apikit/` | Go API toolkit for the hosted services' APIs; the server in this repository does not use it |
| `website/` | [getportico.tv](https://getportico.tv) |

The Portico Services hosted infrastructure lives in a separate private repository. You don't need it to build, run, or extend Portico.

## Building on Portico

Owners can create API keys, and members can create personal tokens where the owner allows it. The local API covers library and title lookups, changed-path reports, webhooks, a live event feed, and an MCP endpoint for AI assistants.

- [OpenAPI spec](server/api/openapi.json)
- [Integrations](docs/integrations.md)
- [Libraries, naming, and matching](docs/libraries.md)

## Contributing

Portico is an opinionated project with a high bar for design and product feel, maintained by one person right now. Bug fixes, platform fixes, and well-scoped improvements are genuinely welcome — just check in via [Issues](https://github.com/PorticoMediaServer/portico/issues) or [Discussions](https://github.com/PorticoMediaServer/portico/discussions) before spending hours on a big feature or UI change.

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) before opening a pull request. Contributors and coding agents should also follow [AGENTS.md](AGENTS.md) and [docs/ENGINEERING-RULES.md](docs/ENGINEERING-RULES.md).

## Support, security, license, and trademarks

- **Support:** Best-effort when I can, provided **as is, without warranty**. See [SUPPORT.md](SUPPORT.md).
- **Security:** Please report vulnerabilities privately rather than opening a public issue. See [SECURITY.md](SECURITY.md).
- **License:** Portico's source code is licensed under the [MIT License](LICENSE). Third-party components keep their own licenses; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- **Trademarks and forks:** The MIT license covers the source code, not the Portico name, logos, or branding. If you fork or redistribute a modified version, use your own branding and make it clear that it's unofficial. See [TRADEMARKS.md](TRADEMARKS.md).

---

Made with ❤️ in Nova Scotia, Canada, by [Justin Ehler](https://ehler.ca).  
Copyright © 2026 Justin Ehler.
