package libraryfile

import (
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
)

func TestResolveDeleteBlocksServerDataSymlinks(t *testing.T) {
	base := t.TempDir()
	library := filepath.Join(base, "library")
	data := filepath.Join(base, "data")
	elsewhere := filepath.Join(base, "elsewhere")
	for _, dir := range []string{
		filepath.Join(library, "a", "b"),
		filepath.Join(data, "Keys"),
		elsewhere,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	resetFile := filepath.Join(data, "reset-code.txt")
	dbFile := filepath.Join(data, "main.db")
	keyFile := filepath.Join(data, "Keys", "cert.pem")
	benignFile := filepath.Join(elsewhere, "benign.mkv")
	regularFile := filepath.Join(library, "regular.mkv")
	for p, content := range map[string]string{
		resetFile:   "RESET-1234",
		dbFile:      "SQLITE-DB",
		keyFile:     "PRIVATE-KEY",
		benignFile:  "BENIGN-VIDEO",
		regularFile: "LOCAL-VIDEO",
	} {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Build direct, chained, relative, directory, nested directory, and broken ServerData symlinks.
	directLink := filepath.Join(library, "direct.mkv")
	hop2 := filepath.Join(elsewhere, "hop2")
	hop1 := filepath.Join(library, "hop1")
	chainedLink := filepath.Join(library, "chained.mkv")
	relLink := filepath.Join(library, "a", "b", "rel.mkv")
	dirLink := filepath.Join(library, "data_dir")
	nestedDirLink := filepath.Join(library, "a", "keys_dir")
	brokenDataLink := filepath.Join(library, "future.mkv")
	benignLink := filepath.Join(library, "benign_link.mkv")
	benignDirLink := filepath.Join(library, "benign_dir")

	if err := os.Symlink(resetFile, directLink); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	for _, link := range []struct{ target, at string }{
		{dbFile, hop2},
		{hop2, hop1},
		{hop1, chainedLink},
		{filepath.Join("..", "..", "..", "data", "reset-code.txt"), relLink},
		{data, dirLink},
		{filepath.Join(data, "Keys"), nestedDirLink},
		{filepath.Join(data, "future-reset.txt"), brokenDataLink},
		{benignFile, benignLink},
		{elsewhere, benignDirLink},
	} {
		if err := os.Symlink(link.target, link.at); err != nil {
			t.Fatal(err)
		}
	}

	ServerData = data
	t.Cleanup(func() { ServerData = "" })

	blocked := []string{
		directLink,
		chainedLink,
		relLink,
		filepath.Join(dirLink, "main.db"),
		filepath.Join(dirLink, "reset-code.txt"),
		filepath.Join(nestedDirLink, "cert.pem"),
		brokenDataLink,
		filepath.Join(library, "..", "data", "reset-code.txt"),
	}
	for _, p := range blocked {
		if unlink, _, err := ResolveDelete(p, []string{library}); !errors.Is(err, ErrOutside) {
			t.Errorf("ResolveDelete(%s) = (%q, %v), want ErrOutside", p, unlink, err)
		}
		if f, err := Open(p, []string{library}); !errors.Is(err, ErrOutside) {
			if f != nil {
				f.Close()
			}
			t.Errorf("Open(%s) = %v, want ErrOutside", p, err)
		}
		if f, err := OpenReadPath(p); !errors.Is(err, ErrOutside) {
			if f != nil {
				f.Close()
			}
			t.Errorf("OpenReadPath(%s) = %v, want ErrOutside", p, err)
		}
		if _, err := Resolve(p, []string{library}); !errors.Is(err, ErrOutside) {
			t.Errorf("Resolve(%s) = %v, want ErrOutside", p, err)
		}
	}

	// Legitimate regular file and benign non-ServerData symlinks must succeed.
	if unlink, info, err := ResolveDelete(regularFile, []string{library}); err != nil || info.Size() != int64(len("LOCAL-VIDEO")) {
		t.Fatalf("ResolveDelete(regular) = (%q, %v, %v)", unlink, info, err)
	}
	if unlink, info, err := ResolveDelete(benignLink, []string{library}); err != nil || info.Size() != int64(len("BENIGN-VIDEO")) {
		t.Fatalf("ResolveDelete(benignLink) = (%q, %v, %v)", unlink, info, err)
	} else if filepath.Base(unlink) != "benign_link.mkv" {
		t.Fatalf("benign symlink unlink path = %q, want symlink path inside library", unlink)
	}
	if unlink, info, err := ResolveDelete(filepath.Join(benignDirLink, "benign.mkv"), []string{library}); err != nil || info.Size() != int64(len("BENIGN-VIDEO")) {
		t.Fatalf("ResolveDelete(benignDir/benign.mkv) = (%q, %v, %v)", unlink, info, err)
	}
}

func TestSymlinkGraphPropertyIsolation(t *testing.T) {
	base := t.TempDir()
	library := filepath.Join(base, "library")
	data := filepath.Join(base, "data")
	benign := filepath.Join(base, "benign")
	hopsDir := filepath.Join(base, "hops")
	for _, dir := range []string{
		filepath.Join(library, "d1", "d2"),
		filepath.Join(data, "nested"),
		filepath.Join(benign, "media"),
		hopsDir,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	secretFiles := []string{
		filepath.Join(data, "reset-code.txt"),
		filepath.Join(data, "main.db"),
		filepath.Join(data, "nested", "token.key"),
	}
	for i, f := range secretFiles {
		if err := os.WriteFile(f, []byte(fmt.Sprintf("SECRET-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	benignFiles := []string{
		filepath.Join(benign, "a.mkv"),
		filepath.Join(benign, "media", "b.mkv"),
	}
	for i, f := range benignFiles {
		if err := os.WriteFile(f, []byte(fmt.Sprintf("BENIGN-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	probeLink := filepath.Join(hopsDir, "probe")
	if err := os.Symlink(benignFiles[0], probeLink); err != nil {
		t.Skip("symlinks unavailable:", err)
	}

	rng := rand.New(rand.NewPCG(20261212, 9001))
	for trial := range 80 {
		useSecret := rng.IntN(2) == 0
		dirChain := rng.IntN(3) == 0
		var finalTarget, tailName string
		if useSecret {
			if dirChain {
				if rng.IntN(2) == 0 {
					finalTarget, tailName = data, "reset-code.txt"
				} else {
					finalTarget, tailName = filepath.Join(data, "nested"), "token.key"
				}
			} else {
				finalTarget = secretFiles[rng.IntN(len(secretFiles))]
			}
		} else {
			if dirChain {
				finalTarget, tailName = filepath.Join(benign, "media"), "b.mkv"
			} else {
				finalTarget = benignFiles[rng.IntN(len(benignFiles))]
			}
		}

		// Build a 1..4 hop symlink chain mixing absolute and relative targets.
		hops := 1 + rng.IntN(4)
		curTarget := finalTarget
		for h := hops - 1; h >= 1; h-- {
			var hopDir string
			if rng.IntN(2) == 0 {
				hopDir = hopsDir
			} else {
				hopDir = filepath.Join(library, "d1")
			}
			hopPath := filepath.Join(hopDir, fmt.Sprintf("t%d_h%d", trial, h))
			linkVal := curTarget
			if rng.IntN(2) == 0 {
				if rel, err := filepath.Rel(hopDir, curTarget); err == nil {
					linkVal = rel
				}
			}
			if err := os.Symlink(linkVal, hopPath); err != nil {
				t.Fatal(err)
			}
			curTarget = hopPath
		}
		entryParent := library
		if rng.IntN(2) == 0 {
			entryParent = filepath.Join(library, "d1", "d2")
		}
		entryPath := filepath.Join(entryParent, fmt.Sprintf("entry_%d", trial))
		linkVal := curTarget
		if rng.IntN(2) == 0 {
			if rel, err := filepath.Rel(entryParent, curTarget); err == nil {
				linkVal = rel
			}
		}
		if err := os.Symlink(linkVal, entryPath); err != nil {
			t.Fatal(err)
		}
		testPath := entryPath
		if dirChain {
			testPath = filepath.Join(entryPath, tailName)
		}

		if useSecret {
			if f, err := OpenWith(testPath, []string{library}, data); !errors.Is(err, ErrOutside) {
				if f != nil {
					f.Close()
				}
				t.Fatalf("trial %d: OpenWith(%s) succeeded or wrong err: %v", trial, testPath, err)
			}
			if f, err := OpenReadPath(testPath, data); !errors.Is(err, ErrOutside) {
				if f != nil {
					f.Close()
				}
				t.Fatalf("trial %d: OpenReadPath(%s) succeeded or wrong err: %v", trial, testPath, err)
			}
			if _, err := ResolveWith(testPath, []string{library}, data); !errors.Is(err, ErrOutside) {
				t.Fatalf("trial %d: ResolveWith(%s) = %v, want ErrOutside", trial, testPath, err)
			}
			if _, _, err := ResolveDelete(testPath, []string{library}, data); !errors.Is(err, ErrOutside) {
				t.Fatalf("trial %d: ResolveDelete(%s) = %v, want ErrOutside", trial, testPath, err)
			}
		} else {
			f, err := OpenWith(testPath, []string{library}, data)
			if err != nil {
				t.Fatalf("trial %d: benign OpenWith(%s) failed: %v", trial, testPath, err)
			}
			got, _ := io.ReadAll(f)
			f.Close()
			if len(got) == 0 {
				t.Fatalf("trial %d: benign OpenWith(%s) read empty", trial, testPath)
			}
			if _, err := ResolveWith(testPath, []string{library}, data); err != nil {
				t.Fatalf("trial %d: benign ResolveWith(%s) failed: %v", trial, testPath, err)
			}
			if _, _, err := ResolveDelete(testPath, []string{library}, data); err != nil {
				t.Fatalf("trial %d: benign ResolveDelete(%s) failed: %v", trial, testPath, err)
			}
		}
	}
}

func TestDefaultRecordedTVSubdirAllowedWhileServerDataRemainsIsolated(t *testing.T) {
	data := t.TempDir()
	recRoot := filepath.Join(data, DefaultRecordingsDir)
	showDir := filepath.Join(recRoot, "Evening News")
	if err := os.MkdirAll(showDir, 0o755); err != nil {
		t.Fatal(err)
	}
	epFile := filepath.Join(showDir, "Evening News - S2026E01.ts")
	if err := os.WriteFile(epFile, []byte("ts-media-payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Sensitive ServerData files and lookalike sibling directory must remain blocked.
	dbFile := filepath.Join(data, "main.db")
	if err := os.WriteFile(dbFile, []byte("sqlite-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	lookalikeDir := filepath.Join(data, DefaultRecordingsDir+"-evil")
	if err := os.MkdirAll(lookalikeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	lookalikeFile := filepath.Join(lookalikeDir, "leak.ts")
	if err := os.WriteFile(lookalikeFile, []byte("lookalike"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Symlinks inside Recorded TV escaping to ServerData must remain blocked.
	escapeFile := filepath.Join(showDir, "escape.ts")
	if err := os.Symlink(filepath.Join("..", "..", "main.db"), escapeFile); err != nil {
		t.Fatal(err)
	}
	escapeDir := filepath.Join(recRoot, "escape-root")
	if err := os.Symlink("..", escapeDir); err != nil {
		t.Fatal(err)
	}

	if IsPrivateDir(recRoot, data) {
		t.Fatalf("expected %s to be allowed as Recorded TV root", recRoot)
	}
	if IsPrivate(epFile, data) {
		t.Fatalf("expected %s to be allowed inside Recorded TV", epFile)
	}
	f, err := OpenWith(epFile, []string{recRoot}, data)
	if err != nil {
		t.Fatalf("OpenWith(%s) failed: %v", epFile, err)
	}
	f.Close()
	if _, err := ResolveWith(epFile, []string{recRoot}, data); err != nil {
		t.Fatalf("ResolveWith(%s) failed: %v", epFile, err)
	}
	if _, _, err := ResolveDelete(epFile, []string{recRoot}, data); err != nil {
		t.Fatalf("ResolveDelete(%s) failed: %v", epFile, err)
	}

	// ServerData itself, main.db, lookalike sibling, and symlinks out of Recorded TV must all be refused.
	for _, blockedDir := range []string{data, filepath.Dir(data), lookalikeDir} {
		if !IsPrivateDir(blockedDir, data) {
			t.Fatalf("expected %s to be rejected by IsPrivateDir", blockedDir)
		}
	}
	for _, blocked := range []string{dbFile, lookalikeFile, escapeFile, filepath.Join(escapeDir, "main.db")} {
		if f, err := OpenWith(blocked, []string{recRoot, lookalikeDir, data}, data); !errors.Is(err, ErrOutside) {
			if f != nil {
				f.Close()
			}
			t.Fatalf("OpenWith(%s) = %v, want ErrOutside", blocked, err)
		}
		if _, _, err := ResolveDelete(blocked, []string{recRoot, lookalikeDir, data}, data); !errors.Is(err, ErrOutside) {
			t.Fatalf("ResolveDelete(%s) = %v, want ErrOutside", blocked, err)
		}
	}
}
