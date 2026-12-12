package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
)

// VisibleItems answers which of the titles named the viewer may see, by the same one
// condition every list uses, each with its public id: a caller holding an id copied earlier
// compares it, since a row id can be used again after a title is deleted. It reads as many
// rows as it is given ids.
func (d *DB) VisibleItems(ctx context.Context, v Viewer, itemIDs []int64) (map[int64]string, error) {
	out := map[int64]string{}
	if len(itemIDs) == 0 {
		return out, nil
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	for start := 0; start < len(itemIDs); start += 200 {
		part := itemIDs[start:min(start+200, len(itemIDs))]
		rows, err := tx.QueryContext(ctx, `SELECT i.id, i.public_id FROM items i WHERE i.id IN `+intList(part)+` AND i.available = 1 AND `+
			acc.visible("i"))
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id int64
			var public string
			if err := rows.Scan(&id, &public); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = public
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// LiveViewer is what deciding who may see a channel needs to know about a viewer.
type LiveViewer struct {
	Owner bool
	// LiveTV says the account and the profile are both allowed Live TV.
	LiveTV bool
	// Libraries are the public ids of the libraries that exist and the viewer may see.
	Libraries map[string]bool
	// MaxAge is the profile's rating limit, for a guide's rated programmes; nil for none.
	MaxAge *int
	// Record says the profile may record: its account must allow recording and Live TV
	// (the owner account always does), and the profile can narrow that choice.
	Record bool
}

// ViewerLive reads what deciding who may see a channel needs, in one read transaction.
func (d *DB) ViewerLive(ctx context.Context, v Viewer) (LiveViewer, error) {
	var out LiveViewer
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil || !acc.known {
		return out, err
	}
	var role string
	var primary, userLive, profileLive, userDVR, profileDVR bool
	err = tx.QueryRowContext(ctx, `SELECT u.role, p.is_primary, u.allow_live_tv, p.allow_live_tv, u.allow_dvr, p.allow_dvr
		FROM profiles p JOIN users u ON u.id = p.user_id
		WHERE p.id = ? AND u.id = ? AND u.state = 'active' AND u.disabled_at IS NULL`,
		v.ProfileID, v.UserID).Scan(&role, &primary, &userLive, &profileLive, &userDVR, &profileDVR)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	out.Owner, out.MaxAge = role == "owner" && primary, acc.maxAge
	out.LiveTV = (role == "owner" || userLive) && profileLive
	out.Record = out.LiveTV && (role == "owner" || userDVR) && profileDVR
	rows, err := tx.QueryContext(ctx, `SELECT l.public_id FROM libraries l WHERE `+acc.libraryVisible("l.id"))
	if err != nil {
		return out, err
	}
	defer rows.Close()
	out.Libraries = map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return out, err
		}
		out.Libraries[id] = true
	}
	return out, rows.Err()
}

// KeyActive reports whether an API key, personal token, or app password row is still live
// (not revoked, not expired, and its account is active and not disabled).
func (d *DB) KeyActive(ctx context.Context, keyID int64, now time.Time) (bool, error) {
	if keyID <= 0 {
		return false, nil
	}
	var ok bool
	err := d.read.QueryRowContext(ctx, `SELECT EXISTS(
		SELECT 1 FROM api_keys k JOIN users u ON u.id = k.user_id
		WHERE k.id = ? AND k.revoked_at IS NULL
		  AND (k.expires_at IS NULL OR k.expires_at > ?)
		  AND (k.kind <> 'personal_token' OR u.allow_tokens = 1)
		  AND u.state = 'active' AND u.disabled_at IS NULL)`,
		keyID, now.UnixMilli()).Scan(&ok)
	return ok, err
}

// LiveChannel is one channel as the guide and On now list it.
type LiveChannel struct {
	ID       int64
	PublicID string
	Kind     int
	Name     string
	SortName string
	Number   int
	Group    string
	// Libraries is a Library Channel's copy of the libraries it draws from, by public id.
	Libraries []string
	LogoHash  string
	Favorite  bool
	Hidden    bool
	// Audience is a source channel's source's: everyone or owner.
	Audience string
	// SourceID is a source channel's source.
	SourceID int64
	// GuideSource and GuideKey say which listings in guide.db are this channel's.
	GuideSource int64
	GuideKey    string
}

// LiveChannelQuery is a page of channels in use: by number (the default) or name, after the
// channel the cursor names, only the profile's favourites or all of them, and with the
// profile's own hidden ones only when asked.
type LiveChannelQuery struct {
	ByName     bool
	Favorites  bool
	WithHidden bool
	// NotFavorites leaves the profile's favourites out, for On now's second part.
	NotFavorites bool
	// Owner reads owner-only sources' channels too. Everyone else's read skips them in the
	// statement itself, so it never walks a source it may not see.
	Owner bool
	// SourceID keeps one source's channels, LibraryOnly only Library Channels, and Group one
	// group's: each a run of its own index (channels_of_source, channels_of_group).
	SourceID    int64
	LibraryOnly bool
	Group       string
	AfterNumber int
	AfterName   string
	AfterID     int64
	Limit       int
}

// LiveChannels reads a page of channels in use, with the profile's own marks. It reads a run
// of one ordered index and stops when the page is full, or, for favourites, the profile's own
// marked rows. Library limits apply before the SQL page limit; programme visibility is
// checked by the caller when it reads the listings.
func (d *DB) LiveChannels(ctx context.Context, v Viewer, q LiveChannelQuery) ([]LiveChannel, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	order, after := "c.number, c.id", "(c.number, c.id) > (@number, @id)"
	if q.ByName {
		order, after = "c.sort_name, c.id", "(c.sort_name, c.id) > (@name, @id)"
	}
	from, where := q.clauses()
	if !q.Owner {
		acc, err := loadAccess(ctx, tx, v)
		if err != nil {
			return nil, err
		}
		where += ` AND (c.kind<>2 OR NOT EXISTS(SELECT 1 FROM json_each(l.libraries) chosen WHERE chosen.value NOT IN
	  (SELECT allowed.public_id FROM libraries allowed WHERE ` + acc.libraryVisible("allowed.id") + `)))`
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+liveChannelColumns+` FROM `+from+liveChannelJoins+`
		WHERE `+where+` AND `+after+` ORDER BY `+order+` LIMIT @limit`, q.args(v)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []LiveChannel
	for rows.Next() {
		c, err := scanLiveChannel(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// LiveChannelsByGuideKeys reads source channels in use (not hidden, not paused, visible to
// owner/everyone as requested) whose (guide_source_id, guide_key) matches one of keys, in
// channel-number order, up to limit rows.
func (d *DB) LiveChannelsByGuideKeys(ctx context.Context, v Viewer, owner bool, keys []GuideKey, limit int) ([]LiveChannel, error) {
	if len(keys) == 0 || limit <= 0 {
		return nil, nil
	}
	pairs := make([][2]any, len(keys))
	for n, k := range keys {
		pairs[n] = [2]any{k.SourceID, k.GuideKey}
	}
	raw, err := json.Marshal(pairs)
	if err != nil {
		return nil, err
	}
	rows, err := d.read.QueryContext(ctx, `SELECT `+liveChannelColumns+`
		FROM json_each(@keys) k
		CROSS JOIN channels c ON c.guide_source_id = json_extract(k.value, '$[0]') AND c.guide_key = json_extract(k.value, '$[1]')
		LEFT JOIN profile_channels pc ON pc.profile_id = @profile AND pc.channel_id = c.id`+liveChannelJoins+`
		WHERE c.kind = 1 AND c.guide_source_id IS NOT NULL AND c.state = 1 AND c.missing_since_at IS NULL
			AND ifnull(s.paused, 0) = 0 AND (@owner OR s.audience = 'everyone') AND ifnull(pc.hidden, 0) = 0
		ORDER BY c.number, c.id LIMIT @limit`,
		sql.Named("keys", string(raw)), sql.Named("profile", v.ProfileID), sql.Named("owner", owner), sql.Named("limit", limit))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []LiveChannel
	for rows.Next() {
		c, err := scanLiveChannel(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// liveChannelColumns are what a channel is read with; scanLiveChannel reads them.
const liveChannelColumns = `c.id, c.public_id, c.kind, c.name, c.sort_name, c.number, ifnull(c.group_name, ''),
	ifnull(l.libraries, '[]'), ifnull(c.logo_hash, ''), ifnull(pc.favorite, 0), ifnull(pc.hidden, 0), ifnull(c.guide_source_id, 0),
	ifnull(c.guide_key, ''), ifnull(s.audience, ''), ifnull(c.source_id, 0)`

const liveChannelJoins = ` LEFT JOIN library_channels l ON l.channel_id = c.id LEFT JOIN live_sources s ON s.id = c.source_id`

// clauses are the channels a query reads, without where to start: in use, not paused, not an
// owner-only source's for anyone else, and the query's own filters.
func (q LiveChannelQuery) clauses() (from, where string) {
	from = `channels c LEFT JOIN profile_channels pc ON pc.profile_id = @profile AND pc.channel_id = c.id`
	// A paused source's channels, and channels the source no longer sends, leave Live TV.
	where = `c.state = 1 AND c.missing_since_at IS NULL AND ifnull(s.paused, 0) = 0`
	if !q.Owner {
		where += ` AND (c.kind = 2 OR s.audience = 'everyone')`
	}
	if q.Favorites {
		from = `profile_channels pc JOIN channels c ON c.id = pc.channel_id`
		where += ` AND pc.profile_id = @profile AND pc.favorite = 1`
	}
	if q.NotFavorites {
		where += ` AND ifnull(pc.favorite, 0) = 0`
	}
	if !q.WithHidden {
		where += ` AND ifnull(pc.hidden, 0) = 0`
	}
	if q.SourceID != 0 {
		where += ` AND c.source_id = @source`
	}
	if q.LibraryOnly {
		where += ` AND c.kind = 2`
	}
	if q.Group != "" {
		where += ` AND c.group_name = @group`
	}
	return from, where
}

func (q LiveChannelQuery) args(v Viewer) []any {
	return []any{sql.Named("profile", v.ProfileID), sql.Named("number", q.AfterNumber), sql.Named("name", q.AfterName),
		sql.Named("id", q.AfterID), sql.Named("limit", q.Limit), sql.Named("source", q.SourceID), sql.Named("group", q.Group)}
}

type rowScanner interface{ Scan(dest ...any) error }

func scanLiveChannel(rows rowScanner, extra ...any) (LiveChannel, error) {
	var c LiveChannel
	var libraries string
	if err := rows.Scan(append(extra, &c.ID, &c.PublicID, &c.Kind, &c.Name, &c.SortName, &c.Number, &c.Group, &libraries, &c.LogoHash,
		&c.Favorite, &c.Hidden, &c.GuideSource, &c.GuideKey, &c.Audience, &c.SourceID)...); err != nil {
		return c, err
	}
	if json.Unmarshal([]byte(libraries), &c.Libraries) != nil {
		c.Libraries = []string{""} // unreadable: names a library nobody may see
	}
	if c.Kind == ChannelFromLibrary {
		c.GuideSource, c.GuideKey = LibraryGuideSource, c.PublicID
	}
	return c, nil
}

// LiveChannelByID reads one channel in use with the profile's own marks.
func (d *DB) LiveChannelByID(ctx context.Context, v Viewer, publicID string) (LiveChannel, error) {
	var id int64
	var number int
	if err := d.read.QueryRowContext(ctx, `SELECT id, number FROM channels WHERE public_id = ? AND state = 1 AND missing_since_at IS NULL`,
		publicID).Scan(&id, &number); err != nil {
		return LiveChannel{}, notFound(err)
	}
	page, err := d.LiveChannels(ctx, v, LiveChannelQuery{WithHidden: true, Owner: true, AfterNumber: number, AfterID: id - 1, Limit: 1})
	if err != nil {
		return LiveChannel{}, err
	}
	if len(page) == 0 || page[0].ID != id {
		return LiveChannel{}, ErrNotFound
	}
	return page[0], nil
}

// LiveChannelsByPublicIDs reads up to 100 channels in use by their public ids in one
// indexed query, preserving the requested order and applying visibility rules.
func (d *DB) LiveChannelsByPublicIDs(ctx context.Context, v Viewer, owner bool, publicIDs []string) ([]LiveChannel, error) {
	if len(publicIDs) == 0 {
		return nil, nil
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	q := LiveChannelQuery{WithHidden: true, Owner: owner}
	from, where := q.clauses()
	if !owner {
		acc, err := loadAccess(ctx, tx, v)
		if err != nil {
			return nil, err
		}
		where += ` AND (c.kind<>2 OR NOT EXISTS(SELECT 1 FROM json_each(l.libraries) chosen WHERE chosen.value NOT IN
	  (SELECT allowed.public_id FROM libraries allowed WHERE ` + acc.libraryVisible("allowed.id") + `)))`
	}
	placeholders := make([]string, len(publicIDs))
	args := []any{sql.Named("profile", v.ProfileID)}
	for i, id := range publicIDs {
		name := "cid" + strconv.Itoa(i)
		placeholders[i] = "@" + name
		args = append(args, sql.Named(name, id))
	}
	where += ` AND c.public_id IN (` + strings.Join(placeholders, ",") + `)`
	rows, err := tx.QueryContext(ctx, `SELECT `+liveChannelColumns+` FROM `+from+liveChannelJoins+` WHERE `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := make(map[string]LiveChannel, len(publicIDs))
	for rows.Next() {
		c, err := scanLiveChannel(rows)
		if err != nil {
			return nil, err
		}
		byID[c.PublicID] = c
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]LiveChannel, 0, len(byID))
	for _, id := range publicIDs {
		if c, ok := byID[id]; ok {
			out = append(out, c)
		}
	}
	return out, nil
}

// SetChannelMarks sets a profile's favourite and hidden marks on a channel. A channel with
// neither keeps no row.
func (d *DB) SetChannelMarks(ctx context.Context, v Viewer, channelID int64, favorite, hidden bool, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		if !favorite && !hidden {
			_, err := tx.Exec(`DELETE FROM profile_channels WHERE profile_id = ? AND channel_id = ?`, v.ProfileID, channelID)
			return err
		}
		_, err := tx.Exec(`INSERT INTO profile_channels (profile_id, channel_id, favorite, hidden, updated_at) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (profile_id, channel_id) DO UPDATE SET favorite = excluded.favorite, hidden = excluded.hidden,
			updated_at = excluded.updated_at`, v.ProfileID, channelID, favorite, hidden, now.UnixMilli())
		return err
	})
}
