package db

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
	"time"
)

// The owner's Play history: every play on the server, for the owner and the
// administrators. It is in time order only. A filter by kind or text, and the summary, read
// the plays of their range: an accepted cost on this page, bounded at a million plays.

// Play is one play.
type Play struct {
	ID          int64
	PlayedAt    time.Time
	AccountName string
	ProfileName string
	// AccountID and LibraryID are the public ids, "" once the account or library is gone.
	AccountID, LibraryID string
	LibraryName          string
	// ItemID is the title's public id, "" once it is gone; Title and Subtitle stay.
	ItemID     string
	ItemRow    int64
	Kind       ItemKind
	Title      string
	Subtitle   string
	DeviceName string
	WatchedMS  int64
	Away       bool
	Delivery   PlayDelivery
	// Withheld says the asker may not see this play's title: its library is not theirs (or is
	// gone, and they do not have every library). Title, Subtitle, ItemID and the library are
	// then blank; the person, device, time, watched time, Home or Away and delivery stay.
	Withheld bool
}

// PlayQuery picks plays. Times bound played_at; zero is no bound.
type PlayQuery struct {
	// Asker is who is reading. An administrator whose account is held to some libraries reads
	// every play in the list, with the titles of the plays outside those withheld (the lead's
	// ruling, 12 Nov, as Now playing withholds them); the summary counts only plays in those.
	Asker     int64
	AccountID string
	LibraryID string
	Kinds     []ItemKind
	Text      string
	From, To  time.Time
	// Before is the id of the last play of the page before, 0 for the newest.
	Before int64
	Limit  int
}

// indexed is the part of a query an index answers: the person, the library and the period,
// with the cursor. It chooses which plays are read, newest first.
func (q PlayQuery) indexed() (string, []any) {
	where := []string{`1 = 1`}
	var args []any
	if q.AccountID != "" {
		where, args = append(where, `h.user_id = (SELECT id FROM users WHERE public_id = ?)`), append(args, q.AccountID)
	}
	if q.LibraryID != "" {
		where, args = append(where, `h.library_id = (SELECT id FROM libraries WHERE public_id = ?)`), append(args, q.LibraryID)
	}
	if !q.From.IsZero() {
		where, args = append(where, `h.played_at >= ?`), append(args, q.From.UnixMilli())
	}
	if !q.To.IsZero() {
		where, args = append(where, `h.played_at < ?`), append(args, q.To.UnixMilli())
	}
	if q.Before > 0 {
		where = append(where, `(h.played_at, h.id) < ((SELECT played_at FROM play_history WHERE id = ?), ?)`)
		args = append(args, q.Before, q.Before)
	}
	return strings.Join(where, " AND "), args
}

// filtered is the part no index answers, tested on each play read: what the asking account may
// read (a play of a removed library only by one with every library), the kind and the text.
func (q PlayQuery) filtered() (string, []any) {
	where := []string{accountSees("h.library_id")}
	args := accountSeesArgs(q.Asker)
	if len(q.Kinds) > 0 {
		marks := strings.TrimSuffix(strings.Repeat("?,", len(q.Kinds)), ",")
		where = append(where, `h.item_kind IN (`+marks+`)`)
		for _, k := range q.Kinds {
			args = append(args, k)
		}
	}
	if q.Text != "" {
		escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(q.Text)
		where = append(where, `(h.title LIKE ? ESCAPE '\' OR h.subtitle LIKE ? ESCAPE '\')`)
		args = append(args, "%"+escaped+"%", "%"+escaped+"%")
	}
	return strings.Join(where, " AND "), args
}

// playsWindow is how many plays one page of the list reads at most. A filter no index answers
// (a kind, text, or an administrator held to some libraries) is tested on the newest plays of
// the window; a page that finds fewer than it asked for still answers a cursor, and the next
// page reads the next window. At three million plays a window answers in tens of milliseconds
// whatever the filter, where reading until a page is full took seconds.
const playsWindow = 50_000

// listFiltered is filtered for the list: every play, whatever the asker may see, except that a
// text search matches only titles the asker may see and a library filter only a library they may.
func (q PlayQuery) listFiltered() (string, []any) {
	where := []string{`1 = 1`}
	var args []any
	if q.LibraryID != "" {
		where, args = append(where, accountSees("h.library_id")), append(args, accountSeesArgs(q.Asker)...)
	}
	if len(q.Kinds) > 0 {
		marks := strings.TrimSuffix(strings.Repeat("?,", len(q.Kinds)), ",")
		where = append(where, `h.item_kind IN (`+marks+`)`)
		for _, k := range q.Kinds {
			args = append(args, k)
		}
	}
	if q.Text != "" {
		escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(q.Text)
		where = append(where, accountSees("h.library_id")+` AND (h.title LIKE ? ESCAPE '\' OR h.subtitle LIKE ? ESCAPE '\')`)
		args = append(append(args, accountSeesArgs(q.Asker)...), "%"+escaped+"%", "%"+escaped+"%")
	}
	return strings.Join(where, " AND "), args
}

