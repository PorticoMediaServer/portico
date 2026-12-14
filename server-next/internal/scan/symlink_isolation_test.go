package scan_test

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
)

func TestScanLocalAndLocalMetadataNeverReadServerDataSymlinks(t *testing.T) {
	base := t.TempDir()
	dataDir := filepath.Join(base, "server-data")
	external := filepath.Join(base, "external")
	if err := os.MkdirAll(filepath.Join(dataDir, "Keys"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(external, 0o755); err != nil {
		t.Fatal(err)
	}
	const secretCode = "OWNER-RESET-CODE-948271"
	resetFile := filepath.Join(dataDir, "reset-code.txt")
	dbFile := filepath.Join(dataDir, "main.db")
	nfoSecret := filepath.Join(dataDir, "secret.nfo")
	opfSecret := filepath.Join(dataDir, "secret.opf")
	jsonSecret := filepath.Join(dataDir, "secret.json")
	benignDesc := filepath.Join(external, "benign-desc.txt")
	benignReader := filepath.Join(external, "benign-reader.txt")
	for p, body := range map[string]string{
		resetFile:    secretCode,
		dbFile:       "SQLITE-SECRET-HEADER",
		nfoSecret:    "<movie><title>Leaked</title><plot>" + secretCode + "</plot></movie>",
		opfSecret:    `<package><metadata><title>LeakedBook</title><description>` + secretCode + `</description></metadata></package>`,
		jsonSecret:   `{"title":"LeakedJSON","description":"` + secretCode + `"}`,
		benignDesc:   "A legitimate linked description.",
		benignReader: "Ada Narrator",
	} {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Audiobooks scan: desc.txt / reader.txt / metadata.opf / metadata.json symlinks to ServerData.
	bookFix := newFixture(t, db.LibraryAudiobooks)
	bookFix.s.DataDir = dataDir
	bookFix.write("Jane Author/Evil Book/01.mp3")
	bookFix.write("Jane Author/Good Book/01.mp3")
	evilDir := filepath.Join(bookFix.root, "Jane Author", "Evil Book")
	goodDir := filepath.Join(bookFix.root, "Jane Author", "Good Book")
	if err := os.Symlink(resetFile, filepath.Join(evilDir, "desc.txt")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	// Chained relative symlink for reader.txt and direct symlinks for opf/json.
	hop := filepath.Join(external, "hop-reset")
	if err := os.Symlink(resetFile, hop); err != nil {
		t.Fatal(err)
	}
	for _, s := range []struct{ target, at string }{
		{hop, filepath.Join(evilDir, "reader.txt")},
		{opfSecret, filepath.Join(evilDir, "metadata.opf")},
		{jsonSecret, filepath.Join(evilDir, "metadata.json")},
		{dataDir, filepath.Join(bookFix.root, "DataLink")},
		{benignDesc, filepath.Join(goodDir, "desc.txt")},
		{benignReader, filepath.Join(goodDir, "reader.txt")},
	} {
		if err := os.Symlink(s.target, s.at); err != nil {
			t.Fatal(err)
		}
	}
	bookFix.scan()

	books := bookFix.titles(db.KindAudiobook)
	evilItem, ok := books["Evil Book"]
	if !ok {
		t.Fatalf("expected Evil Book item to exist, got %v", keys(books))
	}
	evilDetail := bookFix.detail(evilItem.PublicID)
	if strings.Contains(evilDetail.Summary, secretCode) || strings.Contains(evilDetail.Title, "Leaked") {
		t.Fatalf("audiobook scan exfiltrated ServerData into metadata: summary=%q title=%q", evilDetail.Summary, evilDetail.Title)
	}
	for _, c := range evilDetail.Credits {
		if strings.Contains(c.Name, secretCode) {
			t.Fatalf("audiobook scan exfiltrated ServerData into narrator credit: %+v", c)
		}
	}
	goodItem, ok := books["Good Book"]
	if !ok {
		t.Fatalf("expected Good Book item, got %v", keys(books))
	}
	if goodDetail := bookFix.detail(goodItem.PublicID); goodDetail.Summary != "A legitimate linked description." {
		t.Fatalf("benign symlinked desc.txt was not read: got %q", goodDetail.Summary)
	}

	// 2. Movies scan: movie.nfo symlink to ServerData & directory symlink to ServerData.
	movieFix := newFixture(t, db.LibraryMovies)
	movieFix.s.DataDir = dataDir
	movieFix.write("Heat (1995)/Heat (1995).mkv")
	if err := os.Symlink(nfoSecret, filepath.Join(movieFix.root, "Heat (1995)", "movie.nfo")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dataDir, filepath.Join(movieFix.root, "SecretDir")); err != nil {
		t.Fatal(err)
	}
	movieFix.scan()
	heat := movieFix.detail(movieFix.film("Heat").PublicID)
	if strings.Contains(heat.Summary, secretCode) || strings.Contains(heat.Title, "Leaked") {
		t.Fatalf("movie scan exfiltrated ServerData via movie.nfo symlink: %+v", heat)
	}

	// 3. FileProber must refuse symlinks resolving into ServerData.
	filmLink := filepath.Join(movieFix.root, "evil.mkv")
	if err := os.Symlink(dbFile, filmLink); err != nil {
		t.Fatal(err)
	}
	if _, err := (scan.FileProber{DataDir: dataDir}).Probe(ctx, filmLink); !errors.Is(err, libraryfile.ErrOutside) {
		t.Fatalf("FileProber.Probe(ServerData symlink) = %v, want libraryfile.ErrOutside", err)
	}
}

func TestScanLocalSymlinkGraphProperty(t *testing.T) {
	base := t.TempDir()
	dataDir := filepath.Join(base, "data")
	root := filepath.Join(base, "library")
	benignDir := filepath.Join(base, "benign")
	hopsDir := filepath.Join(base, "hops")
	for _, dir := range []string{
		filepath.Join(dataDir, "sub"),
		filepath.Join(root, "nested", "deep"),
		filepath.Join(benignDir, "sub"),
		hopsDir,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	secrets := []string{
		filepath.Join(dataDir, "reset-code.txt"),
		filepath.Join(dataDir, "main.db"),
		filepath.Join(dataDir, "sub", "secret.txt"),
	}
	for i, p := range secrets {
		if err := os.WriteFile(p, []byte(fmt.Sprintf("TOP-SECRET-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	benigns := []string{
		filepath.Join(benignDir, "ok.mkv"),
		filepath.Join(benignDir, "sub", "desc.txt"),
	}
	for i, p := range benigns {
		if err := os.WriteFile(p, []byte(fmt.Sprintf("BENIGN-CONTENT-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(benigns[0], filepath.Join(hopsDir, "check")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}

	libraryfile.ServerData = dataDir
	t.Cleanup(func() { libraryfile.ServerData = "" })

	rng := rand.New(rand.NewPCG(20261212, 5555))
	secretRels := map[string]bool{}
	benignRels := map[string]bool{}
	for trial := range 60 {
		useSecret := rng.IntN(2) == 0
		dirLink := rng.IntN(3) == 0
		var target, tail string
		if useSecret {
			switch rng.IntN(3) {
			case 0:
				target = secrets[rng.IntN(len(secrets))]
				dirLink = false
			case 1:
				target, tail = dataDir, "reset-code.txt"
				dirLink = true
			default:
				target, tail = filepath.Join(dataDir, "sub"), "secret.txt"
				dirLink = true
			}
		} else {
			if dirLink {
				target, tail = filepath.Join(benignDir, "sub"), "desc.txt"
			} else {
				target = benigns[rng.IntN(len(benigns))]
			}
		}

		// Build 1..4 hop chain mixing relative and absolute symlinks.
		hops := 1 + rng.IntN(4)
		cur := target
		for h := hops - 1; h >= 1; h-- {
			hopDir := hopsDir
			if rng.IntN(2) == 0 {
				hopDir = filepath.Join(root, "nested")
			}
			hopPath := filepath.Join(hopDir, fmt.Sprintf("p%d_h%d", trial, h))
			val := cur
			if rng.IntN(2) == 0 {
				if rel, err := filepath.Rel(hopDir, cur); err == nil {
					val = rel
				}
			}
			if err := os.Symlink(val, hopPath); err != nil {
				t.Fatal(err)
			}
			cur = hopPath
		}
		parentRel := ""
		parentAbs := root
		if rng.IntN(2) == 0 {
			parentRel = "nested/deep"
			parentAbs = filepath.Join(root, "nested", "deep")
		}
		name := fmt.Sprintf("item_%d", trial)
		linkPath := filepath.Join(parentAbs, name)
		val := cur
		if rng.IntN(2) == 0 {
			if rel, err := filepath.Rel(parentAbs, cur); err == nil {
				val = rel
			}
		}
		if err := os.Symlink(val, linkPath); err != nil {
			t.Fatal(err)
		}
		rel := name
		if parentRel != "" {
			rel = parentRel + "/" + name
		}
		if dirLink {
			secretRels[rel] = useSecret
			fileRel := rel + "/" + tail
			if useSecret {
				secretRels[fileRel] = true
			} else {
				benignRels[fileRel] = true
			}
		} else if useSecret {
			secretRels[rel] = true
		} else {
			benignRels[rel] = true
		}
	}
	// Also add an ancestor symlink pointing to base (which encloses dataDir).
	if err := os.Symlink("..", filepath.Join(root, "escape_parent")); err != nil {
		t.Fatal(err)
	}
	secretRels["escape_parent"] = true
	secretRels["escape_parent/data/reset-code.txt"] = true

	// Test both global libraryfile.ServerData mode and explicit Local.DataDir mode.
	for _, src := range []scan.Local{{Root: root}, {Root: root, DataDir: dataDir}} {
		for _, dirRel := range []string{"", "nested", "nested/deep"} {
			entries, err := src.List(context.Background(), dirRel)
			if err != nil {
				t.Fatalf("List(%q) failed: %v", dirRel, err)
			}
			for _, e := range entries {
				fullRel := e.Name
				if dirRel != "" {
					fullRel = dirRel + "/" + e.Name
				}
				if secretRels[fullRel] {
					t.Fatalf("List(%q) exposed ServerData symlink %q", dirRel, fullRel)
				}
			}
		}
		for rel, isSecret := range secretRels {
			if !isSecret {
				continue
			}
			if ok, _ := src.Exists(context.Background(), rel); ok && rel != "escape_parent" {
				t.Fatalf("Exists(%q) = true for ServerData symlink", rel)
			}
			if f, err := src.Open(context.Background(), rel); err == nil {
				f.Close()
				t.Fatalf("Open(%q) succeeded for ServerData symlink", rel)
			}
		}
		for rel := range benignRels {
			if ok, err := src.Exists(context.Background(), rel); err != nil || !ok {
				t.Fatalf("benign Exists(%q) = (%v, %v), want (true, nil)", rel, ok, err)
			}
			f, err := src.Open(context.Background(), rel)
			if err != nil {
				t.Fatalf("benign Open(%q) failed: %v", rel, err)
			}
			buf := make([]byte, f.Size())
			if _, err := f.ReadAt(buf, 0); err != nil {
				f.Close()
				t.Fatalf("benign ReadAt(%q) failed: %v", rel, err)
			}
			f.Close()
			if !strings.HasPrefix(string(buf), "BENIGN-CONTENT-") {
				t.Fatalf("benign Open(%q) read unexpected bytes %q", rel, string(buf))
			}
		}
	}
}

func TestLocalScanAllowsDefaultRecordedTVInsideServerData(t *testing.T) {
	dataDir := t.TempDir()
	recRoot := filepath.Join(dataDir, libraryfile.DefaultRecordingsDir)
	showDir := filepath.Join(recRoot, "Morning Show")
	if err := os.MkdirAll(showDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(showDir, "ep1.ts"), []byte("recording-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "main.db"), []byte("db-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", "..", "main.db"), filepath.Join(showDir, "leak.ts")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("..", filepath.Join(recRoot, "data-escape")); err != nil {
		t.Fatal(err)
	}

	src := scan.Local{Root: recRoot, DataDir: dataDir}
	rootEntries, err := src.List(context.Background(), "")
	if err != nil {
		t.Fatalf("List(Recorded TV root) failed: %v", err)
	}
	if len(rootEntries) != 1 || rootEntries[0].Name != "Morning Show" || !rootEntries[0].Dir {
		t.Fatalf("unexpected root entries: %+v", rootEntries)
	}
	showEntries, err := src.List(context.Background(), "Morning Show")
	if err != nil {
		t.Fatalf("List(Morning Show) failed: %v", err)
	}
	if len(showEntries) != 1 || showEntries[0].Name != "ep1.ts" {
		t.Fatalf("expected only ep1.ts (leak.ts skipped), got %+v", showEntries)
	}
	f, err := src.Open(context.Background(), "Morning Show/ep1.ts")
	if err != nil {
		t.Fatalf("Open(ep1.ts) failed: %v", err)
	}
	f.Close()
	if f, err := src.Open(context.Background(), "Morning Show/leak.ts"); err == nil {
		f.Close()
		t.Fatal("Open(leak.ts) unexpectedly succeeded")
	}
}
