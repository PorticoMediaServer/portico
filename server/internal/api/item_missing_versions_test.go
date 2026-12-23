package api

import (
	"context"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

func TestItemKeepsMissingVersionFactsWithoutOfferingMissingPlayback(t *testing.T) {
	t.Parallel()
	files := []string{"Heat (1995)/Heat (1995) {edition-First}.mkv", "Heat (1995)/Heat (1995) {edition-Other}.mkv"}
	sh := newShelf(t, files...)
	var page ItemPage
	sh.do("GET", "/v1/items?library="+sh.library+"&kind=movie", nil, &page, 200)
	if len(page.Items) != 1 {
		t.Fatalf("wanted one film: %+v", page.Items)
	}
	id := page.Items[0].ID
	var before Item
	sh.do("GET", "/v1/items/"+id, nil, &before, 200)
	if len(before.Versions) != 2 {
		t.Fatalf("wanted two versions: %+v", before.Versions)
	}
	old := map[string]Media{}
	for _, v := range before.Versions {
		old[v.ID] = v
	}
	var recorded ItemFiles
	sh.do("GET", "/v1/items/"+id+"/files", nil, &recorded, 200)
	missing := map[string]bool{}
	claims, err := sh.s.tokens.CheckAccess(sh.member, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	who := db.Viewer{UserID: claims.UserID, ProfileID: claims.ProfileID}
	for removed, file := range files {
		if err := os.Remove(filepath.Join(sh.root, file)); err != nil {
			t.Fatal(err)
		}
		for _, v := range recorded.Versions {
			for _, part := range v.Files {
				if part.Path == filepath.Join(sh.root, file) {
					missing[v.ID] = true
				}
			}
		}
		libraries, err := sh.s.db.AllLibraries(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := (&scan.Scanner{DB: sh.s.db, Prober: stillProber{}}).Scan(context.Background(), libraries[0]); err != nil {
			t.Fatal(err)
		}
		for _, token := range []string{sh.owner, sh.member} {
			var item Item
			response := call(t, sh.s, "GET", "/v1/items/"+id, token, nil, &item)
			if response.Code != 200 || len(item.Versions) != 2 {
				t.Fatalf("missing versions vanished: %d %s", response.Code, response.Body)
			}
			available := 0
			for _, version := range item.Versions {
				if version.Available {
					available++
				}
				was := old[version.ID]
				if version.ID != was.ID || version.Container != was.Container || version.Size != was.Size || version.DurationMs != was.DurationMs || version.Available == missing[version.ID] {
					t.Fatalf("missing version facts/state changed: %+v, was %+v", version, was)
				}
				if len(version.Parts) != 1 || len(version.Parts[0].Streams) != 1 || version.Parts[0].Streams[0].Codec != "h264" {
					t.Fatalf("missing version lost its recorded streams: %+v", version)
				}
			}
			if item.Available == nil || *item.Available != (removed == 0) || available != 1-removed || strings.Contains(response.Body.String(), sh.root) || strings.Contains(response.Body.String(), `"path"`) {
				t.Fatalf("wrong missing state or a server path in ordinary item: %s", response.Body)
			}
		}
		playable, err := sh.s.db.PlaybackItem(context.Background(), who, id)
		if err != nil || len(playable.Versions) != 1-removed {
			t.Fatalf("playback offered a missing version: %+v, %v", playable.Versions, err)
		}
	}
}

func TestCompatMediaSourcesSkipMissingVersions(t *testing.T) {
	t.Parallel()
	gone := "Heat (1995)/Heat (1995) {edition-First}.mkv"
	kept := []string{"Heat (1995)/Heat (1995) {edition-Other}.mkv", "Alien (1979)/Alien (1979).mkv", "Ran (1985)/Ran (1985).mkv"}
	sh := newShelf(t, append([]string{gone}, kept...)...)
	if err := os.Remove(filepath.Join(sh.root, gone)); err != nil {
		t.Fatal(err)
	}
	libraries, err := sh.s.db.AllLibraries(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (&scan.Scanner{DB: sh.s.db, Prober: stillProber{}}).Scan(context.Background(), libraries[0]); err != nil {
		t.Fatal(err)
	}
	// What a tool is told of a list, and of titles asked for by id: every title with what can
	// be played of it, and where that is only for the owner.
	ask := func(token string, scopes []string, q url.Values) map[string][]string {
		t.Helper()
		claims, err := sh.s.tokens.CheckAccess(token, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		c := Caller{UserID: claims.UserID, ProfileID: claims.ProfileID, Role: claims.Role, Manage: claims.Manage, KeyScopes: scopes}
		r := httptest.NewRequest("GET", "/Items", nil)
		answer, err := sh.s.compatItems(r.WithContext(context.WithValue(r.Context(), callerKey, c)), q, false, "")
		if err != nil {
			t.Fatal(err)
		}
		out := map[string][]string{}
		for _, item := range answer.(map[string]any)["Items"].([]map[string]any) {
			places := []string{}
			for _, source := range item["MediaSources"].([]map[string]any) {
				place, _ := source["Path"].(string)
				if len(source["MediaStreams"].([]map[string]any)) == 0 {
					t.Errorf("%s has a source with no streams", item["Name"])
				}
				places = append(places, strings.TrimPrefix(place, sh.root+"/"))
			}
			out[item["Id"].(string)] = places
		}
		return out
	}
	all := url.Values{"fields": {"Path,MediaSources"}}
	mine := ask(sh.owner, nil, all)
	var ids, places []string
	for id, at := range mine {
		ids, places = append(ids, id), append(places, at...)
	}
	slices.Sort(places)
	slices.Sort(kept)
	if len(ids) != 3 || !slices.Equal(places, kept) {
		t.Fatalf("the owner's tool was told %v, want the files that are there: %v", mine, kept)
	}
	byID := url.Values{"fields": {"mediasources"}, "ids": {strings.Join(ids, ",")}}
	if named := ask(sh.owner, nil, byID); !reflect.DeepEqual(named, mine) {
		t.Errorf("asked for by id, the titles are %v, in the list %v", named, mine)
	}
	for who, theirs := range map[string]map[string][]string{
		"a member's tool":                    ask(sh.member, nil, all),
		"the owner's key that may only read": ask(sh.owner, []string{string(ScopeRead)}, all),
	} {
		if len(theirs) != 3 {
			t.Errorf("%s was told of %d titles, want 3", who, len(theirs))
		}
		for id, at := range theirs {
			if !slices.Equal(at, []string{""}) {
				t.Errorf("%s was told %q for %s, want one source and no path", who, at, id)
			}
		}
	}
}
