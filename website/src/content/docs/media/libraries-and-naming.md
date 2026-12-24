---
title: Libraries, folders & naming
description: Organize movies, TV shows, anime, music, audiobooks, books, and comics so Portico matches them accurately on the first scan.
category: media
order: 1
audience: Server owners
updated: 2026-12-02
---

Create libraries in **Settings → Server → Libraries → Add library**. Pick one media kind per library and keep separate top-level folders for movies, TV shows, anime, music, audiobooks, and reading libraries. In Docker, use paths as seen **inside the container** (for example `/media/Movies`).

## Movies, editions, and extras

Years and optional provider IDs (`{tmdb-329865}`) help Portico match ambiguous titles immediately:

```text
Movies/
  The Matrix (1999)/
    The Matrix (1999).mkv
    The Matrix (1999) {edition-Extended Cut} - 1080p.mkv
    The Matrix (1999) - 2160p.mkv
    Behind the Scenes/Making the film.mkv
    The Matrix-trailer.mp4
  Arrival (2016) {tmdb-329865}.mkv
```

- **Multiple versions:** Files of the same cut with different resolutions or codecs (`1080p`, `2160p`) group automatically as versions of one movie.
- **Editions:** Tag distinct cuts with `{edition-Director's Cut}` or `{edition-Extended Cut}`.
- **Multi-part films:** `-part1` / `-part2` or `-cd1` / `-cd2` stay linked as one title.
- **Extras:** Place extras inside subfolders (`Extras`, `Trailers`, `Featurettes`, `Behind the Scenes`, `Deleted Scenes`, `Interviews`, `Special Features`) or use suffixes like `-trailer`, `-featurette`, `-deleted`, or `-behindthescenes`.

## TV shows and anime

Season folders are helpful, though clean filenames (`S02E01`, `2x04`, `S02E05-E06`, air dates `2026-10-01`) always take precedence:

```text
TV/
  Fargo (2014)/
    Season 1/Fargo - S01E01.mkv
    Season 2/Fargo - S02E01.mkv
    Specials/Fargo - S00E01.mkv
  Daily Show/
    Daily Show - 2026-10-01.mkv

Anime/
  Frieren/
    [Group] Frieren - 01 [1080p].mkv
```

- **Specials:** Put specials in a `Specials/` folder or use `S00E01`.
- **Anime absolute numbering:** Long-running anime libraries can use absolute episode numbering alongside aired and DVD order, matched via TMDB, TheTVDB, or AniList.

## Music

Embedded tags (`title`, `artist`, `album`, `disc`, `track`) are the primary source, backed up by standard folder layouts:

```text
Music/
  Artist Name/
    Album Name (2024)/
      Disc 1/01 - Track Title.flac
```

## Audiobooks (Audiobookshelf-compatible)

Portico reads embedded tags, folder hierarchies arranged for **Audiobookshelf** unchanged, and common sidecar files:

```text
Audiobooks/
  Author Name/
    Series Name/
      Book 1 - Title/Chapter 01.m4b
    Title (Series #3)/Title.m4b
    1999 - Title {Narrator}/Title.m4b
```

When sidecars exist beside a book's files, Portico reads them in ascending priority (manual edits made in Portico always win):

1. Embedded audio tags and embedded chapters
2. `desc.txt` and `reader.txt`
3. `metadata.opf` / `<file>.opf` (Calibre/EPUB OPF)
4. `book.nfo` / `<file>.nfo`
5. `metadata.json` (Audiobookshelf metadata format)
6. `<file>.portico.json` (Portico per-file sidecar)

Cue sheets (`Title.cue`) take highest precedence for chapter markers.

## Books and comics

Put EPUB, PDF, CBZ, and CBR files in a dedicated **Books** or **Comics** library. Organize by author or series folder; embedded EPUB/OPF metadata and cover images are read automatically.

## Ignoring files and folders

Portico automatically skips dot-prefixed entries, system recycle folders, `.grab` directories, and sample folders. Add a `.ignore` or `.plexignore` file in any library root or subfolder to exclude extra patterns:

```text
# Ignore temporary downloads and scratch folders
*.tmp
Unsorted/
*sample*
```
