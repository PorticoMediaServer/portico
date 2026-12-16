package api

import (
	"fmt"
	"math/rand/v2"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestEndToEndScanMetadataAndDeleteFilesServerDataIsolation(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken

	const secretCode = "RESET-SECRET-739182"
	resetFile := filepath.Join(s.dataDir, "reset-code.txt")
	victimFile := filepath.Join(s.dataDir, "victim.mkv")
	for p, body := range map[string]string{
		resetFile:  secretCode,
		victimFile: "CRITICAL-SERVER-DATA-FILE",
	} {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	victimInfo, err := os.Stat(victimFile)
	if err != nil {
		t.Fatal(err)
	}

	// Part A: Audiobook scan with desc.txt symlink pointing to s.dataDir/reset-code.txt must NOT exfiltrate it.
	booksRoot := filepath.Join(t.TempDir(), "books")
	benignExternal := t.TempDir()
	evilBookDir := filepath.Join(booksRoot, "Author", "Evil Book")
	goodBookDir := filepath.Join(booksRoot, "Author", "Good Book")
	if err := os.MkdirAll(evilBookDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(goodBookDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(evilBookDir, "01.mp3"), 1)
	writeFile(t, filepath.Join(goodBookDir, "01.mp3"), 2)
	benignDesc := filepath.Join(benignExternal, "desc.txt")
	if err := os.WriteFile(benignDesc, []byte("Legitimate audiobook summary."), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(resetFile, filepath.Join(evilBookDir, "desc.txt")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if err := os.Symlink(benignDesc, filepath.Join(goodBookDir, "desc.txt")); err != nil {
		t.Fatal(err)
	}
	var bookLib AdminLibrary
	if w := call(t, s, "POST", "/v1/admin/libraries", owner, LibraryCreate{
		Name: "Books", Kind: "audiobooks", Folders: []string{booksRoot},
	}, &bookLib); w.Code != 200 {
		t.Fatalf("creating books library answered %d: %s", w.Code, w.Body)
	}
	scanNow(t, s, owner, bookLib.ID)
	bookItems := get[ItemPage](t, s, owner, "/v1/items?library="+bookLib.ID+"&kind=audiobook").Items
	var sawEvil, sawGood bool
	for _, item := range bookItems {
		detail := get[Item](t, s, owner, "/v1/items/"+item.ID)
		if strings.Contains(detail.Summary, secretCode) {
			t.Fatalf("audiobook %q exfiltrated reset-code.txt into summary: %q", detail.Title, detail.Summary)
		}
		if detail.Title == "Evil Book" {
			sawEvil = true
		}
		if detail.Title == "Good Book" {
			sawGood = true
			if detail.Summary != "Legitimate audiobook summary." {
				t.Errorf("benign symlinked desc.txt summary = %q", detail.Summary)
			}
		}
	}
	if !sawEvil || !sawGood {
		t.Fatalf("expected both Evil Book and Good Book, got %+v", bookItems)
	}

	// Part B: deleteFiles must never unlink files inside ServerData via direct, chained,
	// relative, or directory symlinks, even if size and mtime match!
	moviesRoot := filepath.Join(t.TempDir(), "movies")
	directMovie := filepath.Join(moviesRoot, "Direct (2020)", "Direct (2020).mkv")
	dirSwapMovie := filepath.Join(moviesRoot, "DirSwap (2021)", "victim.mkv")
	chainedMovie := filepath.Join(moviesRoot, "Chained (2022)", "Chained (2022).mkv")
	benignRealMovie := filepath.Join(moviesRoot, "BenignReal (2023)", "BenignReal (2023).mkv")
	benignTarget := filepath.Join(benignExternal, "benign-movie.mkv")
	benignLinkMovie := filepath.Join(moviesRoot, "BenignLink (2024)", "BenignLink (2024).mkv")

	// Write files with exact same size and mtime as victimFile so deleteFiles's staleness check
	// would pass if symlink containment did not block them!
	writeMatching := func(path string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, make([]byte, victimInfo.Size()), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, victimInfo.ModTime(), victimInfo.ModTime()); err != nil {
			t.Fatal(err)
		}
	}
	writeMatching(directMovie)
	writeMatching(dirSwapMovie)
	writeMatching(chainedMovie)
	writeFile(t, benignRealMovie, 5)
	writeFile(t, benignTarget, 6)
	if err := os.MkdirAll(filepath.Dir(benignLinkMovie), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(benignTarget, benignLinkMovie); err != nil {
		t.Fatal(err)
	}

	var movieLib AdminLibrary
	if w := call(t, s, "POST", "/v1/admin/libraries", owner, LibraryCreate{
		Name: "Movies", Kind: "movies", Folders: []string{moviesRoot},
		Options: &LibraryOptions{Depth: "basic", Trash: TrashRule{Mode: "manual"}, AllowDelete: true},
	}, &movieLib); w.Code != 200 {
		t.Fatalf("creating movies library answered %d: %s", w.Code, w.Body)
	}
	scanNow(t, s, owner, movieLib.ID)

	itemsByTitle := map[string]Item{}
	for _, it := range get[ItemPage](t, s, owner, "/v1/items?library="+movieLib.ID+"&kind=movie").Items {
		itemsByTitle[it.Title] = it
	}
	for _, title := range []string{"Direct", "victim", "Chained", "BenignReal", "BenignLink"} {
		if _, ok := itemsByTitle[title]; !ok {
			t.Fatalf("missing scanned movie %q in %v", title, itemsByTitle)
		}
	}

	// Now perform symlink swaps after scanning!
	// 1. Direct file symlink -> s.dataDir/victim.mkv
	if err := os.Remove(directMovie); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victimFile, directMovie); err != nil {
		t.Fatal(err)
	}
	// 2. Directory symlink swap: DirSwap (2021) -> s.dataDir (so DirSwap (2021)/victim.mkv IS s.dataDir/victim.mkv!)
	if err := os.RemoveAll(filepath.Dir(dirSwapMovie)); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(s.dataDir, filepath.Dir(dirSwapMovie)); err != nil {
		t.Fatal(err)
	}
	// 3. Chained relative symlink -> hop -> s.dataDir/victim.mkv
	if err := os.Remove(chainedMovie); err != nil {
		t.Fatal(err)
	}
	hop := filepath.Join(benignExternal, "del-hop")
	if err := os.Symlink(victimFile, hop); err != nil {
		t.Fatal(err)
	}
	relHop, err := filepath.Rel(filepath.Dir(chainedMovie), hop)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(relHop, chainedMovie); err != nil {
		t.Fatal(err)
	}

	deleteByTitle := func(title string) DeletionResult {
		t.Helper()
		it := itemsByTitle[title]
		var res DeletionResult
		w := call(t, s, "DELETE", "/v1/admin/items/"+it.ID+"?confirm="+url.QueryEscape(it.Title), owner, nil, &res)
		if w.Code != 200 {
			t.Fatalf("DELETE %s answered %d: %s", title, w.Code, w.Body)
		}
		return res
	}

	for _, evilTitle := range []string{"Direct", "victim", "Chained"} {
		res := deleteByTitle(evilTitle)
		if res.FilesDeleted != 0 || res.Removed || len(res.Kept) != 1 {
			t.Fatalf("DELETE %s should have refused ServerData symlink, got %+v", evilTitle, res)
		}
		got, err := os.ReadFile(victimFile)
		if err != nil || string(got) != "CRITICAL-SERVER-DATA-FILE" {
			t.Fatalf("DELETE %s modified or removed ServerData file: err=%v body=%q", evilTitle, err, string(got))
		}
	}

	// Legitimate regular file and benign symlink still delete cleanly.
	if res := deleteByTitle("BenignReal"); res.FilesDeleted != 1 || !res.Removed {
		t.Fatalf("DELETE BenignReal = %+v, want deleted", res)
	}
	if _, err := os.Stat(benignRealMovie); err == nil {
		t.Error("BenignReal file was not deleted")
	}
	if res := deleteByTitle("BenignLink"); res.FilesDeleted != 1 || !res.Removed {
		t.Fatalf("DELETE BenignLink = %+v, want deleted", res)
	}
	if _, err := os.Lstat(benignLinkMovie); err == nil {
		t.Error("BenignLink symlink was not unlinked")
	}
	// The benign external target stays intact when unlinking a library symlink.
	if _, err := os.Stat(benignTarget); err != nil {
		t.Errorf("BenignLink target on external disk should remain intact: %v", err)
	}

	// 4. Root folder symlink swap: if the library root itself is replaced with a symlink to
	// s.dataDir, deleteFiles must refuse via foldersThere with 409 and leave s.dataDir intact.
	backupRoot := moviesRoot + "-bak"
	if err := os.Rename(moviesRoot, backupRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(s.dataDir, moviesRoot); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Remove(moviesRoot)
		_ = os.Rename(backupRoot, moviesRoot)
	})
	directIt := itemsByTitle["Direct"]
	if w := call(t, s, "DELETE", "/v1/admin/items/"+directIt.ID+"?confirm="+url.QueryEscape(directIt.Title), owner, nil, nil); w.Code != 409 {
		t.Fatalf("DELETE with root symlinked to dataDir answered %d: %s, want 409", w.Code, w.Body)
	}
	if got, err := os.ReadFile(victimFile); err != nil || string(got) != "CRITICAL-SERVER-DATA-FILE" {
		t.Fatalf("root symlink DELETE touched ServerData file: err=%v body=%q", err, string(got))
	}
}

func TestDeleteFilesSymlinkGraphProperty(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	root := filepath.Join(t.TempDir(), "lib")
	benignDir := t.TempDir()
	hopsDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Keep one sentinel file in root so foldersThere always sees a non-empty root.
	if err := os.WriteFile(filepath.Join(root, "keep.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(s.dataDir, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	secretTargets := []string{
		filepath.Join(s.dataDir, "reset-code.txt"),
		filepath.Join(s.dataDir, "nested", "secret.db"),
	}
	for i, p := range secretTargets {
		if err := os.WriteFile(p, []byte(fmt.Sprintf("KEEP-SECRET-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(secretTargets[0], filepath.Join(hopsDir, "probe")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}

	rng := rand.New(rand.NewPCG(20261212, 31415))
	req := newRequest("DELETE", "/v1/admin/items/itm_test", "", nil)
	for trial := range 40 {
		dirAttack := rng.IntN(2) == 0
		var target, tail string
		var targetFile string
		if dirAttack {
			if rng.IntN(2) == 0 {
				target, tail = s.dataDir, "reset-code.txt"
				targetFile = secretTargets[0]
			} else {
				target, tail = filepath.Join(s.dataDir, "nested"), "secret.db"
				targetFile = secretTargets[1]
			}
		} else {
			target = secretTargets[rng.IntN(len(secretTargets))]
			targetFile = target
		}
		tinfo, err := os.Stat(targetFile)
		if err != nil {
			t.Fatal(err)
		}

		// Build 1..4 hop chain mixing absolute and relative links.
		hops := 1 + rng.IntN(4)
		cur := target
		for h := hops - 1; h >= 1; h-- {
			hdir := hopsDir
			if rng.IntN(2) == 0 {
				hdir = benignDir
			}
			hp := filepath.Join(hdir, fmt.Sprintf("del_%d_%d", trial, h))
			val := cur
			if rng.IntN(2) == 0 {
				if rel, err := filepath.Rel(hdir, cur); err == nil {
					val = rel
				}
			}
			if err := os.Symlink(val, hp); err != nil {
				t.Fatal(err)
			}
			cur = hp
		}
		entryParent := root
		if rng.IntN(2) == 0 {
			entryParent = filepath.Join(root, "sub")
		}
		entry := filepath.Join(entryParent, fmt.Sprintf("attack_%d", trial))
		val := cur
		if rng.IntN(2) == 0 {
			if rel, err := filepath.Rel(entryParent, cur); err == nil {
				val = rel
			}
		}
		if err := os.Symlink(val, entry); err != nil {
			t.Fatal(err)
		}
		attackPath := entry
		if dirAttack {
			attackPath = filepath.Join(entry, tail)
		}

		del := db.Deletion{
			AllowDelete: true,
			Files: []db.DiskFile{{
				ID:         int64(trial + 1),
				Root:       root,
				Path:       attackPath,
				Size:       tinfo.Size(),
				ModifiedNS: tinfo.ModTime().UnixNano(),
			}},
		}
		res, err := s.deleteFiles(req, del)
		if err != nil {
			t.Fatalf("trial %d: deleteFiles errored unexpectedly: %v", trial, err)
		}
		if res.FilesDeleted != 0 || len(res.Kept) != 1 {
			t.Fatalf("trial %d: deleteFiles did not refuse ServerData path %s: %+v", trial, attackPath, res)
		}
		if _, err := os.Stat(targetFile); err != nil {
			t.Fatalf("trial %d: ServerData target %s was deleted!", trial, targetFile)
		}
	}
}
