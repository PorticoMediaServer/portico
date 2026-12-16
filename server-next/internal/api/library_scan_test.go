package api

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/jobs"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
)

func TestScanRequestNamesOneFolderOfThisLibrary(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	lib, err := s.db.CreateLibrary(context.Background(), "Films", db.LibraryMovies, "en", []string{t.TempDir(), t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.db.CreateLibrary(context.Background(), "Other", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	var answer, foreign AdminLibrary
	base := "/v1/admin/libraries/" + lib.PublicID
	call(t, s, "GET", base, owner, nil, &answer)
	call(t, s, "GET", "/v1/admin/libraries/"+other.PublicID, owner, nil, &foreign)
	if len(answer.Folders) != 2 || answer.Folders[0].ID == "" || answer.Folders[0].ID == answer.Folders[1].ID || len(foreign.Folders) != 1 {
		t.Fatalf("folders have no distinct selectors: %+v, %+v", answer.Folders, foreign.Folders)
	}
	for _, id := range []string{"not-a-folder", foreign.Folders[0].ID} {
		if code := status(t, s, "POST", base+"/scan", owner, ScanRequest{Folder: id}); code != 400 {
			t.Fatalf("a folder outside this library answered %d", code)
		}
	}
	var job Job
	if w := call(t, s, "POST", base+"/scan", owner, ScanRequest{Folder: answer.Folders[0].ID, AllFiles: true}, &job); w.Code != 202 {
		t.Fatalf("scan one folder: %d %s", w.Code, w.Body)
	}
	if ended := waitForJob(t, s, owner, job.ID); ended.State != "done" {
		t.Fatalf("scan one folder ended %+v", ended)
	}
	call(t, s, "GET", base, owner, nil, &answer)
	if answer.Folders[0].LastScanAt == nil || answer.Folders[1].LastScanAt != nil {
		t.Fatalf("the scan did not stay in its chosen folder: %+v", answer.Folders)
	}
}

func TestAddingAFolderDuringAFolderScanStillSavesAndScansIt(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	ctx := context.Background()
	owner := onMain(t, s, setup(t, s)).AccessToken
	first, added := t.TempDir(), t.TempDir()
	lib, err := s.db.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{first})
	if err != nil {
		t.Fatal(err)
	}
	// Neither watching nor a schedule can rescue a lost scan request for this library.
	if err := s.db.SetLibraryOptions(ctx, lib.ID, db.LibraryOptions{Depth: db.DepthBasic, NoWatch: true}); err != nil {
		t.Fatal(err)
	}
	params, _ := json.Marshal(scan.ScanParams{Folder: &db.RemoteFolder{Path: first}})
	payload, _ := json.Marshal(jobs.Request{Target: jobs.Target{Library: lib.PublicID}, Params: params})
	if _, err := s.db.StartJob(ctx, db.NewJob{Kind: db.JobScan, Target: lib.PublicID, Payload: string(payload)}); err != nil {
		t.Fatal(err)
	}
	run, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { s.RunSchedules(run); close(done) }()
	t.Cleanup(func() { stop(); <-done })
	base := "/v1/admin/libraries/" + lib.PublicID
	var saved AdminLibrary
	if w := call(t, s, "PATCH", base, owner, LibraryEdit{Folders: &[]string{first, added}}, &saved); w.Code != 200 || len(saved.Folders) != 2 {
		t.Fatalf("the saved addition was reported as a failure: %d %s", w.Code, w.Body)
	}
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		call(t, s, "GET", base, owner, nil, &saved)
		if len(saved.Folders) == 2 && saved.Folders[1].LastScanAt != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the added folder was saved but never scanned")
		}
	}
}
