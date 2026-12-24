---
title: Metadata, matching & fixes
description: Choose metadata providers, resolve unmatched titles, lock manual edits, and merge or split versions cleanly.
category: media
order: 2
audience: Server owners
updated: 2026-12-02
---

When Portico scans a library, it matches titles automatically and pulls in posters, backdrops, cast, summaries, ratings, and episode details.

## Metadata providers

Choose the metadata provider and language per library under **Settings → Server → Libraries → [Library] → Metadata**:

- **Movies & TV shows:** TMDB (default) or TheTVDB.
- **Anime:** TMDB, TheTVDB, or AniList (with support for aired, DVD, and absolute episode ordering).
- **Music:** MusicBrainz alongside embedded file tags.
- **Audiobooks & Books:** Embedded tags, cue sheets, OPF/NFO/Audiobookshelf sidecars, and local artwork.
- **Local-only mode:** Pick **Local metadata only** on any library to rely strictly on filenames, embedded tags, sidecars, and local images without calling external providers.

Optional owner-supplied TMDB or TheTVDB API keys can be configured server-wide under **Settings → Server → Metadata**.

## Fixing an unmatched or wrong title

Open a library's **Needs attention** tab to see titles that did not match with high confidence or episodes that could not be placed.

From any title's menu (or inside Needs attention), select **Fix match**:

1. Search by title and year, or paste a direct provider ID or URL (TMDB, TheTVDB, AniList, or IMDb).
2. For TV shows and anime, choose the episode order (aired, DVD, or absolute) and optional episode offset.
3. Confirm the match. Portico keeps the item's ID, everyone's watch history, locked fields, and custom artwork intact.

## Editing metadata, locking fields, and undo

Server owners and administrators can edit any title's details directly in the metadata editor:

- **Field locks:** Any field you edit is locked automatically so future library refreshes never overwrite it. Unlock a field anytime to restore automatic updates from your provider.
- **Change history & undo:** Portico keeps the last 20 manual metadata edits per item. Open **History** to undo a change cleanly without clobbering newer edits on other fields.
- **Bulk edits:** Select multiple titles in a library to update years, genres, labels, content ratings, or trigger a targeted metadata refresh in one job.

## Merging and splitting versions

If two different resolutions or cuts accidentally scanned as separate titles — or two unrelated movies were grouped together — open the title's **Files** panel:

- **Merge:** Combine two titles of the same kind in the same library into one multi-version title.
- **Split:** Break a file off into its own standalone title named from its file.

Merge and split decisions persist across future scans.
