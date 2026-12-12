package settings

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestGeneralUpdateAddressRejectsForbiddenAndPrivateTargets(t *testing.T) {
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	st, _, err := Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}

	rejected := []string{
		"http://127.0.0.1:32500/releases",
		"http://localhost:8080/releases",
		"http://sub.localhost/releases",
		"http://[::1]:8080/releases",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.5/releases.json",
		"http://172.16.1.2/releases.json",
		"http://192.168.1.50/releases.json",
		"http://100.64.0.1/releases.json",
		"http://[fc00::1]/releases.json",
		"https://[fe80::1%25eth0]/releases.json",
		"https://[2001:db8::1%25eth0]/releases.json",
		"https://user:pass@updates.example.com/latest.json",
		"https://updates.example.com/latest.json#frag",
		"ftp://updates.example.com/latest.json",
	}
	for _, addr := range rejected {
		body, _ := json.Marshal(map[string]string{
			"name":          "Portico",
			"updateCheck":   UpdatesOwnAddress,
			"updateAddress": addr,
		})
		if _, err := st.Write(ctx, 0, "general", body, -1, time.Now()); err == nil {
			t.Errorf("expected UpdateAddress %q to be rejected", addr)
		}
	}

	valid, _ := json.Marshal(map[string]string{
		"name":          "Portico",
		"updateCheck":   UpdatesOwnAddress,
		"updateAddress": "https://updates.example.com/portico/latest.json",
	})
	if _, err := st.Write(ctx, 0, "general", valid, -1, time.Now()); err != nil {
		t.Fatalf("valid public UpdateAddress was rejected: %v", err)
	}
}
