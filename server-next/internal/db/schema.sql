-- Portico main database. (Second part: schema_areas.sql, loaded with this file as one schema.)
--
-- Conventions (see server-next/RULES.md):
--   * Times are whole milliseconds since 1970 UTC, in columns ending _at. Durations end _ms.
--   * Anything the API addresses has an integer id for joins and an opaque public_id for the wire.
--   * Every reference is a foreign key with an index. Foreign keys are always enforced.
--   * Small tables are STRICT and may list allowed values in a CHECK.
--   * Large tables (marked "large") are not STRICT and carry no value lists: adding a column
--     to a STRICT table reads every row, and changing a CHECK rewrites the table. Their kind
--     and role columns are integer codes defined in internal/db/codes.go and checked in the
--     one Go function that inserts into each table.
--   * No triggers. Counts kept on a row are updated in the same transaction as their cause.
--   * Before the first release this file is edited in place and nothing else is needed.
--     After it, every change here also needs an upgrade step: see internal/db/upgrade.go.
-- ---------------------------------------------------------------------------------------
-- A. System
-- ---------------------------------------------------------------------------------------
-- The database's version is the highest row. A new database has one row; each upgrade step
-- adds one. background_after is NULL unless the step has background work still to do, and
-- then says how far that work has got.
CREATE TABLE schema_migrations (
  version          INTEGER NOT NULL PRIMARY KEY,
  applied_at       INTEGER NOT NULL,
  background_after INTEGER
) STRICT;

-- Server settings: one row per settings document, as JSON.
CREATE TABLE settings (
  key        TEXT    NOT NULL PRIMARY KEY,
  value      TEXT    NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- All background work. A job must be safe to run twice. Asking twice for the same work is one job.
CREATE TABLE jobs (
  id            INTEGER NOT NULL PRIMARY KEY,
  public_id     TEXT    NOT NULL UNIQUE,
  kind          TEXT    NOT NULL,
  target        TEXT    NOT NULL,
  state         TEXT    NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'running', 'failed', 'done', 'cancelled')),
  priority      INTEGER NOT NULL DEFAULT 0,
  run_after_at  INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  payload       TEXT,
  progress_done INTEGER NOT NULL DEFAULT 0,
  progress_total INTEGER,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER,
  UNIQUE (kind, target)
) STRICT;
CREATE INDEX jobs_next ON jobs (state, priority DESC, run_after_at);
CREATE INDEX jobs_owner ON jobs (owner_user_id) WHERE owner_user_id IS NOT NULL;

-- Keyed creating requests (kept 35 days; clients drop unsent edits at 30).
CREATE TABLE idempotency_keys (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id    INTEGER NOT NULL DEFAULT 0,
  key           TEXT    NOT NULL,
  request_hash  TEXT    NOT NULL,
  created_ref   TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, profile_id, key)
) STRICT, WITHOUT ROWID;
CREATE INDEX idempotency_keys_age ON idempotency_keys (created_at);

-- Admin and security actions. The actor's name is copied so the record outlives the account.
CREATE TABLE audit_log (
  id            INTEGER NOT NULL PRIMARY KEY,
  at            INTEGER NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name    TEXT    NOT NULL,
  action        TEXT    NOT NULL,
  target        TEXT,
  detail        TEXT,
  remote_addr   TEXT
) STRICT;
CREATE INDEX audit_log_at ON audit_log (at);
CREATE INDEX audit_log_actor ON audit_log (actor_user_id) WHERE actor_user_id IS NOT NULL;

-- large. A bounded, numbered list of what changed. Two readers: the search indexer and the
-- clients' events feed. It records deletions too, so it has no foreign keys. Old rows are pruned;
-- a reader whose cursor is older than the oldest row rereads everything.
CREATE TABLE changes (
  id         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  topic      INTEGER NOT NULL,
  op         INTEGER NOT NULL,
  ref_id     INTEGER NOT NULL,
  library_id INTEGER,
  profile_id INTEGER
);

-- ---------------------------------------------------------------------------------------
-- B. Libraries and files
-- ---------------------------------------------------------------------------------------

