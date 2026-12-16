package db_test

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// entries reads a whole list in its own order, two at a time so paging is crossed.
func entries(t *testing.T, d *db.DB, v db.Viewer, list string) (titles []string, ids []int64, total int) {
	t.Helper()
	q := db.ItemQuery{List: list, Limit: 2, WithTotal: true}
	for {
		page, err := d.ListEntries(ctx, v, q)
		if err != nil {
			t.Fatal(err)
		}
		total = page.Total
		for _, it := range page.Items {
			titles, ids = append(titles, it.PublicID), append(ids, it.EntryID)
		}
		if page.NextCursor == "" {
			return titles, ids, total
		}
		q.Cursor = page.NextCursor
	}
}

// profileID is a viewer's profile's public id.
func profileID(t *testing.T, d *db.DB, v db.Viewer) string {
	t.Helper()
	p, err := d.ProfileByID(ctx, v.UserID, v.ProfileID)
	if err != nil {
		t.Fatal(err)
	}
	return p.PublicID
}

// A playlist keeps its maker's order through adds, moves and removals, holds a title twice,
// and a profile it is shared with sees only the titles it may see, in counts as well.
func TestPlaylistOrderAndWhatAReaderSees(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	owner, child := l.all, l.viewers[9] // the seeder's profile limited by rating
	films := everything(t, l.d, owner, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200})
	var seen, hidden []string
	for _, f := range films {
		_, err := l.d.Item(ctx, child, f.PublicID)
		switch {
		case err == nil && len(seen) < 3:
			seen = append(seen, f.PublicID)
		case errors.Is(err, db.ErrNotFound) && len(hidden) < 1:
			hidden = append(hidden, f.PublicID)
		}
	}
	if len(seen) < 3 || len(hidden) < 1 {
		t.Fatalf("the test library needs films both sides of the limit: %d, %d", len(seen), len(hidden))
	}
	now := time.Now()
	list, err := l.d.CreateList(ctx, owner, db.NewList{Kind: db.ListPlaylist, Name: "Mix", SortName: "mix", Items: []string{seen[0], hidden[0], seen[1]}},
		"key-1", "hash-1", now)
	if err != nil {
		t.Fatal(err)
	}
	again, err := l.d.CreateList(ctx, owner, db.NewList{Kind: db.ListPlaylist, Name: "Mix", SortName: "mix"}, "key-1", "hash-1", now)
	if err != nil || again.PublicID != list.PublicID {
		t.Fatalf("a repeated create made %s, not %s: %v", again.PublicID, list.PublicID, err)
	}
	// Twice the same title, then the third film moved to the front and the hidden one removed
	// and put back: the order is the maker's.
	added, err := l.d.AddToList(ctx, owner, list.PublicID, 0, []string{seen[0], seen[2]}, 0, "key-2", "hash-2", now)
	if err != nil || added.Added != 2 {
		t.Fatalf("added %d: %v", added.Added, err)
	}
	if again, err := l.d.AddToList(ctx, owner, list.PublicID, 0, []string{seen[0], seen[2]}, 0, "key-2", "hash-2", now); err != nil ||
		again.Added != 2 || again.List.Count != 5 {
		t.Fatalf("a repeated add: added %d, count %d: %v", again.Added, again.List.Count, err)
	}
	_, ids, _ := entries(t, l.d, owner, list.PublicID)
	if _, err := l.d.MoveInList(ctx, owner, list.PublicID, 0, ids[4], ids[0], 0, now); err != nil {
		t.Fatal(err)
	}
	if _, err := l.d.MoveInList(ctx, owner, list.PublicID, added.List.Revision, ids[1], 0, ids[2], now); !errors.Is(err, db.ErrStale) {
		t.Fatalf("a move on an out-of-date copy: %v", err)
	}
	titles, _, total := entries(t, l.d, owner, list.PublicID)
	want := []string{seen[2], seen[0], hidden[0], seen[1], seen[0]}
	if !slices.Equal(titles, want) || total != 5 {
		t.Fatalf("owner sees %v (%d), want %v", titles, total, want)
	}

	// Shared with the limited profile: the hidden film is in no entry, total or count.
	_, people, err := l.d.ListShares(ctx, owner, list.PublicID)
	if err != nil || len(people) < 2 {
		t.Fatalf("people to share with: %+v, %v", people, err)
	}
	childID := profileID(t, l.d, child)
	if !slices.ContainsFunc(people, func(p db.ListShare) bool { return p.ProfilePublicID == childID }) {
		t.Fatalf("the child is not among the people to share with: %+v", people)
	}
	if _, err := l.d.SetListShares(ctx, owner, list.PublicID, 0, []db.ListShare{{ProfilePublicID: childID}}, now); err != nil {
		t.Fatal(err)
	}
	if shares, _, err := l.d.ListShares(ctx, owner, list.PublicID); err != nil || len(shares) != 1 || shares[0].CanEdit {
		t.Fatalf("shares: %+v, %v", shares, err)
	}
	if _, _, err := l.d.ListShares(ctx, child, list.PublicID); !errors.Is(err, db.ErrNotAllowed) {
		t.Fatalf("a profile it is shared with read the shares: %v", err)
	}
	titles, _, total = entries(t, l.d, child, list.PublicID)
	if want := []string{seen[2], seen[0], seen[1], seen[0]}; !slices.Equal(titles, want) || total != 4 {
		t.Fatalf("the limited profile sees %v (%d), want %v", titles, total, want)
	}
	read, err := l.d.List(ctx, child, list.PublicID)
	if err != nil || read.Count != 4 || read.Owned || read.CanEdit {
		t.Fatalf("the limited profile's list: %+v, %v", read, err)
	}
	if lists, _, err := l.d.Lists(ctx, child, "", "", 0); err != nil || len(lists) != 1 || lists[0].Count != 4 {
		t.Fatalf("the limited profile's lists: %+v, %v", lists, err)
	}
	if _, err := l.d.AddToList(ctx, child, list.PublicID, 0, []string{seen[1]}, 0, "", "", now); !errors.Is(err, db.ErrNotAllowed) {
		t.Fatalf("a profile shared to view added: %v", err)
	}
	if err := l.d.DeleteList(ctx, child, list.PublicID); !errors.Is(err, db.ErrNotAllowed) {
		t.Fatalf("a profile shared to view deleted: %v", err)
	}
	// Shared to edit, the same profile adds a title it may see; unshared, it no longer finds it.
	if _, err := l.d.SetListShares(ctx, owner, list.PublicID, 0, []db.ListShare{{ProfilePublicID: childID, CanEdit: true}}, now); err != nil {
		t.Fatal(err)
	}
	if added, err := l.d.AddToList(ctx, child, list.PublicID, 0, []string{seen[1]}, 0, "", "", now); err != nil || added.List.Count != 5 {
		t.Fatalf("a profile shared to edit added: %+v, %v", added, err)
	}
	if _, err := l.d.SetListShares(ctx, owner, list.PublicID, 0, nil, now); err != nil {
		t.Fatal(err)
	}
	if _, err := l.d.List(ctx, child, list.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("an unshared profile still reads the list: %v", err)
	}
	// Another profile it is not shared with does not know it exists.
	if _, err := l.d.List(ctx, l.viewers[1], list.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("a stranger read the list: %v", err)
	}
	if err := l.d.DeleteList(ctx, owner, list.PublicID); err != nil {
		t.Fatal(err)
	}
	if _, err := l.d.List(ctx, owner, list.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("a deleted list is still read: %v", err)
	}
}

