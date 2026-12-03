---
title: Reporting bugs & issues
description: How to file clear, actionable bug reports and feature requests on GitHub without leaking private data.
category: developers
order: 6
audience: Everyone
updated: 2026-12-02
---

Portico is developed in the open at [github.com/PorticoMediaServer/portico](https://github.com/PorticoMediaServer/portico).

- **Bug reports:** Open an issue in [GitHub Issues](https://github.com/PorticoMediaServer/portico/issues).
- **Feature ideas & general questions:** Start a thread in [GitHub Discussions](https://github.com/PorticoMediaServer/portico/discussions).
- **Security vulnerabilities:** Never open a public issue — follow [Report a security issue](/docs/security/report-a-security-issue/).

## What makes a great bug report

1. **Exact versions:** Portico Server version, OS / Docker tag, and which app or browser you used.
2. **Steps to reproduce:** What you clicked or ran, what you expected, and what actually happened.
3. **Relevant log excerpt:** Grab the matching lines from `logs/server-<date>.log` (or browser DevTools console/network error envelope, including `requestId` and `code`).
4. **Media details (for playback bugs):** Container, video/audio codecs, subtitle type, and whether playback showed Direct Play or Transcode.

## Scrub private information first

Before posting logs or screenshots publicly, remove:

- Passwords, bearer tokens, API keys, and webhook signing secrets
- Public IP addresses, private domains, or email addresses you don't want public
- Media filenames or folder paths you prefer to keep private
