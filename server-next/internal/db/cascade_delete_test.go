package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestDeleteLibraryAndRemoveFolderBatchLargeCascades(t *testing.T) {
	oldBatch := batchDeleteLimit
	batchDeleteLimit = 3
	t.Cleanup(func() { batchDeleteLimit = oldBatch })

	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	lib1, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{"/media/a", "/media/b"})
	if err != nil {
		t.Fatal(err)
	}
	lib2, err := d.CreateLibrary(ctx, "Keep", LibraryMovies, "en", []string{"/media/keep"})
	if err != nil {
		t.Fatal(err)
	}
	// Populate nested directories, files, streams, items, and play_history rows in both libraries.
	err = d.write(ctx, User, func(tx *sql.Tx) error {
		seedPath := func(pathID, libID int64, prefix string) error {
			rels := []string{"", "d1", "d1/sub1", "d1/sub1/deep", "d1/sub2", "d2", "d2/sub1", "d2/sub2", "d3", "d3/sub1"}
			dirIDs := map[string]int64{}
			for _, rel := range rels {
				var parent any
				switch rel {
				case "d1", "d2", "d3":
					parent = dirIDs[""]
				case "d1/sub1", "d1/sub2":
					parent = dirIDs["d1"]
				case "d1/sub1/deep":
					parent = dirIDs["d1/sub1"]
				case "d2/sub1", "d2/sub2":
					parent = dirIDs["d2"]
				case "d3/sub1":
					parent = dirIDs["d3"]
				}
				res, err := tx.Exec(`INSERT INTO directories (library_path_id, parent_id, rel_path, modified_ns, seen_scan)
					VALUES (?, ?, ?, 1, 1)`, pathID, parent, rel)
				if err != nil {
					return err
				}
				dirID, _ := res.LastInsertId()
				dirIDs[rel] = dirID
				for f := range 2 {
					fres, err := tx.Exec(`INSERT INTO files (directory_id, name, role, size, modified_ns, seen_scan)
						VALUES (?, ?, 1, 100, 1, 1)`, dirID, fmt.Sprintf("%s-%d.mkv", prefix, f))
					if err != nil {
						return err
					}
					fileID, _ := fres.LastInsertId()
					if _, err := tx.Exec(`INSERT INTO media_streams (file_id, stream_index, kind, codec) VALUES (?, 0, 1, 'h264')`, fileID); err != nil {
						return err
					}
				}
			}
			for n := range 10 {
				if _, err := tx.Exec(`INSERT INTO play_history (profile_name, account_name, client_event_id, played_at, item_kind, title, library_id)
					VALUES ('p', 'a', ?, ?, 1, ?, ?)`, fmt.Sprintf("%s-ev-%d", prefix, n), n+1, fmt.Sprintf("%s film %d", prefix, n), libID); err != nil {
					return err
				}
			}
			return nil
		}
		if err := seedPath(lib1.Paths[0].ID, lib1.ID, "p0"); err != nil {
			return err
		}
		if err := seedPath(lib1.Paths[1].ID, lib1.ID, "p1"); err != nil {
			return err
		}
		return seedPath(lib2.Paths[0].ID, lib2.ID, "keep")
	})
	if err != nil {
		t.Fatal(err)
	}

	// RemoveFolder removes only lib1.Paths[0] files and directories in batches.
	if err := d.RemoveFolder(ctx, lib1.ID, lib1.Paths[0].ID); err != nil {
		t.Fatal(err)
	}
	count := func(query string, args ...any) int {
		t.Helper()
		var n int
		if err := d.read.QueryRowContext(ctx, query, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := count(`SELECT count(*) FROM directories WHERE library_path_id = ?`, lib1.Paths[0].ID); got != 0 {
		t.Fatalf("removed path still has %d directories", got)
	}
	if got := count(`SELECT count(*) FROM directories WHERE library_path_id = ?`, lib1.Paths[1].ID); got != 10 {
		t.Fatalf("remaining path has %d directories, want 10", got)
	}

	// DeleteLibrary clears remaining files, directories, and play_history.library_id in batches.
	if err := d.DeleteLibrary(ctx, lib1.ID); err != nil {
		t.Fatal(err)
	}
	if got := count(`SELECT count(*) FROM libraries WHERE id = ?`, lib1.ID); got != 0 {
		t.Fatalf("deleted library still exists")
	}
	if got := count(`SELECT count(*) FROM directories d JOIN library_paths p ON p.id = d.library_path_id WHERE p.library_id = ?`, lib1.ID); got != 0 {
		t.Fatalf("deleted library still has %d directories", got)
	}
	if got := count(`SELECT count(*) FROM play_history WHERE library_id = ?`, lib1.ID); got != 0 {
		t.Fatalf("deleted library still has %d play_history references", got)
	}
	// The 20 play_history rows from lib1 survive with library_id NULL.
	if got := count(`SELECT count(*) FROM play_history WHERE library_id IS NULL`); got != 20 {
		t.Fatalf("play_history rows with NULL library_id = %d, want 20", got)
	}
	// lib2 is completely untouched.
	if got := count(`SELECT count(*) FROM directories WHERE library_path_id = ?`, lib2.Paths[0].ID); got != 10 {
		t.Fatalf("other library directories = %d, want 10", got)
	}
	if got := count(`SELECT count(*) FROM files f JOIN directories d ON d.id = f.directory_id WHERE d.library_path_id = ?`, lib2.Paths[0].ID); got != 20 {
		t.Fatalf("other library files = %d, want 20", got)
	}
	if got := count(`SELECT count(*) FROM play_history WHERE library_id = ?`, lib2.ID); got != 10 {
		t.Fatalf("other library play_history = %d, want 10", got)
	}
}

func TestDeleteMemberBatchesLargeTablesAndPreservesPlayHistory(t *testing.T) {
	oldBatch := batchDeleteLimit
	batchDeleteLimit = 3
	t.Cleanup(func() { batchDeleteLimit = oldBatch })

	ctx := context.Background()
	now := time.Now().UTC()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	ownerRes, err := d.CreateOwner(ctx, NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Owner", Now: now,
		Session: NewSession{ID: NewSessionID(), RefreshHash: "r_owner", ExpiresAt: now.Add(time.Hour),
			Device: DeviceInfo{InstallationID: "dev-owner", Name: "Web", Platform: "web", App: "web", AppVersion: "1"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	member, err := d.CreateMember(ctx, NewMember{ActorID: ownerRes.UserID, ActorRole: "owner", Username: "alice", PasswordHash: "hash", Role: "member", ProfileName: "Alice", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	other, err := d.CreateMember(ctx, NewMember{ActorID: ownerRes.UserID, ActorRole: "owner", Username: "bob", PasswordHash: "hash", Role: "member", ProfileName: "Bob", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	secondProfile, err := d.CreateProfile(ctx, NewProfile{UserID: member.ID, Name: "Kids", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	memberProfiles, err := d.Profiles(ctx, member.ID)
	if err != nil || len(memberProfiles) != 2 {
		t.Fatalf("member profiles: %+v, %v", memberProfiles, err)
	}
	otherProfiles, err := d.Profiles(ctx, other.ID)
	if err != nil || len(otherProfiles) != 1 {
		t.Fatalf("other profiles: %+v, %v", otherProfiles, err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{"/media/movies"})
	if err != nil {
		t.Fatal(err)
	}
	var importItems []ImportItem
	for n := range 10 {
		importItems = append(importItems, ImportItem{
			Kind:  KindMovie,
			Keys:  []ItemKey{{Kind: KeyFolder, Key: fmt.Sprintf("m-%d", n)}},
			Title: fmt.Sprintf("Movie %d", n),
		})
	}
	if _, err := d.Import(ctx, ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Items: importItems}); err != nil {
		t.Fatal(err)
	}

	// Seed large per-user tables across both of Alice's profiles and Bob's profile.
	err = d.write(ctx, User, func(tx *sql.Tx) error {
		itemIDs, err := ids(ctx, tx, `SELECT id FROM items ORDER BY id`)
		if err != nil {
			return err
		}
		var devID int64
		if err := tx.QueryRow(`SELECT id FROM devices LIMIT 1`).Scan(&devID); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO sessions (public_id, user_id, profile_id, device_id, refresh_hash, created_at, expires_at, last_used_at)
			VALUES ('ses_alice', ?, ?, ?, 'r_alice', 1, 9999999999999, 1)`, member.ID, memberProfiles[0].ID, devID); err != nil {
			return err
		}
		seedProfile := func(uid, pid int64, tag string) error {
			lres, err := tx.Exec(`INSERT INTO lists (public_id, kind, owner_profile_id, name, sort_name, entry_count, created_at, updated_at)
				VALUES (?, 'playlist', ?, ?, ?, 10, 1, 1)`, "lst_"+tag, pid, tag, tag)
			if err != nil {
				return err
			}
			listID, _ := lres.LastInsertId()
			qres, err := tx.Exec(`INSERT INTO play_queues (public_id, profile_id, device_id, medium, created_at, played_at)
				VALUES (?, ?, ?, 'video', 1, 1)`, "q_"+tag, pid, devID)
			if err != nil {
				return err
			}
			queueID, _ := qres.LastInsertId()
			dlres, err := tx.Exec(`INSERT INTO downloads (public_id, profile_id, device_id, list_id, quality, created_at, updated_at)
				VALUES (?, ?, ?, ?, 'original', 1, 1)`, "dl_"+tag, pid, devID, listID)
			if err != nil {
				return err
			}
			dlID, _ := dlres.LastInsertId()
			for n, itemID := range itemIDs {
				if _, err := tx.Exec(`INSERT INTO user_item_state (profile_id, item_id, played, updated_at, item_kind) VALUES (?1, ?2, 1, 1, (SELECT kind FROM items WHERE id = ?2))`, pid, itemID); err != nil {
					return err
				}
				if _, err := tx.Exec(`INSERT INTO list_entries (list_id, item_id, position, added_at) VALUES (?, ?, ?, 1)`, listID, itemID, (n+1)*100); err != nil {
					return err
				}
				if _, err := tx.Exec(`INSERT INTO annotations (profile_id, item_id, public_id, kind, location, progress, created_at, updated_at)
					VALUES (?, ?, ?, 1, 'loc', 0.5, 1, 1)`, pid, itemID, fmt.Sprintf("ann_%s_%d", tag, n)); err != nil {
					return err
				}
				if _, err := tx.Exec(`INSERT INTO queue_entries (queue_id, item_id, position, source_position) VALUES (?, ?, ?, ?)`, queueID, itemID, n+1, n+1); err != nil {
					return err
				}
				if _, err := tx.Exec(`INSERT INTO download_items (download_id, item_id, position) VALUES (?, ?, ?)`, dlID, itemID, n+1); err != nil {
					return err
				}
				if _, err := tx.Exec(`INSERT INTO play_history (profile_id, profile_name, account_name, item_id, client_event_id, played_at, item_kind, title, user_id, library_id)
					VALUES (?, ?, ?, ?, ?, ?, 1, 'Movie', ?, ?)`, pid, tag, tag, itemID, fmt.Sprintf("ev_%s_%d", tag, n), n+1, uid, lib.ID); err != nil {
					return err
				}
			}
			return nil
		}
		if err := seedProfile(member.ID, memberProfiles[0].ID, "alice1"); err != nil {
			return err
		}
		if err := seedProfile(member.ID, secondProfile.ID, "alice2"); err != nil {
			return err
		}
		return seedProfile(other.ID, otherProfiles[0].ID, "bob")
	})
	if err != nil {
		t.Fatal(err)
	}

	// Non-permitted actor cannot delete member and leaves all data untouched.
	if err := d.DeleteMember(ctx, other.ID, "member", member.PublicID, now); !errors.Is(err, ErrNotPermitted) {
		t.Fatalf("member deleting member = %v, want ErrNotPermitted", err)
	}

	// Owner deletes Alice.
	if err := d.DeleteMember(ctx, ownerRes.UserID, "owner", member.PublicID, now); err != nil {
		t.Fatal(err)
	}
	// Repeating delete on a gone member is a no-op.
	if err := d.DeleteMember(ctx, ownerRes.UserID, "owner", member.PublicID, now); err != nil {
		t.Fatal(err)
	}

	count := func(query string, args ...any) int {
		t.Helper()
		var n int
		if err := d.read.QueryRowContext(ctx, query, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := count(`SELECT count(*) FROM users WHERE id = ?`, member.ID); got != 0 {
		t.Errorf("deleted user still exists")
	}
	if got := count(`SELECT count(*) FROM profiles WHERE user_id = ?`, member.ID); got != 0 {
		t.Errorf("deleted user still has %d profiles", got)
	}
	for _, table := range []string{"user_item_state", "annotations"} {
		if got := count(`SELECT count(*) FROM `+table+` WHERE profile_id IN (?, ?)`, memberProfiles[0].ID, secondProfile.ID); got != 0 {
			t.Errorf("%s still has %d rows for deleted member", table, got)
		}
	}
	if got := count(`SELECT count(*) FROM list_entries`); got != 10 {
		t.Errorf("list_entries remaining = %d, want 10 (Bob's only)", got)
	}
	if got := count(`SELECT count(*) FROM queue_entries`); got != 10 {
		t.Errorf("queue_entries remaining = %d, want 10 (Bob's only)", got)
	}
	if got := count(`SELECT count(*) FROM download_items`); got != 10 {
		t.Errorf("download_items remaining = %d, want 10 (Bob's only)", got)
	}
	// Alice's 20 play_history rows are preserved with user_id and profile_id cleared to NULL.
	if got := count(`SELECT count(*) FROM play_history WHERE user_id IS NULL AND profile_id IS NULL`); got != 20 {
		t.Errorf("play_history rows with NULL user_id and profile_id = %d, want 20", got)
	}
	if got := count(`SELECT count(*) FROM play_history WHERE user_id = ?`, member.ID); got != 0 {
		t.Errorf("play_history rows still referencing deleted user = %d", got)
	}
	// Bob's rows are intact.
	if got := count(`SELECT count(*) FROM user_item_state WHERE profile_id = ?`, otherProfiles[0].ID); got != 10 {
		t.Errorf("Bob's user_item_state = %d, want 10", got)
	}
	if got := count(`SELECT count(*) FROM play_history WHERE user_id = ? AND profile_id = ?`, other.ID, otherProfiles[0].ID); got != 10 {
		t.Errorf("Bob's play_history = %d, want 10", got)
	}
	if got := count(`SELECT count(*) FROM audit_log WHERE action = 'member.remove' AND target = ?`, member.PublicID); got != 1 {
		t.Errorf("member.remove audit entries = %d, want 1", got)
	}
}