CREATE TABLE libraries (
  id                INTEGER NOT NULL PRIMARY KEY,
  public_id         TEXT    NOT NULL UNIQUE,
  name              TEXT    NOT NULL,
  kind              TEXT    NOT NULL,
  language          TEXT,
  metadata_provider TEXT,
  options           TEXT,
  position          INTEGER NOT NULL DEFAULT 0,
  scan_number       INTEGER NOT NULL DEFAULT 0,
  last_scan_started_at  INTEGER,
  last_scan_finished_at INTEGER,
  revision          INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;

-- WebDAV, rclone and similar. The secret is encrypted with the server key.
CREATE TABLE remote_sources (
  id         INTEGER NOT NULL PRIMARY KEY,
  public_id  TEXT    NOT NULL UNIQUE,
  kind       TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  config     TEXT    NOT NULL,
  secret     BLOB,
  state      TEXT    NOT NULL DEFAULT 'ok',
  last_error TEXT,
  revision   INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE library_paths (
  id               INTEGER NOT NULL PRIMARY KEY,
  library_id       INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  remote_source_id INTEGER REFERENCES remote_sources(id) ON DELETE RESTRICT,
  path             TEXT    NOT NULL,
  state            TEXT    NOT NULL DEFAULT 'ok',
  last_error       TEXT,
  last_scan_at     INTEGER
) STRICT;
CREATE UNIQUE INDEX library_paths_place ON library_paths (library_id, ifnull(remote_source_id, 0), path);
CREATE INDEX library_paths_remote ON library_paths (remote_source_id) WHERE remote_source_id IS NOT NULL;

-- large. Every folder seen, with its modified time.
CREATE TABLE directories (
  id              INTEGER NOT NULL PRIMARY KEY,
  library_path_id INTEGER NOT NULL REFERENCES library_paths(id) ON DELETE CASCADE,
  parent_id       INTEGER REFERENCES directories(id) ON DELETE CASCADE,
  rel_path        TEXT    NOT NULL,
  modified_ns     INTEGER NOT NULL,
  seen_scan       INTEGER NOT NULL,
  UNIQUE (library_path_id, rel_path)
);
CREATE INDEX directories_parent ON directories (parent_id);

-- large. Every file found: media, subtitle, artwork, NFO, lyrics. A disc title is the playlist
-- file inside the disc folder. Probe facts about the whole file live here; its tracks are
-- media_streams rows. seen_scan is the scan that added or last changed the row. problem is why
-- the file is in the library's Files skipped list, or NULL.
CREATE TABLE files (
  id            INTEGER NOT NULL PRIMARY KEY,
  directory_id  INTEGER NOT NULL REFERENCES directories(id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  role          INTEGER NOT NULL,
  size          INTEGER NOT NULL CHECK (size >= 0),
  modified_ns   INTEGER NOT NULL,
  fingerprint   TEXT,
  seen_scan     INTEGER NOT NULL,
  missing_since_at INTEGER,
  media_id      INTEGER REFERENCES media(id) ON DELETE SET NULL,
  probed_at     INTEGER,
  probe_version INTEGER NOT NULL DEFAULT 0,
  container     TEXT,
  duration_ms   INTEGER,
  bitrate       INTEGER,
  extra         TEXT,
  problem       INTEGER,
  -- A music file measured exactly, as JSON: what a player's own music engine needs to join
  -- one song to the next without a gap. Made the first time the file is played that way; a
  -- scan that reads the file again clears it.
  audio_exact   TEXT,
  UNIQUE (directory_id, name)
);
CREATE INDEX files_fingerprint ON files (fingerprint) WHERE fingerprint IS NOT NULL;
CREATE INDEX files_sidecar ON files (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX files_unprobed ON files (probe_version, id) WHERE probed_at IS NULL;
-- A media file found at a new place with the size and modified time of one that is gone is the
-- same file, moved.
CREATE INDEX files_same ON files (size, modified_ns) WHERE role = 1;
CREATE INDEX files_problem ON files (directory_id) WHERE problem IS NOT NULL;

-- ---------------------------------------------------------------------------------------
-- C. Catalogue
-- ---------------------------------------------------------------------------------------

-- large. Everything a person can browse: film, show, season, episode, artist, album, track,
-- audiobook, book, comic, issue, series, collection. A new media type is a new kind code.
-- locked_fields is a JSON list of the fields and lists a person locked, by editing them or
-- without: a refresh from a provider changes none of them. local_fields is a JSON object that
-- says where a value came from when it is not the provider's: field name to "file" (an NFO
-- file or the file's own tags gave it, and a provider never replaces it) or "edit" (a person
-- typed it). A field in neither has the provider's value, or the name its files gave.
-- refreshed_at is when a provider was last asked about the title, and refresh_due when a
-- matched top-level title is next due to be asked again (see refresh_due.go).
CREATE TABLE items (
  id               INTEGER NOT NULL PRIMARY KEY,
  public_id        TEXT    NOT NULL UNIQUE,
  library_id       INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  kind             INTEGER NOT NULL,
  parent_id        INTEGER REFERENCES items(id) ON DELETE CASCADE,
  root_id          INTEGER REFERENCES items(id) ON DELETE CASCADE,
  index_number     INTEGER,
  parent_index     INTEGER,
  title            TEXT    NOT NULL,
  sort_title       TEXT    NOT NULL,
  original_title   TEXT,
  year             INTEGER,
  release_date     TEXT,
  added_at         INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  content_rating   TEXT,
  rating_age       INTEGER,
  community_rating REAL,
  critic_rating    REAL,
  duration_ms      INTEGER,
  summary          TEXT,
  tagline          TEXT,
  edition          TEXT,
  match_state      INTEGER NOT NULL DEFAULT 0,
  locked_fields    TEXT,
  local_fields     TEXT,
  refreshed_at     INTEGER,
  refresh_due      INTEGER,
  -- A book's or comic's publication: 0 a book, 1 a magazine, 2 a newspaper. Only the file's own
  -- explicit field (an EPUB's dc:type, a comic's ComicInfo Format) or the owner's edit sets it; an
  -- issue's date is its release_date.
  word_count       INTEGER,
  publication      INTEGER NOT NULL DEFAULT 0,
  child_count      INTEGER NOT NULL DEFAULT 0,
  leaf_count       INTEGER NOT NULL DEFAULT 0,
  -- The labels that cover the item: its own, its season's or album's and its show's or
  -- artist's, as tag ids in ascending order between commas (",4,11,"), or NULL for none.
  -- A profile with a blocked label is kept from an item by this one value. Only
  -- labelsChanged writes it (covering_labels.go). A database that gains this column by an
  -- upgrade must have it filled (RebuildCoveringLabels) before the server answers anyone:
  -- until then NULL would show a profile what its blocked labels hide.
  labels           TEXT,
  -- The width of the item's widest version, for the sort by resolution. Whatever adds a
  -- version, moves one or reads a new picture size calls versionsChanged in the same transaction.
  best_width       INTEGER,
  -- What the item's own versions take on disk, for the sort by file size, and the resolution
  -- classes it has a version in, for the resolution filter's counts: 1 SD, 2 720p, 4 1080p,
  -- 8 4K, added together. versionsChanged writes both, with best_width.
  file_size        INTEGER,
  resolutions      INTEGER NOT NULL DEFAULT 0,
  -- For a show, season, artist, album, collection or series: 1 when some playable title it
  -- holds (under it, or by relation for a collection or a book series) is rated or covered
  -- by labels differently from it, so a profile may see it and none of what it holds. Every
  -- other holder skips that check. Only flagHolders and collectionsRated write it, and
  -- ordinary writes only ever set it (holder_flags.go). A database that gains this column by
  -- an upgrade must have it filled (RebuildHolderFlags) before the server answers anyone:
  -- until then a holder whose titles are all hidden from a profile still lists for it.
  may_empty        INTEGER NOT NULL DEFAULT 0 CHECK (may_empty IN (0, 1)),
  last_child_added_at INTEGER,
  home_added_at    INTEGER GENERATED ALWAYS AS (max(added_at, ifnull(last_child_added_at, 0))) VIRTUAL,
  available        INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  missing_since_at INTEGER,
  revision         INTEGER NOT NULL DEFAULT 1,
  extra            TEXT
);
CREATE INDEX items_by_title ON items (library_id, kind, sort_title, id, rating_age); -- The list indexes include ratings for skips and counts.
CREATE INDEX items_by_added ON items (library_id, kind, added_at, id, rating_age);
CREATE INDEX items_by_year ON items (library_id, kind, year, id, rating_age);
CREATE INDEX items_by_release ON items (library_id, kind, release_date, id, rating_age, year); -- year covers release-ordered decade pages
-- Home walks eligible cards across libraries. The WHERE clauses match ItemQuery.filters.
CREATE INDEX items_home_added ON items (home_added_at, id, rating_age, library_id, kind, parent_id, labels, may_empty, leaf_count)
  WHERE (kind IN (1,2,6,8,9,10,12) OR (kind IN (4,7,11) AND parent_id IS NULL));
CREATE INDEX items_home_release ON items (release_date, id, rating_age, library_id, kind, parent_id, labels, may_empty, leaf_count)
  WHERE release_date > '' AND (kind IN (1,2,6,8,9,10,12) OR (kind IN (4,7,11) AND parent_id IS NULL));
-- These indexes keep library pages ordered by duration, community rating and resolution.
CREATE INDEX items_by_duration ON items (library_id, kind, duration_ms, id, rating_age);
CREATE INDEX items_by_community_rating ON items (library_id, kind, community_rating, id, rating_age);
CREATE INDEX items_by_resolution ON items (library_id, kind, best_width, id, rating_age, resolutions);
-- For a profile with a rating limit: how many titles of a kind it may see, and which, when few.
CREATE INDEX items_by_rating ON items (library_id, kind, rating_age);
-- The few items a label covers, so "what does this label hide in this library" reads only them.
CREATE INDEX items_labelled ON items (library_id, kind, labels) WHERE labels IS NOT NULL;
-- The few holders a profile could be left with nothing under (see may_empty).
CREATE INDEX items_may_empty ON items (library_id, kind) WHERE may_empty = 1;
CREATE INDEX items_children ON items (parent_id, parent_index, index_number, id);
-- Ends with rating_age for the same reason: what is under a title is counted for a profile
-- with a rating limit from the index alone.
CREATE INDEX items_descendants ON items (root_id, kind, parent_index, index_number, id, rating_age);
-- Three reads of the matcher, each over top-level titles (an episode follows its show):
-- titles no provider has been asked about yet, a library's Unmatched items list (looked up
-- without a confident answer; a title kept as it is is off the list), and matched titles by
-- when they were last refreshed. All three also hold albums (kind 6), what a music provider
-- is asked about: an album added later to a matched artist is found and refreshed.
CREATE INDEX items_to_match ON items (library_id, id) WHERE match_state = 0 AND (parent_id IS NULL OR kind = 6);
CREATE INDEX items_unmatched ON items (library_id, sort_title, id) WHERE match_state = 3;
CREATE INDEX items_to_refresh ON items (library_id, refreshed_at, id) WHERE match_state IN (1, 2) AND (parent_id IS NULL OR kind = 6);
-- The matched titles due a refresh, in the order they fall due: a read of only what is due.
CREATE INDEX items_due ON items (library_id, refresh_due, id) WHERE match_state IN (1, 2) AND (parent_id IS NULL OR kind = 6);

-- large. "This folder, file or embedded ID means that item." Unique, so a rescan or a repeated
-- job cannot create a second copy of a title, and a merged title stays merged.
CREATE TABLE item_keys (
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  kind       INTEGER NOT NULL,
  key        TEXT    NOT NULL,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (library_id, kind, key)
) WITHOUT ROWID;
CREATE INDEX item_keys_item ON item_keys (item_id);

-- large. TMDB, TVDB, IMDb, MusicBrainz, ISBN and similar ids, for matching.
CREATE TABLE item_external_ids (
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  provider    TEXT    NOT NULL,
  external_id TEXT    NOT NULL,
  PRIMARY KEY (item_id, provider)
) WITHOUT ROWID;
CREATE INDEX item_external_ids_lookup ON item_external_ids (provider, external_id);

-- large. One playable version of an item: a 4K copy and a 1080p copy are two rows.
-- The summary columns are copied from the probe so lists can filter and show badges.
CREATE TABLE media (
  id          INTEGER NOT NULL PRIMARY KEY,
  public_id   TEXT    NOT NULL UNIQUE,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL DEFAULT 0,
  name        TEXT,
  edition     TEXT,
  container   TEXT,
  duration_ms INTEGER,
  bitrate     INTEGER,
  size        INTEGER,
  width       INTEGER,
  height      INTEGER,
  video_codec TEXT,
  audio_codec TEXT,
  audio_channels INTEGER,
  hdr         TEXT,
  added_at    INTEGER NOT NULL,
  extra       TEXT
);
CREATE INDEX media_item ON media (item_id, position);

-- large. Which file, or which range of a file, makes up each part of a version: split films,
-- CUE tracks in one file, two episodes in one file, disc clips.
CREATE TABLE media_parts (
  media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  file_id  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  start_ms INTEGER CHECK (start_ms IS NULL OR start_ms >= 0),
  end_ms   INTEGER CHECK (end_ms IS NULL OR start_ms IS NULL OR end_ms >= start_ms),
  PRIMARY KEY (media_id, position)
) WITHOUT ROWID;
CREATE INDEX media_parts_file ON media_parts (file_id);

-- large. Video, audio and subtitle tracks. Attached to the file, not the part: a 20-track CUE
-- album in one FLAC file has one set of streams. An external subtitle file has one row here.
CREATE TABLE media_streams (
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  stream_index   INTEGER NOT NULL,
  kind           INTEGER NOT NULL,
  codec          TEXT,
  profile        TEXT,
  language       TEXT,
  title          TEXT,
  is_default     INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  is_forced      INTEGER NOT NULL DEFAULT 0 CHECK (is_forced IN (0, 1)),
  is_hearing_impaired INTEGER NOT NULL DEFAULT 0 CHECK (is_hearing_impaired IN (0, 1)),
  bitrate        INTEGER,
  width          INTEGER,
  height         INTEGER,
  frame_rate     REAL,
  bit_depth      INTEGER,
  hdr            TEXT,
  channels       INTEGER,
  channel_layout TEXT,
  sample_rate    INTEGER,
  extra          TEXT,
  PRIMARY KEY (file_id, stream_index)
) WITHOUT ROWID;

-- large. Chapters, intros, credits, recaps and adverts, per version because timings differ.
CREATE TABLE media_markers (
  id       INTEGER NOT NULL PRIMARY KEY,
  media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  kind     INTEGER NOT NULL,
  source   INTEGER NOT NULL,
  start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
  end_ms   INTEGER NOT NULL,
  title    TEXT,
  dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)),
  confidence REAL NOT NULL DEFAULT 0,
  provenance TEXT NOT NULL DEFAULT '',
  CHECK (end_ms >= start_ms)
);
CREATE INDEX media_markers_media ON media_markers (media_id, start_ms);

