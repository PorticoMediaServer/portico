<div align="center">
  <a href="https://getportico.tv">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="public/brand/portico-wordmark-white.svg">
      <img src="public/brand/portico-wordmark-black.svg" alt="Portico" width="420">
    </picture>
  </a>

  <h1>getportico.tv</h1>

  <p><strong>The public website and documentation for Portico Media Server.</strong></p>

  <p>
    <a href="https://github.com/PorticoMediaServer/portico">Portico repository</a> ·
    <a href="https://getportico.tv">Visit the website</a> ·
    <a href="https://github.com/PorticoMediaServer/portico/issues">Report an issue</a>
  </p>

  <p>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-59636e?style=flat-square"></a>
    <img alt="Prerelease software" src="https://img.shields.io/badge/status-prerelease-e09f3e?style=flat-square">
  </p>
</div>

---

This folder holds the source for [getportico.tv](https://getportico.tv) inside the main [Portico repository](https://github.com/PorticoMediaServer/portico). It covers product docs, developer API reference pages, and links to published releases.

## Stack

- **Site generator:** Astro
- **Language:** TypeScript + CSS
- **Content:** Astro content collections and Markdown

## Local development

From `website/`:

```sh
npm ci
npm run dev
```

To typecheck and build:

```sh
npm run check
npm run build
```

API reference pages are generated from `server-next/api/openapi.json` via `npm run api` (which runs automatically before `dev`, `check`, and `build`). To test the OpenAPI sync script, run `npm run test:api`. The built site is written to `dist/`.

## Contributing, support, security, and license

This site follows the root repository policies:

- **Contributing:** see [../CONTRIBUTING.md](../CONTRIBUTING.md)
- **Support:** best-effort, as-is with no warranty; see [../SUPPORT.md](../SUPPORT.md)
- **Security:** report vulnerabilities privately per [../SECURITY.md](../SECURITY.md)
- **License:** [MIT License](LICENSE)
- **Trademarks:** the MIT license applies to the source code only, not the Portico name or branding; see [../TRADEMARKS.md](../TRADEMARKS.md)

---

Made with ❤️ in Nova Scotia, Canada, by [Justin Ehler](https://ehler.ca).  
Copyright © 2026 Justin Ehler.
