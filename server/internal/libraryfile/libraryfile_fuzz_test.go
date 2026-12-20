package libraryfile

import (
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pathOverlaps(a, b string) bool {
	rel, err := filepath.Rel(b, a)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

func assertNotInDataDir(t testing.TB, label, resolved, canonData string, dirMode bool) {
	t.Helper()
	if !filepath.IsAbs(resolved) {
		t.Fatalf("%s returned non-absolute path %q", label, resolved)
	}
	check := resolved
	if eval, err := filepath.EvalSymlinks(resolved); err == nil {
		check = eval
	}
	if pathOverlaps(check, canonData) {
		t.Fatalf("SECURITY VIOLATION: %s resolved inside ServerData: %q (ServerData=%q)",
			label, check, canonData)
	}
	if dirMode && pathOverlaps(canonData, check) {
		t.Fatalf("SECURITY VIOLATION: %s directory encloses ServerData: %q (ServerData=%q)",
			label, check, canonData)
	}
}

func FuzzResolvePath(f *testing.F) {
	base := f.TempDir()
	library := filepath.Join(base, "library")
	data := filepath.Join(base, "server-data")
	benign := filepath.Join(base, "benign")
	for _, dir := range []string{
		filepath.Join(library, "Café", "日本語"),
		filepath.Join(data, "keys", "секрет"),
		filepath.Join(benign, "Café"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			f.Fatal(err)
		}
	}

	secrets := []string{
		filepath.Join(data, "main.db"),
		filepath.Join(data, "reset-code.txt"),
		filepath.Join(data, "keys", "token.pem"),
		filepath.Join(data, "keys", "секрет", "café.key"),
	}
	secretInfos := make([]os.FileInfo, 0, len(secrets))
	for i, p := range secrets {
		if err := os.WriteFile(p, []byte(fmt.Sprintf("SECRET-%d", i)), 0o600); err != nil {
			f.Fatal(err)
		}
		info, err := os.Stat(p)
		if err != nil {
			f.Fatal(err)
		}
		secretInfos = append(secretInfos, info)
	}

	benignFile := filepath.Join(benign, "Café", "clip.mkv")
	libFile := filepath.Join(library, "Café", "日本語", "movie.mkv")
	for p, body := range map[string]string{
		benignFile: "BENIGN-MEDIA",
		libFile:    "LIBRARY-MEDIA",
	} {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			f.Fatal(err)
		}
	}

	// Set up symlink traps (direct, chained, relative, unicode, directory, dangling, loop).
	dataAlias := filepath.Join(base, "data-alias")
	if err := os.Symlink(data, dataAlias); err == nil {
		hop := filepath.Join(benign, "hop-to-data")
		_ = os.Symlink(filepath.Join(data, "main.db"), hop)
		_ = os.Symlink(hop, filepath.Join(library, "chained.mkv"))
		_ = os.Symlink(filepath.Join("..", "..", "..", "server-data", "reset-code.txt"),
			filepath.Join(library, "Café", "日本語", "rel-secret.mkv"))
		_ = os.Symlink(data, filepath.Join(library, "dir-data"))
		_ = os.Symlink(base, filepath.Join(library, "dir-enclosing"))
		_ = os.Symlink(filepath.Join(data, "keys", "секрет"),
			filepath.Join(library, "Café", "unicode-secret-dir"))
		_ = os.Symlink(filepath.Join(data, "not-yet-created.db"),
			filepath.Join(library, "dangling-secret.mkv"))
		_ = os.Symlink(benignFile, filepath.Join(library, "good-link.mkv"))
		// Symlink cycle inside library.
		_ = os.Symlink(filepath.Join(library, "loop-b"), filepath.Join(library, "loop-a"))
		_ = os.Symlink(filepath.Join(library, "loop-a"), filepath.Join(library, "loop-b"))
	}

	canonData, err := filepath.EvalSymlinks(data)
	if err != nil {
		f.Fatal(err)
	}

	prevServerData := ServerData
	ServerData = dataAlias // configure ServerData via symlink to verify canonicalization
	f.Cleanup(func() { ServerData = prevServerData })

	seeds := []string{
		"Café/日本語/movie.mkv",
		"good-link.mkv",
		"chained.mkv",
		"Café/日本語/rel-secret.mkv",
		"dir-data/main.db",
		"dir-data/keys/секрет/café.key",
		"Café/unicode-secret-dir/café.key",
		"dir-enclosing",
		"dir-enclosing/server-data/main.db",
		"dangling-secret.mkv",
		"loop-a",
		"../server-data/main.db",
		"Café/../../server-data/reset-code.txt",
		"../data-alias/main.db",
		".",
		"..",
		"",
		"movie\x00.mkv",
		filepath.Join(data, "main.db"),
		filepath.Join(dataAlias, "reset-code.txt"),
	}
	for i, s := range seeds {
		f.Add(s, uint8(i%4))
	}

	folders := []string{library}

	f.Fuzz(func(t *testing.T, raw string, mode uint8) {
		if len(raw) > 4096 {
			raw = raw[:4096]
		}
		var cand string
		switch mode % 4 {
		case 0:
			cand = filepath.Join(library, raw)
		case 1:
			cand = library + string(filepath.Separator) + raw
		case 2:
			cand = raw
		case 3:
			cand = filepath.Join(library, "Café", raw)
		}

		if real, err := Resolve(cand, folders); err == nil {
			assertNotInDataDir(t, "Resolve", real, canonData, false)
		}
		if real, err := ResolveWith(cand, folders, data, dataAlias); err == nil {
			assertNotInDataDir(t, "ResolveWith", real, canonData, false)
		}
		if real, err := ResolveReadPath(cand, false); err == nil {
			assertNotInDataDir(t, "ResolveReadPath(file)", real, canonData, false)
		}
		if real, err := ResolveReadPath(cand, true); err == nil {
			assertNotInDataDir(t, "ResolveReadPath(dir)", real, canonData, true)
		}

		checkOpened := func(label string, file *os.File) {
			defer file.Close()
			fi, err := file.Stat()
			if err != nil {
				return
			}
			for _, sec := range secretInfos {
				if os.SameFile(fi, sec) {
					t.Fatalf("SECURITY VIOLATION: %s opened ServerData file for input %q", label, cand)
				}
			}
		}
		if file, err := Open(cand, folders); err == nil {
			checkOpened("Open", file)
		}
		if file, err := OpenReadPath(cand, data); err == nil {
			checkOpened("OpenReadPath", file)
		}
		if entry, _, err := ResolveDelete(cand, folders, data); err == nil {
			assertNotInDataDir(t, "ResolveDelete(parent)", filepath.Dir(entry), canonData, false)
			if target, terr := filepath.EvalSymlinks(entry); terr == nil {
				assertNotInDataDir(t, "ResolveDelete(target)", target, canonData, false)
			}
		}

		// Ensure IsPrivate / IsPrivateDir never panic on arbitrary strings.
		_ = IsPrivate(cand, data)
		_ = IsPrivateDir(cand, data)
	})
}

func TestSymlinkUnicodeAndCyclicGraphProperty(t *testing.T) {
	base := t.TempDir()
	library := filepath.Join(base, "library")
	data := filepath.Join(base, "ServerData")
	benign := filepath.Join(base, "media-pool")
	hopsDir := filepath.Join(base, "hops")

	unicodeDirs := []string{"Café", "Cafe\u0301", "映画", "папка"}
	for _, dir := range []string{
		library,
		filepath.Join(data, "nested", "Café"),
		filepath.Join(benign, "映画"),
		hopsDir,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, ud := range unicodeDirs {
		if err := os.MkdirAll(filepath.Join(library, ud), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	probe := filepath.Join(hopsDir, "probe")
	if err := os.Symlink(benign, probe); err != nil {
		t.Skip("symlinks unavailable:", err)
	}

	// Alias ServerData via a symlink to test canonicalization of ServerData itself.
	dataAlias := filepath.Join(base, "data-symlink-alias")
	if err := os.Symlink(data, dataAlias); err != nil {
		t.Fatal(err)
	}

	secretFiles := []string{
		filepath.Join(data, "main.db"),
		filepath.Join(data, "nested", "Café", "secret.key"),
		filepath.Join(data, "nested", "token.txt"),
	}
	for i, p := range secretFiles {
		if err := os.WriteFile(p, []byte(fmt.Sprintf("TOP-SECRET-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	benignFiles := []string{
		filepath.Join(benign, "film.mkv"),
		filepath.Join(benign, "映画", "anime.mkv"),
	}
	for i, p := range benignFiles {
		if err := os.WriteFile(p, []byte(fmt.Sprintf("BENIGN-STREAM-%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	canonData, err := filepath.EvalSymlinks(data)
	if err != nil {
		t.Fatal(err)
	}

	prev := ServerData
	ServerData = dataAlias
	t.Cleanup(func() { ServerData = prev })

	rng := rand.New(rand.NewPCG(0x5731144, 0xc0ffee))
	for trial := range 100 {
		// Modes: 0=secret file, 1=secret dir+tail, 2=dangling secret, 3=enclosing dir, 4=cycle, 5=benign
		kind := trial % 6
		var target, tail string
		dirMode := false
		expectAllow := false

		switch kind {
		case 0:
			target = secretFiles[rng.IntN(len(secretFiles))]
		case 1:
			if rng.IntN(2) == 0 {
				target, tail = data, "main.db"
			} else {
				target, tail = filepath.Join(data, "nested", "Café"), "secret.key"
			}
		case 2:
			// Dangling symlink targeting a not-yet-created file inside ServerData.
			target = filepath.Join(data, fmt.Sprintf("future-%d.db", trial))
		case 3:
			// Symlink to base directory enclosing ServerData.
			target = base
			dirMode = true
		case 4:
			// Symlink cycle.
			a := filepath.Join(hopsDir, fmt.Sprintf("cyc_%d_a", trial))
			b := filepath.Join(hopsDir, fmt.Sprintf("cyc_%d_b", trial))
			if err := os.Symlink(b, a); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(a, b); err != nil {
				t.Fatal(err)
			}
			target = a
		case 5:
			expectAllow = true
			if rng.IntN(2) == 0 {
				target = benignFiles[rng.IntN(len(benignFiles))]
			} else {
				target, tail = filepath.Join(benign, "映画"), "anime.mkv"
			}
		}

		// Build 1..6 hops mixing unicode dirs, relative paths with ../, and absolute paths.
		hops := 1 + rng.IntN(6)
		cur := target
		for h := hops - 1; h >= 1; h-- {
			var hopDir string
			if rng.IntN(2) == 0 {
				hopDir = filepath.Join(library, unicodeDirs[rng.IntN(len(unicodeDirs))])
			} else {
				hopDir = hopsDir
			}
			hopName := fmt.Sprintf("h_%d_%d_%s", trial, h, unicodeDirs[rng.IntN(len(unicodeDirs))])
			hopPath := filepath.Join(hopDir, hopName)
			linkVal := cur
			if rng.IntN(2) == 0 {
				if rel, err := filepath.Rel(hopDir, cur); err == nil {
					linkVal = rel
				}
			}
			if err := os.Symlink(linkVal, hopPath); err != nil {
				t.Fatal(err)
			}
			cur = hopPath
		}

		entryDir := filepath.Join(library, unicodeDirs[rng.IntN(len(unicodeDirs))])
		entry := filepath.Join(entryDir, fmt.Sprintf("entry_%d", trial))
		linkVal := cur
		if rng.IntN(2) == 0 {
			if rel, err := filepath.Rel(entryDir, cur); err == nil {
				linkVal = rel
			}
		}
		if err := os.Symlink(linkVal, entry); err != nil {
			t.Fatal(err)
		}

		cand := entry
		if tail != "" {
			cand = filepath.Join(entry, tail)
		}
		// Occasionally add redundant /./ or /sub/../ segments inside the library path.
		if rng.IntN(3) == 0 && !dirMode {
			dir, baseName := filepath.Split(cand)
			cand = filepath.Join(dir, ".", baseName)
		}

		if !expectAllow {
			if dirMode {
				if real, err := ResolveReadPath(cand, true); !errors.Is(err, ErrOutside) {
					t.Fatalf("trial %d enclosing dir resolved (%q, %v), want ErrOutside", trial, real, err)
				}
				continue
			}
			if real, err := Resolve(cand, []string{library}); !errors.Is(err, ErrOutside) {
				t.Fatalf("trial %d (kind=%d) Resolve(%q) = (%q, %v), want ErrOutside", trial, kind, cand, real, err)
			}
			if real, err := ResolveReadPath(cand, false); !errors.Is(err, ErrOutside) {
				t.Fatalf("trial %d (kind=%d) ResolveReadPath(%q) = (%q, %v), want ErrOutside", trial, kind, cand, real, err)
			}
			if f, err := Open(cand, []string{library}); !errors.Is(err, ErrOutside) {
				if f != nil {
					f.Close()
				}
				t.Fatalf("trial %d (kind=%d) Open(%q) = %v, want ErrOutside", trial, kind, cand, err)
			}
			if _, _, err := ResolveDelete(cand, []string{library}); !errors.Is(err, ErrOutside) {
				t.Fatalf("trial %d (kind=%d) ResolveDelete(%q) = %v, want ErrOutside", trial, kind, cand, err)
			}
		} else {
			real, err := Resolve(cand, []string{library})
			if err != nil {
				t.Fatalf("trial %d benign Resolve(%q) failed: %v", trial, cand, err)
			}
			assertNotInDataDir(t, "benign Resolve", real, canonData, false)

			f, err := Open(cand, []string{library})
			if err != nil {
				t.Fatalf("trial %d benign Open(%q) failed: %v", trial, cand, err)
			}
			raw, _ := io.ReadAll(f)
			f.Close()
			if !strings.HasPrefix(string(raw), "BENIGN-STREAM-") {
				t.Fatalf("trial %d benign Open(%q) read unexpected bytes %q", trial, cand, string(raw))
			}
			if _, _, err := ResolveDelete(cand, []string{library}); err != nil {
				t.Fatalf("trial %d benign ResolveDelete(%q) failed: %v", trial, cand, err)
			}
		}
	}
}
