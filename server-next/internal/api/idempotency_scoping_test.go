package api

import (
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/downloads"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
)

func TestIdempotencyCrossProfileIsolation(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	s := th.s
	profileA := th.owner.AccessToken

	var second Profile
	if w := call(t, s, "POST", "/v1/profiles", profileA, ProfileCreate{Name: "Second"}, &second); w.Code != 200 {
		t.Fatalf("create second profile: %d %s", w.Code, w.Body)
	}
	var secondSignIn SignInResponse
	if w := call(t, s, "POST", "/v1/auth/sign-in", "", SignInRequest{
		Username: "Justin", Password: testPassword, Device: device(2),
	}, &secondSignIn); w.Code != 200 {
		t.Fatalf("sign in second device: %d %s", w.Code, w.Body)
	}
	var picked Session
	if w := call(t, s, "POST", "/v1/profiles/"+second.ID+"/select", secondSignIn.Session.AccessToken, ProfileSelect{}, &picked); w.Code != 200 {
		t.Fatalf("select second profile: %d %s", w.Code, w.Body)
	}
	profileB := picked.AccessToken

	send := func(token, path, key string, body, out any) *httptest.ResponseRecorder {
		t.Helper()
		r := newRequest("POST", path, token, body)
		r.Header.Set("Idempotency-Key", key)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if out != nil && w.Code < 300 {
			jsonInto(w, out)
		}
		return w
	}

	// Both profiles under one account can use the same Idempotency-Key on /v1/lists
	// without colliding or replaying each other's list.
	var listA, listAAgain, listB ListCreated
	if w := send(profileA, "/v1/lists", "shared-list-key", ListCreate{Kind: "playlist", Name: "Mix"}, &listA); w.Code != 201 {
		t.Fatalf("profile A create list: %d %s", w.Code, w.Body)
	}
	if w := send(profileB, "/v1/lists", "shared-list-key", ListCreate{Kind: "playlist", Name: "Mix"}, &listB); w.Code != 201 {
		t.Fatalf("profile B create list with same key: %d %s", w.Code, w.Body)
	}
	if listA.ID == "" || listB.ID == "" || listA.ID == listB.ID {
		t.Fatalf("profiles collided on list idempotency key: A=%q B=%q", listA.ID, listB.ID)
	}
	if w := send(profileA, "/v1/lists", "shared-list-key", ListCreate{Kind: "playlist", Name: "Mix"}, &listAAgain); w.Code != 201 || listAAgain.ID != listA.ID {
		t.Fatalf("profile A retry: %d id=%q want %q (%s)", w.Code, listAAgain.ID, listA.ID, w.Body)
	}

	// Same isolation holds for downloads.
	var dlA, dlB Download
	dlBody := DownloadAsk{ItemID: th.film, Quality: downloads.Original}
	if w := send(profileA, "/v1/downloads", "shared-dl-key", dlBody, &dlA); w.Code != 201 {
		t.Fatalf("profile A download: %d %s", w.Code, w.Body)
	}
	if w := send(profileB, "/v1/downloads", "shared-dl-key", dlBody, &dlB); w.Code != 201 {
		t.Fatalf("profile B download with same key: %d %s", w.Code, w.Body)
	}
	if dlA.ID == "" || dlB.ID == "" || dlA.ID == dlB.ID {
		t.Fatalf("profiles collided on download idempotency key: A=%q B=%q", dlA.ID, dlB.ID)
	}
}

