package db

import (
	"context"
	"database/sql"
)

// Event is a change as one viewer's app may hear of it: which thing to read again, by its
// public id. It never carries the thing itself. PublicID is empty for something deleted, and
// then LibraryID says which library's lists to read again.
type Event struct {
	ID        int64
	Topic     ChangeTopic
	Op        ChangeOp
	PublicID  string
	LibraryID string
}

// Events returns the changes after the cursor that this viewer may hear about: items and
// libraries it may see, and its own profile's state. next is the cursor to ask from next
// time, which moves on even when every change in between belonged to someone else. reread is
// true when the cursor is older than the oldest change kept: the app has missed something and
// must read everything it shows again.
func (d *DB) Events(ctx context.Context, v Viewer, after int64, limit int) (events []Event, next int64, reread bool, err error) {
	changes, reread, head, err := d.Changes(ctx, after, limit)
	if err != nil || reread {
		return nil, head, reread, err
	}
	next = after
	if len(changes) == 0 {
		return nil, next, false, nil
	}
	// Collect distinct ids to verify per topic so a burst of changes runs at most one batched
	// query per topic through the prepared-statement cache instead of N+1 lookups.
	var itemIDs, libIDs, listIDs []int64
	seenItem, seenLib, seenList := map[int64]bool{}, map[int64]bool{}, map[int64]bool{}
	for _, c := range changes {
		next = c.ID
		switch {
		case c.ProfileID != 0 && c.ProfileID != v.ProfileID:
			continue
		case c.Topic == TopicAccess, c.Topic == TopicPreferences, c.Topic == TopicHistory:
		case c.Topic == TopicNotice:
			if c.RefID != v.UserID {
				continue
			}
		case c.Topic == TopicList:
			if c.Op != OpDeleted && !seenList[c.RefID] {
				seenList[c.RefID] = true
				listIDs = append(listIDs, c.RefID)
			}
		case c.Topic == TopicState && c.RefID == 0:
		case (c.Topic == TopicItem || c.Topic == TopicState) && c.Op != OpDeleted:
			if !seenItem[c.RefID] {
				seenItem[c.RefID] = true
				itemIDs = append(itemIDs, c.RefID)
			}
		case c.LibraryID != 0:
			if !seenLib[c.LibraryID] {
				seenLib[c.LibraryID] = true
				libIDs = append(libIDs, c.LibraryID)
			}
		}
	}

	type itemInfo struct{ publicID, libraryID string }
	items := map[int64]itemInfo{}
	libraries := map[int64]string{}
	lists := map[int64]string{}
	if len(itemIDs) > 0 || len(libIDs) > 0 || len(listIDs) > 0 {
		tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, next, false, err
		}
		defer tx.Rollback()
		acc, err := loadAccess(ctx, tx, v)
		if err != nil {
			return nil, next, false, err
		}
		if len(itemIDs) > 0 {
			rows, err := tx.QueryContext(ctx, `SELECT i.id, i.public_id, l.public_id
				FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value
				JOIN libraries l ON l.id = i.library_id WHERE `+acc.visible("i"),
				sql.Named("ids", encodeInt64s(itemIDs)))
			if err != nil {
				return nil, next, false, err
			}
			for rows.Next() {
				var id int64
				var info itemInfo
				if err := rows.Scan(&id, &info.publicID, &info.libraryID); err != nil {
					rows.Close()
					return nil, next, false, err
				}
				items[id] = info
			}
			if err := rows.Close(); err != nil {
				return nil, next, false, err
			}
			if err := rows.Err(); err != nil {
				return nil, next, false, err
			}
		}
		if len(libIDs) > 0 {
			rows, err := tx.QueryContext(ctx, `SELECT l.id, l.public_id
				FROM json_each(@ids) j CROSS JOIN libraries l ON l.id = j.value
				WHERE `+acc.libraryVisible("l.id"),
				sql.Named("ids", encodeInt64s(libIDs)))
			if err != nil {
				return nil, next, false, err
			}
			for rows.Next() {
				var id int64
				var pub string
				if err := rows.Scan(&id, &pub); err != nil {
					rows.Close()
					return nil, next, false, err
				}
				libraries[id] = pub
			}
			if err := rows.Close(); err != nil {
				return nil, next, false, err
			}
			if err := rows.Err(); err != nil {
				return nil, next, false, err
			}
		}
		if len(listIDs) > 0 {
			rows, err := tx.QueryContext(ctx, `SELECT l.id, l.public_id
				FROM json_each(@ids) j CROSS JOIN lists l ON l.id = j.value
				WHERE `+acc.readable(),
				append(v.args(), sql.Named("ids", encodeInt64s(listIDs)))...)
			if err != nil {
				return nil, next, false, err
			}
			for rows.Next() {
				var id int64
				var pub string
				if err := rows.Scan(&id, &pub); err != nil {
					rows.Close()
					return nil, next, false, err
				}
				lists[id] = pub
			}
			if err := rows.Close(); err != nil {
				return nil, next, false, err
			}
			if err := rows.Err(); err != nil {
				return nil, next, false, err
			}
		}
	}

	for _, c := range changes {
		e := Event{ID: c.ID, Topic: c.Topic, Op: c.Op}
		switch {
		case c.ProfileID != 0 && c.ProfileID != v.ProfileID:
			continue // another profile's state or access
		case c.Topic == TopicAccess, c.Topic == TopicPreferences, c.Topic == TopicHistory:
			// The profile's own access, settings or History changed: nothing to look up.
		case c.Topic == TopicNotice:
			if c.RefID != v.UserID {
				continue // another account's inbox
			}
		case c.Topic == TopicList:
			// A deleted list was announced to each profile that could read it, by name.
			if c.Op != OpDeleted {
				pub, ok := lists[c.RefID]
				if !ok {
					continue
				}
				e.PublicID = pub
			}
		case c.Topic == TopicState && c.RefID == 0:
			// The profile's state changed as a whole (its recommendations were reset): nothing
			// to look up, and its apps read again what they show.
		case (c.Topic == TopicItem || c.Topic == TopicState) && c.Op != OpDeleted:
			info, ok := items[c.RefID]
			if !ok {
				continue
			}
			e.PublicID, e.LibraryID = info.publicID, info.libraryID
		case c.LibraryID != 0:
			pub, ok := libraries[c.LibraryID]
			if !ok {
				continue
			}
			e.LibraryID = pub
			if c.Topic == TopicLibrary {
				e.PublicID = e.LibraryID
			}
		default:
			continue // a topic with no reader on this feed yet
		}
		events = append(events, e)
	}
	return events, next, false, nil
}