-- Genres, studios, networks, countries, labels, moods.
CREATE TABLE tags (
  id        INTEGER NOT NULL PRIMARY KEY,
  public_id TEXT    NOT NULL UNIQUE,
  kind      TEXT    NOT NULL,
  name      TEXT    NOT NULL,
  norm_name TEXT    NOT NULL,
  UNIQUE (kind, norm_name)
) STRICT;

-- large. library_id, kind and rating_age are copies of the item's own. With them, "how many
-- films in this library carry this tag", "which tags do this library's films carry", and
-- both again for a profile with a rating limit, are answered from an index without reading a
-- row of items. The library and kind of an item never change. Its rating can: whatever
-- changes it calls ratingChanged in the same transaction, which writes it here again. Rows
-- are made only by tagItem, which takes all three copies from the item.
CREATE TABLE item_tags (
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  kind       INTEGER NOT NULL,
  rating_age INTEGER,
  PRIMARY KEY (item_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX item_tags_tag ON item_tags (tag_id, library_id, kind, item_id);
CREATE INDEX item_tags_library ON item_tags (library_id, kind, tag_id, rating_age);

-- large. Actors, directors, authors, narrators, artists' members.
CREATE TABLE people (
  id           INTEGER NOT NULL PRIMARY KEY,
  public_id    TEXT    NOT NULL UNIQUE,
  name         TEXT    NOT NULL,
  sort_name    TEXT    NOT NULL,
  biography    TEXT,
  birth_date   TEXT,
  death_date   TEXT,
  birthplace   TEXT,
  refreshed_at INTEGER,
  updated_at   INTEGER NOT NULL,
  extra        TEXT
);
CREATE INDEX people_by_name ON people (sort_name, id);

-- large. One person per provider id, so matching never makes a duplicate person.
CREATE TABLE person_external_ids (
  provider    TEXT    NOT NULL,
  external_id TEXT    NOT NULL,
  person_id   INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  PRIMARY KEY (provider, external_id)
) WITHOUT ROWID;
CREATE INDEX person_external_ids_person ON person_external_ids (person_id);

-- large. Who did what on an item, in display order. library_id and rating_age are copies of
-- the item's own, as on item_tags and kept the same way (creditItem, ratingChanged): a
-- library's authors and narrators are listed and counted from credits_library_role alone.
CREATE TABLE credits (
  item_id   INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position  INTEGER NOT NULL,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role      INTEGER NOT NULL,
  character TEXT,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  rating_age INTEGER,
  PRIMARY KEY (item_id, position)
) WITHOUT ROWID;
CREATE INDEX credits_person ON credits (person_id, role, item_id);
CREATE INDEX credits_library_role ON credits (library_id, role, person_id, item_id, rating_age);

-- large. Typed links between items: member of a collection, extra or trailer of a film,
-- guest artist on a track, book in a series. item_id is always the one that holds (the
-- collection, the film, the series) and related_item_id the one held, in position order, so
-- a collection's films are read through the primary key and a film's collections through
-- item_relations_reverse.
CREATE TABLE item_relations (
  item_id         INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind            INTEGER NOT NULL,
  related_item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, kind, related_item_id)
) WITHOUT ROWID;
CREATE INDEX item_relations_reverse ON item_relations (related_item_id, kind, item_id);

-- large. Artwork choices. Each row belongs to exactly one owner. The picture itself is a file
-- in the data folder named by its content hash; a provider's picture nobody has needed yet has
-- only its source_url. file_id is the library file a picture beside the media was copied
-- from: when that file changes or goes, so does the row. selected is the picture shown for the
-- role; locked says a person chose it, and then no scan or refresh selects another.
CREATE TABLE images (
  id         INTEGER NOT NULL PRIMARY KEY,
  item_id    INTEGER REFERENCES items(id) ON DELETE CASCADE,
  person_id  INTEGER REFERENCES people(id) ON DELETE CASCADE,
  profile_id INTEGER REFERENCES profiles(id) ON DELETE CASCADE,
  file_id    INTEGER REFERENCES files(id) ON DELETE CASCADE,
  role       INTEGER NOT NULL,
  source     INTEGER NOT NULL,
  file_hash  TEXT,
  source_url TEXT,
  width      INTEGER,
  height     INTEGER,
  language   TEXT,
  placeholder TEXT,
  position   INTEGER NOT NULL DEFAULT 0,
  selected   INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0, 1)),
  locked     INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  CHECK ((item_id IS NOT NULL) + (person_id IS NOT NULL) + (profile_id IS NOT NULL) = 1)
);
CREATE INDEX images_item ON images (item_id, role, selected) WHERE item_id IS NOT NULL;
CREATE INDEX images_item_selected ON images (item_id, role, file_hash, width, height, placeholder) WHERE item_id IS NOT NULL AND selected = 1;
CREATE INDEX images_person ON images (person_id, role, selected) WHERE person_id IS NOT NULL;
CREATE INDEX images_person_selected ON images (person_id, role, file_hash, width, height, placeholder) WHERE person_id IS NOT NULL AND selected = 1;
CREATE INDEX images_profile ON images (profile_id) WHERE profile_id IS NOT NULL;
CREATE INDEX images_file ON images (file_id) WHERE file_id IS NOT NULL;
-- A provider's pictures recorded by a lookup and not fetched yet: the picture pass reads only these.
CREATE INDEX images_to_fetch ON images (id) WHERE file_hash IS NULL AND source = 3;