func TestIdempotencyCrossTargetAndCrossRouteRejection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken

	root := t.TempDir()
	var libs []db.Library
	for _, folder := range []string{"films-a", "films-b"} {
		dir := filepath.Join(root, folder)
		os.MkdirAll(dir, 0o755)
		os.WriteFile(filepath.Join(dir, "Heat (1995).mkv"), make([]byte, 128), 0o644)
		lib, err := s.db.CreateLibrary(ctx, folder, db.LibraryMovies, "en", []string{dir})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := (&scan.Scanner{DB: s.db, Prober: stubProber{}}).Scan(ctx, lib); err != nil {
			t.Fatal(err)
		}
		libs = append(libs, lib)
	}

	send := func(path, key string, body any) *httptest.ResponseRecorder {
		t.Helper()
		r := newRequest("POST", path, owner, body)
		r.Header.Set("Idempotency-Key", key)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w
	}
	expectReused := func(label string, w *httptest.ResponseRecorder) {
		t.Helper()
		var body errorBody
		jsonInto(w, &body)
		if w.Code != 422 || body.Error.Code != "idempotency_key_reused" {
			t.Errorf("%s: got HTTP %d code=%q, want 422 idempotency_key_reused (%s)", label, w.Code, body.Error.Code, w.Body)
		}
	}

	// Reusing a key across two different library {id} targets with an identical body must fail.
	if w := send("/v1/admin/libraries/"+libs[0].PublicID+"/collections", "col-target-key", CollectionCreate{Title: "Sci-Fi"}); w.Code != 200 {
		t.Fatalf("first collection create: %d %s", w.Code, w.Body)
	}
	expectReused("different collection library target",
		send("/v1/admin/libraries/"+libs[1].PublicID+"/collections", "col-target-key", CollectionCreate{Title: "Sci-Fi"}))

	// Reusing a key across two different list {id} targets with an identical body must fail.
	filmA := get[ItemPage](t, s, owner, "/v1/items?kind=movie&library="+libs[0].PublicID).Items[0].ID
	var listA, listB ListCreated
	call(t, s, "POST", "/v1/lists", owner, ListCreate{Kind: "playlist", Name: "List A"}, &listA)
	call(t, s, "POST", "/v1/lists", owner, ListCreate{Kind: "playlist", Name: "List B"}, &listB)
	if w := send("/v1/lists/"+listA.ID+"/entries", "entry-target-key", ListAdd{Items: []string{filmA}}); w.Code != 200 {
		t.Fatalf("first list add: %d %s", w.Code, w.Body)
	}
	expectReused("different list entry target",
		send("/v1/lists/"+listB.ID+"/entries", "entry-target-key", ListAdd{Items: []string{filmA}}))

	// Reusing a key across different routes must fail.
	if w := send("/v1/lists", "cross-route-key", ListCreate{Kind: "playlist", Name: "Route A"}); w.Code != 201 {
		t.Fatalf("first route create: %d %s", w.Code, w.Body)
	}
	expectReused("different route /v1/profiles",
		send("/v1/profiles", "cross-route-key", ProfileCreate{Name: "Kids"}))
	expectReused("different route /v1/admin/backups",
		send("/v1/admin/backups", "cross-route-key", nil))

	// Reusing a key across different ?member targets on POST /v1/profiles must fail.
	var memberA, memberB Member
	call(t, s, "POST", "/v1/admin/members", owner, MemberCreate{Username: "alice", Password: "correct horse battery staple", Role: "member"}, &memberA)
	call(t, s, "POST", "/v1/admin/members", owner, MemberCreate{Username: "bob", Password: "correct horse battery staple", Role: "member"}, &memberB)
	if w := send("/v1/profiles?member="+memberA.ID, "member-target-key", ProfileCreate{Name: "Guest"}); w.Code != 200 {
		t.Fatalf("first member profile create: %d %s", w.Code, w.Body)
	}
	expectReused("different member query target",
		send("/v1/profiles?member="+memberB.ID, "member-target-key", ProfileCreate{Name: "Guest"}))
}

func TestIdempotencyKeyValidationAndReservedPrefixes(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	s, owner := th.s, th.owner.AccessToken

	badKeys := []struct {
		name string
		key  string
	}{
		{"reserved list-view prefix", "list-view:job_123:itm_1"},
		{"reserved list-view prefix mixed case", "List-View:job_123:itm_1"},
		{"reserved segment prefix", "segment:req_1"},
		{"reserved internal prefix", "internal:something"},
		{"contains space", "bad key"},
		{"leading space", " leading"},
		{"non-ASCII", "key-\u00e9"},
		{"control character", "bad\x01key"},
		{"too long", strings.Repeat("a", 129)},
	}
	movies := th.libs[db.LibraryMovies].PublicID
	routes := []struct {
		path string
		body any
	}{
		{"/v1/lists", ListCreate{Kind: "playlist", Name: "Mix"}},
		{"/v1/profiles", ProfileCreate{Name: "Kids"}},
		{"/v1/admin/libraries/" + movies + "/collections", CollectionCreate{Title: "Top"}},
		{"/v1/jobs", JobStart{Kind: "scan_library", Target: JobTarget{Library: movies}}},
		{"/v1/playback/sessions", PlaybackStart{ItemID: th.film}},
		{"/v1/downloads", DownloadAsk{ItemID: th.film, Quality: downloads.Original}},
	}
	for _, rt := range routes {
		for _, tc := range badKeys {
			r := newRequest("POST", rt.path, owner, rt.body)
			r.Header.Set("Idempotency-Key", tc.key)
			w := httptest.NewRecorder()
			s.ServeHTTP(w, r)
			var body errorBody
			jsonInto(w, &body)
			if w.Code != 400 || body.Error.Code != "invalid_request" {
				t.Errorf("%s with %s: got HTTP %d code=%q, want 400 invalid_request (%s)",
					rt.path, tc.name, w.Code, body.Error.Code, w.Body)
			}
		}
	}
}
