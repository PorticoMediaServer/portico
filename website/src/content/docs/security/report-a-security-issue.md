---
title: Report a security issue
description: How to report a vulnerability in Portico Server, Portico apps, or Portico Services privately.
category: administration
order: 4
audience: Everyone
updated: 2026-12-02
---

If you discover a security vulnerability in Portico Server, a Portico app, `getportico.tv`, or Portico Services, please report it privately rather than opening a public GitHub issue.

## How to reach us

Email **[admin@getportico.tv](mailto:admin@getportico.tv)** with the subject line starting with `[Security]`.

## What to include

A concise report helps us reproduce and fix the issue quickly:

- The affected component and version (for example, `Portico Server 0.1.x`, `Portico Web`, or `iOS app`)
- Clear step-by-step reproduction instructions or a minimal proof of concept
- Expected vs actual security impact (such as authentication bypass, scope escalation, path traversal, or secret exposure)
- Any suggested fix or patch, if you have one

## What to leave out

Please do **not** send real user passwords, active API keys, private TLS keys, complete diagnostic archives containing private media lists, or unrelated personal data.

## Coordinated disclosure

We will acknowledge your report, investigate and verify the issue, prepare a fix, and coordinate disclosure once a patched release is ready. For non-security bugs, use [Reporting bugs & issues](/docs/developers/reporting-issues/).