-- large. Subtitles a person uploaded or the server downloaded for one version, which a rescan
-- cannot find again. (A subtitle inside the file or beside it is a media_streams row.) The
-- text is a file in the data folder named by its content hash. source is upload or provider;
-- provider_ref is the provider's own id for it, so the same one is not downloaded twice.
CREATE TABLE subtitles (
  id           INTEGER NOT NULL PRIMARY KEY,
  public_id    TEXT    NOT NULL UNIQUE,
  media_id     INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  source       INTEGER NOT NULL,
  provider     TEXT,
  provider_ref TEXT,
  file_hash    TEXT    NOT NULL,
  format       TEXT    NOT NULL,
  language     TEXT,
  title        TEXT,
  is_forced    INTEGER NOT NULL DEFAULT 0 CHECK (is_forced IN (0, 1)),
  is_hearing_impaired INTEGER NOT NULL DEFAULT 0 CHECK (is_hearing_impaired IN (0, 1)),
  created_at   INTEGER NOT NULL
);
-- Unique, so one provider's subtitle is one row for a version. An upload has no provider_ref.
CREATE UNIQUE INDEX subtitles_media ON subtitles (media_id, provider, provider_ref);

-- large. A song's lyrics that a rescan cannot find again: read from the file's tags, fetched
-- from the library's lyrics source, or pasted by the owner. (A lyrics file beside the song is
-- read from disk.) One row per song: pasted lyrics are what everyone sees and no fetch
-- replaces them. body is NULL when a fetch found nothing, so it is not asked again at once.
CREATE TABLE lyrics (
  item_id    INTEGER NOT NULL PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  source     INTEGER NOT NULL,
  body       TEXT,
  timed      INTEGER NOT NULL DEFAULT 0 CHECK (timed IN (0, 1)),
  language   TEXT,
  updated_at INTEGER NOT NULL
);