// Moving entries over and over into the same place runs out of room between two positions;
// the list is numbered afresh and keeps its order.
func TestListRenumbersWhenAGapRunsOut(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 300)
	owner := l.all
	films := everything(t, l.d, owner, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20})[:20]
	var names []string
	for _, f := range films {
		names = append(names, f.PublicID)
	}
	now := time.Now()
	list, err := l.d.CreateList(ctx, owner, db.NewList{Kind: db.ListPlaylist, Name: "Order", SortName: "order", Items: names[:2]}, "", "", now)
	if err != nil {
		t.Fatal(err)
	}
	_, ids, _ := entries(t, l.d, owner, list.PublicID)
	// Each new title goes just after the first entry: the gap there halves every time.
	want := []string{names[0]}
	for _, name := range names[2:] {
		if _, err := l.d.AddToList(ctx, owner, list.PublicID, 0, []string{name}, ids[0], "", "", now); err != nil {
			t.Fatal(err)
		}
		want = append(want[:1], append([]string{name}, want[1:]...)...)
	}
	want = append(want, names[1])
	if titles, _, _ := entries(t, l.d, owner, list.PublicID); !slices.Equal(titles, want) {
		t.Fatalf("order %v, want %v", titles, want)
	}
}

// A profile that may edit a shared playlist neither finds nor changes an entry of a title it
// may not see: every entry route answers not found for it, as for an entry that is not there,
// and no count includes it.
func TestAnEditorCannotReachAnEntryItMayNotSee(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	owner, child := l.all, l.viewers[9]
	films := everything(t, l.d, owner, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200})
	var seen, hidden string
	for _, f := range films {
		if _, err := l.d.Item(ctx, child, f.PublicID); err == nil && seen == "" {
			seen = f.PublicID
		} else if err != nil && hidden == "" {
			hidden = f.PublicID
		}
	}
	now := time.Now()
	list, err := l.d.CreateList(ctx, owner, db.NewList{Kind: db.ListPlaylist, Name: "Mix", SortName: "mix", Items: []string{seen, hidden, seen}}, "", "", now)
	if err != nil {
		t.Fatal(err)
	}
	_, ids, _ := entries(t, l.d, owner, list.PublicID)
	if _, err := l.d.SetListShares(ctx, owner, list.PublicID, 0, []db.ListShare{{ProfilePublicID: profileID(t, l.d, child), CanEdit: true}}, now); err != nil {
		t.Fatal(err)
	}
	gone := ids[2] + 1000 // no such entry
	for _, entry := range []int64{ids[1], gone} {
		if _, err := l.d.RemoveFromList(ctx, child, list.PublicID, 0, entry, now); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("removing entry %d: %v", entry, err)
		}
		if _, err := l.d.MoveInList(ctx, child, list.PublicID, 0, entry, ids[0], 0, now); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("moving entry %d: %v", entry, err)
		}
		if _, err := l.d.MoveInList(ctx, child, list.PublicID, 0, ids[2], 0, entry, now); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("moving after entry %d: %v", entry, err)
		}
		if _, err := l.d.AddToList(ctx, child, list.PublicID, 0, []string{seen}, entry, "", "", now); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("adding after entry %d: %v", entry, err)
		}
	}
	// What it may see it changes, and every count it is given leaves the hidden entry out.
	out, err := l.d.RemoveFromList(ctx, child, list.PublicID, 0, ids[2], now)
	if err != nil || out.Count != 1 {
		t.Fatalf("removing an entry it sees: count %d, %v", out.Count, err)
	}
	if titles, _, total := entries(t, l.d, child, list.PublicID); len(titles) != 1 || total != 1 {
		t.Fatalf("the editor sees %v (%d)", titles, total)
	}
	if titles, _, total := entries(t, l.d, owner, list.PublicID); !slices.Equal(titles, []string{seen, hidden}) || total != 2 {
		t.Fatalf("the owner sees %v (%d)", titles, total)
	}
}