// Plays lists plays newest first. next is the cursor of the next page, 0 at the end: the last
// play of the page, or, when the window ran out before the page was full, the last play read.
func (d *DB) Plays(ctx context.Context, q PlayQuery) (out []Play, next int64, err error) {
	indexed, iargs := q.indexed()
	filtered, fargs := q.listFiltered()
	var edgeAt, edgeID int64
	err = d.read.QueryRowContext(ctx, `SELECT h.played_at, h.id FROM play_history h WHERE `+indexed+`
		ORDER BY h.played_at DESC, h.id DESC LIMIT 1 OFFSET ?`, append(append([]any{}, iargs...), playsWindow-1)...).Scan(&edgeAt, &edgeID)
	window := ""
	switch {
	case err == nil:
		window = ` AND (h.played_at, h.id) >= (?, ?)`
	case errors.Is(err, sql.ErrNoRows):
		err = nil // fewer plays than a window: all of them are read
	default:
		return nil, 0, err
	}
	args := append(append(accountSeesArgs(q.Asker), iargs...), fargs...)
	if window != "" {
		args = append(args, edgeAt, edgeID)
	}
	rows, err := d.read.QueryContext(ctx, `SELECT h.id, h.played_at, h.account_name, h.profile_name, ifnull(u.public_id, ''),
		ifnull(l.public_id, ''), ifnull(l.name, ''), ifnull(i.public_id, ''), ifnull(i.id, 0), h.item_kind, h.title, ifnull(h.subtitle, ''), h.device_name,
		ifnull(h.watched_ms, 0), h.away, h.delivery, ifnull(`+accountSees("h.library_id")+`, 0)
		FROM play_history h LEFT JOIN users u ON u.id = h.user_id LEFT JOIN libraries l ON l.id = h.library_id LEFT JOIN items i ON i.id = h.item_id
		WHERE `+indexed+` AND `+filtered+window+` ORDER BY h.played_at DESC, h.id DESC LIMIT ?`, append(args, q.Limit+1)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	for rows.Next() {
		var p Play
		var at int64
		var sees bool
		if err := rows.Scan(&p.ID, &at, &p.AccountName, &p.ProfileName, &p.AccountID, &p.LibraryID, &p.LibraryName, &p.ItemID, &p.ItemRow, &p.Kind,
			&p.Title, &p.Subtitle, &p.DeviceName, &p.WatchedMS, &p.Away, &p.Delivery, &sees); err != nil {
			return nil, 0, err
		}
		if !sees {
			p.Withheld, p.Title, p.Subtitle, p.ItemID, p.LibraryID, p.LibraryName = true, "", "", "", "", ""
			p.ItemRow = 0
		}
		p.PlayedAt = time.UnixMilli(at)
		out = append(out, p)
	}
	switch {
	case len(out) > q.Limit:
		out = out[:q.Limit]
		next = out[len(out)-1].ID
	case window != "":
		next = edgeID // the window ran out: the next page reads on from its last play
	}
	return out, next, rows.Err()
}

// PlaySummary is the top people, busiest times and top played over a range.
type PlaySummary struct {
	People []PlayCount
	Titles []PlayCount
	// Busiest counts plays by weekday (0 is Sunday) and hour, in the server's time zone.
	Busiest [7][24]int
	// Stopped says the range held more plays than are counted; CountedFrom is when the
	// oldest play counted was.
	Stopped     bool
	CountedFrom time.Time
}

// PlayCount is how much one person or one title was played.
type PlayCount struct {
	Name, Detail string
	ID           string // the account's or the title's public id, "" once it is gone
	Plays        int
	WatchedMS    int64
}

// SummaryWindow is how many plays the summary counts: the newest of its range. Top people,
// Top played and Busiest times need the plays themselves (the daily totals hold no person,
// title or hour), so they are counted from this window and the page says so; the range's
// totals come from the daily totals instead, whatever its length. At three million plays the
// three counts, run side by side, answer in a few hundred milliseconds.
const SummaryWindow = 20_000

// SummarizePlays counts top people, top played and busiest times over the newest
// SummaryWindow plays of the range in a single pass. CountedFrom says when the oldest play
// counted was, when the range held more than that.
func (d *DB) SummarizePlays(ctx context.Context, q PlayQuery) (PlaySummary, error) {
	var out PlaySummary
	q.Before = 0
	indexed, iargs := q.indexed()
	filtered, fargs := q.filtered()
	var edgeAt, edgeID int64
	err := d.read.QueryRowContext(ctx, `SELECT h.played_at, h.id FROM play_history h WHERE `+indexed+`
		ORDER BY h.played_at DESC, h.id DESC LIMIT 1 OFFSET ?`, append(iargs, SummaryWindow-1)...).Scan(&edgeAt, &edgeID)
	window := ""
	switch {
	case err == nil:
		window, out.Stopped, out.CountedFrom = ` AND (h.played_at, h.id) >= (?, ?)`, true, time.UnixMilli(edgeAt)
	case !errors.Is(err, sql.ErrNoRows):
		return out, err
	}
	args := append(append([]any{}, iargs...), fargs...)
	if window != "" {
		args = append(args, edgeAt, edgeID)
	}
	rows, err := d.read.QueryContext(ctx, `SELECT h.played_at, ifnull(h.watched_ms, 0), ifnull(h.user_id, -1), h.account_name,
		ifnull(h.item_id, -1), h.title, ifnull(h.subtitle, '')
		FROM play_history h WHERE `+indexed+` AND `+filtered+window, args...)
	if err != nil {
		return out, err
	}
	type personKey struct {
		userID int64
		name   string
	}
	type titleKey struct {
		itemID int64
		title  string
	}
	type agg struct {
		rowID     int64
		name      string
		detail    string
		plays     int
		watchedMS int64
	}
	peopleMap := map[personKey]*agg{}
	titlesMap := map[titleKey]*agg{}
	for rows.Next() {
		var playedAt, watchedMS, userID, itemID int64
		var accountName, title, subtitle string
		if err := rows.Scan(&playedAt, &watchedMS, &userID, &accountName, &itemID, &title, &subtitle); err != nil {
			rows.Close()
			return out, err
		}
		t := time.Unix(playedAt/1000, 0).In(time.Local)
		out.Busiest[int(t.Weekday())][t.Hour()]++

		pk := personKey{userID: userID}
		if userID == -1 {
			pk.name = accountName
		}
		pa := peopleMap[pk]
		if pa == nil {
			pa = &agg{rowID: userID, name: accountName}
			peopleMap[pk] = pa
		} else if accountName > pa.name {
			pa.name = accountName
		}
		pa.plays++
		pa.watchedMS += watchedMS

		tk := titleKey{itemID: itemID}
		if itemID == -1 {
			tk.title = title
		}
		ta := titlesMap[tk]
		if ta == nil {
			ta = &agg{rowID: itemID, name: title, detail: subtitle}
			titlesMap[tk] = ta
		} else {
			if title > ta.name {
				ta.name = title
			}
			if subtitle > ta.detail {
				ta.detail = subtitle
			}
		}
		ta.plays++
		ta.watchedMS += watchedMS
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return out, err
	}
	rows.Close()

	topAgg := func(m map[personKey]*agg) []*agg {
		list := make([]*agg, 0, len(m))
		for _, a := range m {
			list = append(list, a)
		}
		slices.SortFunc(list, func(a, b *agg) int {
			return cmp.Or(cmp.Compare(b.plays, a.plays), cmp.Compare(a.name, b.name))
		})
		return list[:min(len(list), 10)]
	}
	topPeople := topAgg(peopleMap)
	topTitles := make([]*agg, 0, len(titlesMap))
	for _, a := range titlesMap {
		topTitles = append(topTitles, a)
	}
	slices.SortFunc(topTitles, func(a, b *agg) int {
		return cmp.Or(cmp.Compare(b.plays, a.plays), cmp.Compare(a.name, b.name))
	})
	topTitles = topTitles[:min(len(topTitles), 10)]

	resolveIDs := func(table string, list []*agg) (map[int64]string, error) {
		ids := make([]int64, 0, len(list))
		for _, a := range list {
			if a.rowID > 0 {
				ids = append(ids, a.rowID)
			}
		}
		resolved := map[int64]string{}
		if len(ids) == 0 {
			return resolved, nil
		}
		r, err := d.read.QueryContext(ctx, `SELECT t.id, t.public_id FROM json_each(@ids) j CROSS JOIN `+table+` t ON t.id = j.value`,
			sql.Named("ids", encodeInt64s(ids)))
		if err != nil {
			return nil, err
		}
		defer r.Close()
		for r.Next() {
			var id int64
			var pub string
			if err := r.Scan(&id, &pub); err != nil {
				return nil, err
			}
			resolved[id] = pub
		}
		return resolved, r.Err()
	}

	userPubs, err := resolveIDs("users", topPeople)
	if err != nil {
		return out, err
	}
	itemPubs, err := resolveIDs("items", topTitles)
	if err != nil {
		return out, err
	}
	for _, a := range topPeople {
		out.People = append(out.People, PlayCount{Name: a.name, ID: userPubs[a.rowID], Plays: a.plays, WatchedMS: a.watchedMS})
	}
	for _, a := range topTitles {
		out.Titles = append(out.Titles, PlayCount{Name: a.name, Detail: a.detail, ID: itemPubs[a.rowID], Plays: a.plays, WatchedMS: a.watchedMS})
	}
	return out, nil
}