-- large. The changes people made to a title's details, pictures or match: the editor's
-- History, and what "Undo to before this" puts back. before is the title as it was before
-- the change (fields, lists, locks, chosen pictures and match) as JSON, and after the title
-- as the change left it, written in the same transaction: Undo puts back only what differs
-- between the two, so a refresh or a later change is never taken for this one. The newest 20
-- per title are kept. Refreshes and scans are not recorded.
CREATE TABLE metadata_history (
  id      INTEGER NOT NULL PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  at      INTEGER NOT NULL,
  kind    INTEGER NOT NULL,
  before  TEXT    NOT NULL,
  after   TEXT
);
CREATE INDEX metadata_history_item ON metadata_history (item_id, id);

-- ---------------------------------------------------------------------------------------
-- D. Users, sign-in and access
-- ---------------------------------------------------------------------------------------

-- two_factor_secret is set when enrolment starts and counts once two_factor_enabled_at is set.
-- two_factor_last_step is the last authenticator time step accepted, so one code works once.
CREATE TABLE users (
  id                  INTEGER NOT NULL PRIMARY KEY,
  public_id           TEXT    NOT NULL UNIQUE,
  username            TEXT    NOT NULL UNIQUE,
  email               TEXT,
  password_hash       TEXT,
  password_changed_at INTEGER,
  role                TEXT    NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  all_libraries       INTEGER NOT NULL DEFAULT 1 CHECK (all_libraries IN (0, 1)),
  -- Added with the seven-area outline. portico_account_id is the Portico Account this account
  -- signs in with, and is NULL for every account of a local server. state is 'active', or why
  -- the account cannot sign in for now: 'waiting' to move after the kind of sign-in changed,
  -- 'left' the server, or 'not_moved' when the owner finished a move without it. The allow_
  -- switches are what the whole account may do; a profile's own switch can only narrow them.
  -- The owner may always record, whatever allow_dvr says.
  portico_account_id  TEXT,
  state               TEXT    NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'waiting', 'left', 'not_moved')),
  allow_downloads     INTEGER NOT NULL DEFAULT 1 CHECK (allow_downloads IN (0, 1)),
  allow_live_tv       INTEGER NOT NULL DEFAULT 1 CHECK (allow_live_tv IN (0, 1)),
  allow_dvr           INTEGER NOT NULL DEFAULT 0 CHECK (allow_dvr IN (0, 1)),
  allow_watch_together INTEGER NOT NULL DEFAULT 1 CHECK (allow_watch_together IN (0, 1)),
  allow_tokens        INTEGER NOT NULL DEFAULT 1 CHECK (allow_tokens IN (0, 1)),
  -- What the owner or an admin holds the whole account to, and its own person cannot lift.
  -- home_only: usable on the home network only. viewing_hours: the times of the week it may
  -- be used, as JSON; NULL is any time. max_rating_age and allow_unrated bind every profile
  -- as well as the profile's own.
  -- max_profiles: how many profiles the account may have; NULL is the server's eight.
  home_only           INTEGER NOT NULL DEFAULT 0 CHECK (home_only IN (0, 1)),
  viewing_hours       TEXT,
  max_rating_age      INTEGER,
  allow_unrated       INTEGER NOT NULL DEFAULT 0 CHECK (allow_unrated IN (0, 1)),
  max_profiles        INTEGER,
  two_factor_secret   BLOB,
  two_factor_enabled_at INTEGER,
  two_factor_last_step INTEGER,
  disabled_at         INTEGER,
  notes               TEXT,
  extra               TEXT,
  revision            INTEGER NOT NULL DEFAULT 1,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX users_portico_account ON users (portico_account_id) WHERE portico_account_id IS NOT NULL;