// A collection holds each title once. Its maker can make it visible to everyone; others then
// read and play it and cannot change it, and see only its titles they may see. One holding
// nothing a profile may see is not there for that profile.
func TestCollectionVisibleToEveryone(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	owner, child, other := l.all, l.viewers[9], l.viewers[1]
	films := everything(t, l.d, owner, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200})
	var seen, hidden []string
	for _, f := range films {
		if _, err := l.d.Item(ctx, child, f.PublicID); err == nil {
			seen = append(seen, f.PublicID)
		} else {
			hidden = append(hidden, f.PublicID)
		}
	}
	now := time.Now()
	create := func(name string, items ...string) db.List {
		c, err := l.d.CreateList(ctx, owner, db.NewList{Kind: db.ListCollection, Name: name, SortName: name, Items: items}, "", "", now)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	both, grown := create("both", seen[0], hidden[0]), create("grown", hidden[1])
	added, err := l.d.AddToList(ctx, owner, both.PublicID, 0, []string{seen[0], seen[1], seen[1]}, 0, "", "", now)
	if err != nil || added.Added != 1 || added.Already != 2 || added.List.Count != 3 {
		t.Fatalf("adding what a collection holds: %+v, %v", added, err)
	}
	if _, err := l.d.List(ctx, child, both.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("an only-you collection was read by another profile: %v", err)
	}
	yes := true
	for _, c := range []db.List{both, grown} {
		if _, err := l.d.EditList(ctx, owner, c.PublicID, 0, db.ListChange{Everyone: &yes}, now); err != nil {
			t.Fatal(err)
		}
	}
	read, err := l.d.List(ctx, child, both.PublicID)
	if err != nil || read.Count != 2 || read.CanEdit || !read.Everyone {
		t.Fatalf("the child reads %+v, %v", read, err)
	}
	if titles, _, total := entries(t, l.d, child, both.PublicID); !slices.Equal(titles, []string{seen[0], seen[1]}) || total != 2 {
		t.Fatalf("the child's entries: %v (%d)", titles, total)
	}
	if queue, _, err := l.d.ListItems(ctx, child, both.PublicID, 0, 100); err != nil || len(queue) != 2 {
		t.Fatalf("the child's queue from it: %d, %v", len(queue), err)
	}
	if _, err := l.d.List(ctx, child, grown.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("the child read a collection of titles it may not see: %v", err)
	}
	if lists, _, err := l.d.Lists(ctx, child, db.ListCollection, "", 0); err != nil || len(lists) != 1 || lists[0].PublicID != both.PublicID {
		t.Fatalf("the child's collections: %+v, %v", lists, err)
	}
	if lists, _, err := l.d.Lists(ctx, other, db.ListCollection, "", 0); err != nil || len(lists) != 2 {
		t.Fatalf("an unrestricted profile's collections: %d, %v", len(lists), err)
	}
	if _, err := l.d.AddToList(ctx, other, both.PublicID, 0, []string{seen[2]}, 0, "", "", now); !errors.Is(err, db.ErrNotAllowed) {
		t.Fatalf("another profile changed a collection visible to everyone: %v", err)
	}
	// Making it private tells the other profiles to remove it from their open screens.
	head, err := l.d.ChangesHead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	no := false
	if _, err := l.d.EditList(ctx, owner, both.PublicID, 0, db.ListChange{Everyone: &no}, now); err != nil {
		t.Fatal(err)
	}
	events, _, _, err := l.d.Events(ctx, child, head, 100)
	if err != nil || !slices.ContainsFunc(events, func(e db.Event) bool { return e.Topic == db.TopicList && e.Op == db.OpDeleted }) {
		t.Fatalf("the child was not told the collection became private: %+v, %v", events, err)
	}
	if _, err := l.d.List(ctx, child, both.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("the child still reads the private collection: %v", err)
	}

}

