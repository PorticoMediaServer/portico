package jobs

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// refusal opens the same database beside the server and makes it refuse, or accept again,
// every write that ends a job, as a full disk would.
func refusal(t *testing.T, path string) (refuse, accept func()) {
	t.Helper()
	raw, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { raw.Close() })
	exec := func(statement string) {
		t.Helper()
		if _, err := raw.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	return func() {
			exec(`CREATE TRIGGER refuse_endings BEFORE UPDATE OF state ON jobs WHEN OLD.state = 'running' AND NEW.state <> 'running'
				BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`)
		}, func() {
			exec(`DROP TRIGGER refuse_endings`)
		}
}

func endingsBench(t *testing.T) (r *Runner, d *db.DB, refuse, accept func()) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "main.db")
	d, err := db.Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	r = New(ctx, d, slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() {
		stop()
		r.Wait(context.Background())
		d.Close()
	})
	refuse, accept = refusal(t, path)
	return r, d, refuse, accept
}

// How a job ended is written as soon as the database takes writes again.
func TestAnEndingThatCouldNotBeSavedIsSavedLater(t *testing.T) {
	r, d, refuse, accept := endingsBench(t)
	r.Register(Kind{Name: "scan", Access: Admins, Run: func(context.Context, Work) error {
		refuse()
		return errors.New("the disk is full")
	}})
	job, err := r.Start(context.Background(), "scan", Request{Target: Target{Library: "lib_1"}})
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		r.opMu.Lock()
		kept := len(r.endings)
		r.opMu.Unlock()
		if kept == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the ending was not kept")
		}
	}
	if stuck, _ := d.Job(context.Background(), job.PublicID); stuck.State != db.JobRunning {
		t.Fatalf("the refused write left the job %s", stuck.State)
	}
	accept()
	if job := wait(t, d, job.PublicID, db.JobFailed); ErrorText(job, true) != "the disk is full" {
		t.Fatalf("the job failed with %q", job.Error)
	}
}

// A row that says "running" for a job no lane holds is not joined: asking for the work runs it.
func TestAskingForAJobNobodyRunsRunsIt(t *testing.T) {
	r, d, _, _ := endingsBench(t)
	ran := make(chan struct{}, 2)
	r.Register(Kind{Name: "scan", Access: Admins, Run: func(context.Context, Work) error {
		ran <- struct{}{}
		return nil
	}})
	first, err := r.Start(context.Background(), "scan", Request{Target: Target{Library: "lib_1"}})
	if err != nil {
		t.Fatal(err)
	}
	<-ran
	wait(t, d, first.PublicID, db.JobDone)
	// A second row for the same work, marked as running behind the runner's back.
	target, _ := Target{Library: "lib_1"}.key()
	lost, err := d.StartJob(context.Background(), db.NewJob{Kind: "scan", Target: target, Payload: "{}"})
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := d.RunJob(context.Background(), lost.ID); !ok || err != nil {
		t.Fatal(ok, err)
	}
	again, err := r.Start(context.Background(), "scan", Request{Target: Target{Library: "lib_1"}})
	if err != nil || again.PublicID != lost.PublicID {
		t.Fatalf("asked again: %+v, %v", again, err)
	}
	select {
	case <-ran:
	case <-time.After(5 * time.Second):
		t.Fatal("the work was joined to a job nobody runs")
	}
	wait(t, d, again.PublicID, db.JobDone)
}