-- Viewing profiles. Each account has one main profile (is_primary), made with the account: it
-- cannot be deleted, and only it carries the account's owner or admin role. access_changed_at moves whenever what the profile may see changes, and
-- clients throw their cache away. History shows no play from before history_cleared_at, and
-- recommendations learn from no play or favourite from before taste_reset_at.
CREATE TABLE profiles (
  id                 INTEGER NOT NULL PRIMARY KEY,
  public_id          TEXT    NOT NULL UNIQUE,
  user_id            INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name               TEXT    NOT NULL,
  color              TEXT    NOT NULL DEFAULT 'blue',
  is_primary         INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  position           INTEGER NOT NULL DEFAULT 0,
  pin_hash           TEXT,
  max_rating_age     INTEGER,
  allow_unrated      INTEGER NOT NULL DEFAULT 0 CHECK (allow_unrated IN (0, 1)),
  all_libraries      INTEGER NOT NULL DEFAULT 1 CHECK (all_libraries IN (0, 1)),
  allow_downloads    INTEGER NOT NULL DEFAULT 1 CHECK (allow_downloads IN (0, 1)),
  allow_live_tv      INTEGER NOT NULL DEFAULT 1 CHECK (allow_live_tv IN (0, 1)),
  allow_dvr          INTEGER NOT NULL DEFAULT 1 CHECK (allow_dvr IN (0, 1)),
  allow_watch_together INTEGER NOT NULL DEFAULT 1 CHECK (allow_watch_together IN (0, 1)),
  access_changed_at  INTEGER NOT NULL,
  history_cleared_at INTEGER,
  taste_reset_at     INTEGER,
  extra              TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
) STRICT;
CREATE INDEX profiles_user ON profiles (user_id, position);
CREATE UNIQUE INDEX profiles_primary ON profiles (user_id) WHERE is_primary = 1;

