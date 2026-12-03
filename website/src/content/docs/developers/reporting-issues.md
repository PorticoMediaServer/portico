---
title: Report a bug
description: What to include in a server or client bug report so we can reproduce and fix it quickly.
category: developers
order: 5
audience: Developers
updated: 2026-12-02
---

Good bug reports save everyone a lot of back-and-forth. Open an issue on [GitHub](https://github.com/PorticoMediaServer/portico/issues) with the details below.

## What to include

- **Component and version:** Portico Server version (under **Settings → Server → General**) and which app you're using (bundled web, hosted web, desktop, iOS, Android, Apple TV, Android TV, etc.).
- **Environment:** OS, device model, and whether you're running directly or in Docker.
- **What happened:** The exact steps to trigger the bug, what you expected, and what happened instead.
- **Scope:** Whether it affects one specific file/title, one device, or every account and library.

## Helpful evidence

If an API call or playback failed, include the `requestId` from the error response, a short excerpt from the server log (**Settings → Server → Troubleshooting**), and whether the stream was direct playing or transcoding.

Before posting publicly, strip out any `pk_` API keys, bearer tokens, emails, private IPs/domains, and personal media filenames you don't want shared.

## Security issues

Don't file security vulnerabilities as public GitHub issues. Follow [Report a security issue](/docs/security/report-a-security-issue/) instead.
