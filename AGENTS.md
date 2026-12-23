# Agent & Contributor Guide

This file sets the conventions for coding agents and contributors working in the Portico repository. Read [CONTRIBUTING.md](CONTRIBUTING.md), [docs/ENGINEERING-RULES.md](docs/ENGINEERING-RULES.md), and [server/RULES.md](server/RULES.md) alongside this guide.

## Comments and documentation hygiene

Write comments and documentation as self-contained, public open-source engineering prose that explains the **invariant** and the **technical why**.

Never introduce internal shorthand, private references, or appeals to authority in code, tests, commit messages, or public documentation:

- **No personal or authority attributions.** Do not write `"Justin says"`, `"Justin's rule"`, `"owner's ruling"`, `"owner's decision"`, `"owner, 16 Nov"`, `"the lead's follow-up"`, or `"Lead, 19 Nov"`.
- **No internal QA walk IDs.** Do not write `"W1 F3"`, `"W2 F11 (16 Nov walk)"`, `"TV-web walk"`, or `"Web Audiobooks walk"`.
- **No private audit, ticket, or rule codes.** Do not write `"Audit Decisions"`, `"area 9 rule 24"`, `"definition area 1 rule 44"`, `"playback rule 13"`, `"load run 10"`, `"O-159"`, `"A80"`, `"G6"`, `"E-tv-02"`, `"E-mobile-08"`, `"P2-74 4b"`, `"UX-26"`, or `"BUG-007"`.
- **No private mockup or scratch filenames.** Do not write `"mock.html"`, `"final3-tv-01"`, `"tablet.html 64"`, `"auth.html"`, `"motion.html 4.2"`, `"states.html 5"`, `"phone-app 14"`, or `"final-desktop-01"`.

When refactoring or editing existing code, replace any remaining internal shorthand you encounter with a clear explanation of the underlying constraint. CI enforces this policy via `python3 ci/oss_hygiene.py`.

## Architectural decisions

Major product and architectural tradeoffs belong in [docs/decisions/](docs/decisions/) (Architecture Decision Records) or public GitHub issues and pull requests — never as inline appeals to authority in comments.

Before changing a cross-cutting invariant (storage model, transcoding policy, client API boundary, or security model), check `docs/decisions/` and add or supersede an ADR when the change alters an architectural commitment.

## Playback and transcoding direction

Portico aims to compete directly with Plex and Jellyfin on playback quality, compatibility, and responsiveness:

- **Zero unnecessary transcoding.** Always prefer Direct Play and Copy Remux when the client supports the stream. Never force a transcode or cap dimensions on Direct Play or Copy Remux.
- **Hardware-first, display-capped live transcoding.** When live transcoding is required, qualified hardware encoders always outrank software encoders (with software AV1 as a last resort), and transcoded output is capped to the client's orientation-matched display geometry. See [ADR 0001](docs/decisions/0001-hardware-first-transcoding.md).
- **Accurate HDR handling.** Preserve 10-bit HDR where the selected encoder tier and display support it, and tone-map cleanly to 8-bit SDR when an 8-bit hardware encoder is selected on an HDR source (or an HDR-preserving encoder of any tier when tone mapping is disabled or unavailable and the display shows HDR). Unmapped, washed-out PQ/HLG is never output while an HDR-capable route exists; with tone mapping turned off and only SDR output possible, the picture is delivered unmapped. See [ADR 0001](docs/decisions/0001-hardware-first-transcoding.md).

## Commit, PR, and environment hygiene

- **Clean linear history.** Keep commits focused, atomic, and rebase-clean. Never force-push shared branches.
- **No AI authors, co-authors, or bylines in commits.** Commit authors and committers must be real human contributors, with zero `Co-Authored-By:` or `Generated-By:` AI trailers (`ci/commit_bylines.py` enforces this in CI). If an AI tool assisted, disclose it in the pull request description per [CONTRIBUTING.md](CONTRIBUTING.md).
- **No personal machine paths or private infrastructure names.** Never commit `/home/<user>`, `/Users/<user>`, private hostnames, or personal LAN IPs (outside generic RFC 1918 / RFC 5737 test fixtures such as `192.168.1.x`, `10.0.0.x`, or `203.0.113.x`).
- **No stray symlinks or binaries.** Never leave `node_modules` symlinks, scratch files, or compiled binaries in a working tree.

## Repository invariants and verification

- **Server budgets:** `server/budget_test.go` enforces the 1,000-line file limit, 200-character line limit, SQLite table/trigger/`CHECK` budgets, and refused legacy terminology (`cd server && go test . -run TestBudgets`).
- **Engineering rules & API ownership:** Run `python3 ci/engineering_rules.py --base origin/main`, `python3 ci/source_guard.py`, and `python3 ci/oss_hygiene.py`.
- **Generated API contracts:** Never hand-edit `packages/contracts/src/next/api.ts` or `server/api/openapi.json`; they are generated from the route table (`go run ./cmd/portico-contracts`).
- **User-facing strings:** All user-facing copy belongs in `packages/i18n` (`en-US` first); never hardcode UI copy in screens.