-- One row per app install or browser. client_id is the id the app made for itself.
CREATE TABLE devices (
  id           INTEGER NOT NULL PRIMARY KEY,
  public_id    TEXT    NOT NULL UNIQUE,
  client_id    TEXT    NOT NULL UNIQUE,
  name         TEXT    NOT NULL,
  platform     TEXT,
  app          TEXT,
  app_version  TEXT,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT;

-- What a device's players can do, as the app last published it: one JSON document that can
-- describe more than one player on the device. Not a column on devices, because that row is
-- rewritten whenever the device is seen and this document is several kilobytes.
CREATE TABLE device_capabilities (
  device_id  INTEGER NOT NULL PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  document   TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- Which libraries a member, a profile or a not-yet-accepted invitation may see.
-- Only read when the owner's all_libraries flag is 0.
CREATE TABLE library_access (
  id            INTEGER NOT NULL PRIMARY KEY,
  library_id    INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,
  profile_id    INTEGER REFERENCES profiles(id) ON DELETE CASCADE,
  invitation_id INTEGER REFERENCES invitations(id) ON DELETE CASCADE,
  CHECK ((user_id IS NOT NULL) + (profile_id IS NOT NULL) + (invitation_id IS NOT NULL) = 1)
) STRICT;
CREATE UNIQUE INDEX library_access_user ON library_access (user_id, library_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX library_access_profile ON library_access (profile_id, library_id) WHERE profile_id IS NOT NULL;
CREATE UNIQUE INDEX library_access_invitation ON library_access (invitation_id, library_id) WHERE invitation_id IS NOT NULL;
CREATE INDEX library_access_library ON library_access (library_id);

-- Labels a profile must never be shown. (Blocked channels join this table with Live TV.)
CREATE TABLE profile_restrictions (
  profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (profile_id, tag_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX profile_restrictions_tag ON profile_restrictions (tag_id);

-- Labels the owner or an admin keeps from every profile of an account.
CREATE TABLE account_restrictions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, tag_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX account_restrictions_tag ON account_restrictions (tag_id);

-- One row per sign-in. The refresh token rotates on each renewal. The previous token's hash and
-- the request id it was renewed with are kept until the next renewal, so a renewal whose reply
-- was lost can be repeated; any other use of an old token revokes the session. profile_id is
-- NULL until a profile is selected. scope is 'app', or 'member' for a sign-in that never has
-- more than a member's rights: a TV approved from a profile other than the main one.
CREATE TABLE sessions (
  id                    INTEGER NOT NULL PRIMARY KEY,
  public_id             TEXT    NOT NULL UNIQUE,
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id            INTEGER REFERENCES profiles(id) ON DELETE CASCADE,
  device_id             INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  scope                 TEXT    NOT NULL DEFAULT 'app', -- or 'member', or 'enrol': may only set up two-step sign-in
  refresh_hash          TEXT    NOT NULL UNIQUE,
  previous_refresh_hash TEXT,
  previous_request_id   TEXT,
  previous_at           INTEGER,
  token_generation      INTEGER NOT NULL DEFAULT 1,
  created_at            INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,
  last_used_at          INTEGER NOT NULL,
  revoked_at            INTEGER,
  revoked_reason        TEXT,
  remote_addr           TEXT,
  -- Until when a main profile entered with a remembered PIN counts as having typed it; NULL when typed and not remembered, or there is none.
  manage_until_at       INTEGER,
  second_step_at        INTEGER, -- when this sign-in showed a two-step code; NULL: only the password, or approved from another device
  pin_memory_from_generation INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_profile ON sessions (profile_id) WHERE profile_id IS NOT NULL;
CREATE INDEX sessions_device ON sessions (device_id);
-- Every short-lived single-use secret: password reset, TV sign-in code, two-step challenge,
-- recovery code. Redeeming is one UPDATE ... WHERE used_at IS NULL, so exactly one caller wins.
CREATE TABLE auth_codes (
  code_hash  TEXT    NOT NULL PRIMARY KEY,
  kind       TEXT    NOT NULL,
  user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  payload    TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
) STRICT, WITHOUT ROWID;
CREATE INDEX auth_codes_user ON auth_codes (user_id, kind) WHERE user_id IS NOT NULL;
CREATE INDEX auth_codes_expiry ON auth_codes (expires_at);

-- Invitations an admin can list, edit and revoke. Library grants are library_access rows.
CREATE TABLE invitations (
  id                 INTEGER NOT NULL PRIMARY KEY,
  public_id          TEXT    NOT NULL UNIQUE,
  code_hash          TEXT    NOT NULL UNIQUE,
  created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  accepted_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  role               TEXT    NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  state              TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'revoked')),
  all_libraries      INTEGER NOT NULL DEFAULT 1 CHECK (all_libraries IN (0, 1)),
  note               TEXT,
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL,
  accepted_at        INTEGER,
  -- limits: what the account it creates is held to from its first sign-in, as the JSON of
  -- an AccountLimits; blocked labels by public id.
  limits             TEXT    NOT NULL
) STRICT;
CREATE INDEX invitations_creator ON invitations (created_by_user_id) WHERE created_by_user_id IS NOT NULL;
CREATE INDEX invitations_accepted ON invitations (accepted_user_id) WHERE accepted_user_id IS NOT NULL;

-- Failed-attempt counts that survive a restart. A limit slows a source down; it never locks
-- an account. Unknown and known usernames are counted the same way. Keys are kept hashed;
-- shown_key is the readable address of a blocked network, so the owner can see and unblock it.
CREATE TABLE auth_limits (
  bucket          TEXT    NOT NULL,
  key_hash        TEXT    NOT NULL,
  failures        INTEGER NOT NULL DEFAULT 0,
  last_failure_at INTEGER NOT NULL,
  blocked_until_at INTEGER,
  shown_key       TEXT,
  PRIMARY KEY (bucket, key_hash)
) STRICT, WITHOUT ROWID;

-- Long-lived credentials for tools: API keys, personal tokens and app passwords.
CREATE TABLE api_keys (
  id           INTEGER NOT NULL PRIMARY KEY,
  public_id    TEXT    NOT NULL UNIQUE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL CHECK (kind IN ('api_key', 'personal_token', 'app_password')),
  name         TEXT    NOT NULL,
  key_hash     TEXT    NOT NULL UNIQUE,
  scopes       TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at   INTEGER,
  revoked_at   INTEGER,
  -- The profile the key acts as and sees as: the one it was made from. NULL is the account's
  -- main profile.
  profile_id   INTEGER REFERENCES profiles(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX api_keys_user ON api_keys (user_id);
CREATE INDEX api_keys_profile ON api_keys (profile_id) WHERE profile_id IS NOT NULL;

-- A profile's own settings, as key and JSON value. A row with no device_class and no device
-- applies everywhere; one with a device_class to that kind of device (web, mobile, tablet,
-- television); one with a device to that device alone. The narrowest row wins.
CREATE TABLE preferences (
  id           INTEGER NOT NULL PRIMARY KEY,
  profile_id   INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  device_class TEXT    NOT NULL DEFAULT '',
  device_id    INTEGER REFERENCES devices(id) ON DELETE CASCADE,
  key          TEXT    NOT NULL,
  value        TEXT    NOT NULL,
  updated_at   INTEGER NOT NULL,
  CHECK (device_class = '' OR device_id IS NULL)
) STRICT;
CREATE UNIQUE INDEX preferences_key ON preferences (profile_id, device_class, ifnull(device_id, 0), key);
CREATE INDEX preferences_device ON preferences (device_id) WHERE device_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------
-- F. Per-user state
-- ---------------------------------------------------------------------------------------

-- large. One row per profile per item. Each deliberate choice carries the time it was made,
-- so when devices sync the later edit wins field by field. A progress report never undoes a
-- later deliberate watched or unwatched. hidden is "Not interested". continue_dismissed_at is
-- when the title was removed from Continue Watching: it stays off that row until it is played
-- again (last_played_at later than it).
CREATE TABLE user_item_state (
  profile_id       INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  item_id          INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position_ms      INTEGER,
  position_text    TEXT,
  position_at      INTEGER,
  played           INTEGER NOT NULL DEFAULT 0 CHECK (played IN (0, 1)),
  played_at        INTEGER,
  play_count       INTEGER NOT NULL DEFAULT 0,
  last_played_at   INTEGER,
  favorite         INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
  favorite_at      INTEGER,
  in_list          INTEGER NOT NULL DEFAULT 0 CHECK (in_list IN (0, 1)),
  in_list_at       INTEGER,
  hidden           INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  hidden_at        INTEGER,
  rating           INTEGER,
  rating_at        INTEGER,
  audio_language   TEXT,
  subtitle_language TEXT,
  subtitle_offset_ms INTEGER,
  continue_dismissed_at INTEGER,
  updated_at       INTEGER NOT NULL,
  -- The item's kind, which never changes: every insert copies it. With it the watched episodes
  -- a show's next episode is offered from are read apart from the songs a profile has played.
  item_kind        INTEGER NOT NULL,
  PRIMARY KEY (profile_id, item_id)
) WITHOUT ROWID;
CREATE INDEX user_item_state_item ON user_item_state (item_id);
CREATE INDEX user_item_state_recent ON user_item_state (profile_id, last_played_at) WHERE last_played_at IS NOT NULL;
CREATE INDEX user_item_state_favorites ON user_item_state (profile_id, favorite_at) WHERE favorite = 1;
CREATE INDEX user_item_state_my_list ON user_item_state (profile_id, in_list_at) WHERE in_list = 1;

-- large. One row per finished play, kept for good: it is the owner's record of what was
-- played on the server. The title is copied so the row survives the title's deletion, and the
-- profile's and the account's names as they were at the play are copied so it survives theirs:
-- profile_id then goes null. A profile's own History reads its rows by profile_id, so it is
-- gone with the profile.
-- client_event_id makes a repeated report count once. hidden_from_profile is 1 for a play
-- made while the profile had history paused: the owner's play record has it, and nothing
-- the profile itself is shown does.
CREATE TABLE play_history (
  id              INTEGER NOT NULL PRIMARY KEY,
  profile_id      INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
  profile_name    TEXT    NOT NULL,
  account_name    TEXT    NOT NULL,
  item_id         INTEGER REFERENCES items(id) ON DELETE SET NULL, holder_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  device_id       INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  client_event_id TEXT    NOT NULL,
  played_at       INTEGER NOT NULL,
  watched_ms      INTEGER,
  item_kind       INTEGER NOT NULL,
  title           TEXT    NOT NULL,
  subtitle        TEXT,
  hidden_from_profile INTEGER NOT NULL DEFAULT 0 CHECK (hidden_from_profile IN (0, 1)),
  -- For the owner's Play history. user_id and library_id are the account and the library, for
  -- its filters; they go NULL when those are removed, and the job that removes a library or an
  -- account clears them a batch at a time first, so the delete itself finds none left.
  -- device_name is the device's name at the play. away is 1 for a play from outside the home
  -- networks. delivery is how it was delivered, as a code; 0 is not known.
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  library_id      INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
  device_name     TEXT    NOT NULL DEFAULT '',
  away            INTEGER NOT NULL DEFAULT 0 CHECK (away IN (0, 1)),
  delivery        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (profile_id, client_event_id)
);
CREATE INDEX play_history_profile ON play_history (profile_id, played_at);
CREATE INDEX play_history_played ON play_history (played_at);
CREATE INDEX play_history_item ON play_history (item_id) WHERE item_id IS NOT NULL; CREATE INDEX play_history_holder ON play_history (holder_id) WHERE holder_id IS NOT NULL;
CREATE INDEX play_history_device ON play_history (device_id) WHERE device_id IS NOT NULL;
CREATE INDEX play_history_user ON play_history (user_id, played_at) WHERE user_id IS NOT NULL;
CREATE INDEX play_history_library ON play_history (library_id, played_at) WHERE library_id IS NOT NULL;

-- Playlists, collections people make, and saved views, each belonging to the profile that
-- made it. A library's own collections, made automatically or by the owner, are items of kind
-- collection with their films in item_relations. everyone is 1 for a collection its maker made
-- visible to everyone on the server. A saved view is on one library, and rules holds its sort
-- and filters as the query string of the item list. Pins are each profile's own, so they are
-- not kept here. revision moves with every change and is the list's ETag.
CREATE TABLE lists (
  id               INTEGER NOT NULL PRIMARY KEY,
  public_id        TEXT    NOT NULL UNIQUE,
  kind             TEXT    NOT NULL CHECK (kind IN ('playlist', 'collection', 'saved_view')),
  owner_profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  library_id       INTEGER REFERENCES libraries(id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  sort_name        TEXT    NOT NULL,
  description      TEXT,
  rules            TEXT,
  everyone         INTEGER NOT NULL DEFAULT 0 CHECK (everyone IN (0, 1)),
  entry_count      INTEGER NOT NULL DEFAULT 0,
  revision         INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  CHECK ((kind = 'saved_view') = (library_id IS NOT NULL)),
  CHECK (everyone = 0 OR kind = 'collection')
) STRICT;
CREATE INDEX lists_owner ON lists (owner_profile_id, kind, sort_name);
CREATE INDEX lists_library ON lists (library_id) WHERE library_id IS NOT NULL;
CREATE INDEX lists_everyone ON lists (kind, sort_name) WHERE everyone = 1;

-- large. Ordered entries. Positions are unique in a list and leave gaps, so a move rewrites one row and a page starts after the last position sent.
CREATE TABLE list_entries (
  id       INTEGER NOT NULL PRIMARY KEY,
  list_id  INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  item_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  addition_key TEXT
);
CREATE UNIQUE INDEX list_entries_order ON list_entries (list_id, position);
CREATE INDEX list_entries_item ON list_entries (item_id, list_id);
CREATE INDEX list_entries_addition ON list_entries (list_id, addition_key) WHERE addition_key IS NOT NULL;

-- Who a list is shared with, and whether they may edit it.
CREATE TABLE list_shares (
  list_id    INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  can_edit   INTEGER NOT NULL DEFAULT 0 CHECK (can_edit IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (list_id, profile_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX list_shares_profile ON list_shares (profile_id);

-- A profile's play queue on one device: one for music and audiobooks and one for video, so music
-- comes back with its queue and place after a video. A queue outlives a restart; one nobody has
-- played for 30 days is removed. selection says what a queue too long to hold at once was built
-- from and how far into it the queue has got, so it is refilled; shuffle_seed is NULL while off.
CREATE TABLE play_queues (
  id               INTEGER NOT NULL PRIMARY KEY,
  public_id        TEXT    NOT NULL UNIQUE,
  profile_id       INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  device_id        INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  medium           TEXT    NOT NULL CHECK (medium IN ('audio', 'video')),
  current_entry_id INTEGER REFERENCES queue_entries(id) ON DELETE SET NULL,
  repeat           TEXT    NOT NULL DEFAULT 'off' CHECK (repeat IN ('off', 'one', 'all')),
  shuffle_seed     INTEGER,
  selection        TEXT,
  source           TEXT, -- what it was started from, for "Playing from" (queue_source.go)
  revision         INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  played_at        INTEGER NOT NULL,
  UNIQUE (profile_id, device_id, medium)
) STRICT;
CREATE INDEX play_queues_profile ON play_queues (profile_id);
CREATE INDEX play_queues_device ON play_queues (device_id);
CREATE INDEX play_queues_current ON play_queues (current_entry_id) WHERE current_entry_id IS NOT NULL;
CREATE INDEX play_queues_idle ON play_queues (played_at);

-- large. A queue's entries. position is the order they play in, with gaps so a move rewrites
-- one row; source_position is the order they were added in, which turning shuffle off goes
-- back to. added is 1 for what a person added by hand ("Added by you").
CREATE TABLE queue_entries (
  id              INTEGER NOT NULL PRIMARY KEY,
  queue_id        INTEGER NOT NULL REFERENCES play_queues(id) ON DELETE CASCADE,
  item_id         INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position        INTEGER NOT NULL,
  source_position INTEGER NOT NULL,
  added           INTEGER NOT NULL DEFAULT 0 CHECK (added IN (0, 1))
);
CREATE INDEX queue_entries_order ON queue_entries (queue_id, position);
CREATE INDEX queue_entries_item ON queue_entries (item_id);
