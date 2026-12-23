package backup

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// A backup folder is named by its owner, and characters that mean something in a pattern mean
// nothing in it: its backups are listed, and what an interrupted one left is removed.
func TestABackupFolderMayHaveAnyName(t *testing.T) {
	s := newService(t)
	s.DataDir = filepath.Join(s.DataDir, "Portico [NAS] *?")
	if err := os.MkdirAll(s.DataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := s.make(context.Background(), "portico-20261101-030000", false); err != nil {
		t.Fatal(err)
	}
	list, err := s.List()
	if err != nil || len(list) != 1 {
		t.Fatalf("listed %v, %v", list, err)
	}
	left := []string{filepath.Join(s.Folder(), makingPrefix+"x"), filepath.Join(s.DataDir, workPrefix+"x")}
	for _, name := range left {
		if err := os.WriteFile(name, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	s.removeLeftovers()
	for _, name := range left {
		if _, err := os.Stat(name); !os.IsNotExist(err) {
			t.Errorf("%s was left: %v", name, err)
		}
	}
}