// A list read backwards (order=desc) starts at its last entry: Move to bottom and an Undo of a first entry name it.
func TestAListReadBackwardsStartsAtItsLastEntry(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	films := everything(t, l.d, l.all, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 3})
	if len(films) < 3 {
		t.Fatalf("the test library needs three films, has %d", len(films))
	}
	list, err := l.d.CreateList(ctx, l.all, db.NewList{Kind: db.ListCollection, Name: "Picks", SortName: "picks",
		Items: []string{films[0].PublicID, films[1].PublicID, films[2].PublicID}}, "key-r", "hash-r", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	page, err := l.d.ListEntries(ctx, l.all, db.ItemQuery{List: list.PublicID, Sort: db.SortOrder, Desc: true, Limit: 1})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("read %d entries: %v", len(page.Items), err)
	}
	if got := page.Items[0].PublicID; got != films[2].PublicID {
		t.Fatalf("a list read backwards answered %s, want its last entry %s (its first is %s)", got, films[2].PublicID, films[0].PublicID)
	}
}

// Read backwards a page at a time, a list comes out whole and reversed: every entry once, none skipped.
func TestAListPagesBackwardsToItsStart(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	films := everything(t, l.d, l.all, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 7})
	if len(films) < 7 {
		t.Fatalf("the test library needs seven films, has %d", len(films))
	}
	films = films[:7] // three pages of three: two full and one short
	ids := make([]string, len(films))
	for n, film := range films {
		ids[n] = film.PublicID
	}
	list, err := l.d.CreateList(ctx, l.all, db.NewList{Kind: db.ListPlaylist, Name: "Long", SortName: "long", Items: ids}, "key-p", "hash-p", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var read []string
	cursor := ""
	for pages := 0; pages < 10; pages++ {
		page, err := l.d.ListEntries(ctx, l.all, db.ItemQuery{List: list.PublicID, Sort: db.SortOrder, Desc: true, Limit: 3, Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		for _, it := range page.Items {
			read = append(read, it.PublicID)
		}
		if cursor = page.NextCursor; cursor == "" {
			break
		}
	}
	want := slices.Clone(ids)
	slices.Reverse(want)
	if !slices.Equal(read, want) {
		t.Fatalf("read backwards %v, want %v", read, want)
	}
	// Forwards is as it was.
	if got, _, _ := entries(t, l.d, l.all, list.PublicID); !slices.Equal(got, ids) {
		t.Fatalf("read forwards %v, want %v", got, ids)
	}
}
