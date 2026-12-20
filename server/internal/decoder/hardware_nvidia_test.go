package decoder

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const controlledNVIDIAInventory = "GPU-11111111-2222-3333-4444-555555555555, 00000000:01:00.0, 2, Controlled NVIDIA adapter, 570.12.3\n"

func TestNVIDIAInventoryKeepsUUIDIdentityAcrossIndexChanges(t *testing.T) {
	first := parseNVIDIADiscoveryWithVisible(controlledNVIDIAInventory, "", false)
	second := parseNVIDIADiscoveryWithVisible(strings.Replace(controlledNVIDIAInventory, ", 2,", ", 4,", 1), "", false)
	if len(first) != 1 || len(second) != 1 || first[0].ID != second[0].ID || first[0].DriverDeviceIndex != "2" || second[0].DriverDeviceIndex != "4" || first[0].PCIAddress != "0:01:00.0" ||
		first[0].DriverVersion != "570.12.3" {
		t.Fatal("observed UUID did not bind the index", first, second)
	}
	if len(first[0].Backends) != 1 || first[0].Backends[0] != BackendNVENC || first[0].Path != "2" || second[0].Path != "4" {
		t.Fatal("NVML discovery did not populate stable CUDA selector and NVENC backend", first, second)
	}
	raw, err := json.Marshal(first[0])
	if err != nil || strings.Contains(string(raw), "GPU-111") || strings.Contains(string(raw), "available") || strings.Contains(string(raw), "sessionLimit") ||
		strings.Contains(string(raw), "backends") ||
		strings.Contains(string(raw), "pciAddress") {
		t.Fatal("reporter invented codec/session facts or leaked private selector details", string(raw), err)
	}
}

func TestNVIDIAInventoryRespectsCUDAVisibleDevices(t *testing.T) {
	dual := "GPU-11111111-2222-3333-4444-555555555555, 00000000:01:00.0, 0, RTX 4070, 570.12.3\n" +
		"GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee, 00000000:02:00.0, 1, RTX 4090, 570.12.3\n"

	reordered := parseNVIDIADiscoveryWithVisible(dual, "1,0", true)
	if len(reordered) != 2 || reordered[0].Path != "1" || reordered[1].Path != "0" ||
		len(reordered[0].Backends) != 1 || len(reordered[1].Backends) != 1 {
		t.Fatalf("reordered CUDA_VISIBLE_DEVICES: %+v", reordered)
	}

	byUUID := parseNVIDIADiscoveryWithVisible(dual, "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", true)
	if len(byUUID) != 2 || byUUID[0].Path != "" || len(byUUID[0].Backends) != 0 ||
		byUUID[1].Path != "0" || len(byUUID[1].Backends) != 1 || byUUID[1].Backends[0] != BackendNVENC {
		t.Fatalf("UUID CUDA_VISIBLE_DEVICES: %+v", byUUID)
	}

	hidden := parseNVIDIADiscoveryWithVisible(dual, "none", true)
	if len(hidden) != 2 || hidden[0].Path != "" || len(hidden[0].Backends) != 0 || hidden[1].Path != "" || len(hidden[1].Backends) != 0 {
		t.Fatalf("hidden CUDA_VISIBLE_DEVICES: %+v", hidden)
	}
}

func TestNVIDIAReporterKeepsFixedArgumentsAndPrivateEnvironment(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("controlled POSIX reporter fixture")
	}
	t.Setenv("PORTICO_TEST_GPU_SECRET", "controlled-private-value")
	path := filepath.Join(t.TempDir(), "nvidia-smi")
	script := "#!/bin/sh\nset -eu\n" +
		"test \"$#\" = 2\ntest \"$1\" = '--query-gpu=uuid,pci.bus_id,index,name,driver_version'\n" +
		"test \"$2\" = '--format=csv,noheader,nounits'\ntest -z \"${PORTICO_TEST_GPU_SECRET:-}\"\n" +
		"printf '%s' '" + controlledNVIDIAInventory + "'\n"
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	raw, err := runNVIDIADiscovery(context.Background(), path)
	if err != nil || raw != controlledNVIDIAInventory {
		t.Fatal("fixed reporter contract or environment guard failed", err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexec sleep 60\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	result := make(chan error, 1)
	go func() { _, err := runNVIDIADiscovery(ctx, path); result <- err }()
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("reporter did not honor caller cancellation")
		}
	// cmd.Run surfaces a killed-process error, not ctx.Err(). This guard
	// must stay below the reporter's independent five-second safety bound,
	// otherwise ignoring caller cancellation would still pass this test.
	case <-time.After(4 * time.Second):
		t.Fatal("reporter did not return after caller cancellation")
	}
}

func TestNVIDIAInventoryRefusesMalformedAndAmbiguousSnapshots(t *testing.T) {
	for _, raw := range []string{
		strings.Replace(controlledNVIDIAInventory, "GPU-11111111-2222-3333-4444-555555555555", "guessed-gpu", 1),
		strings.Replace(controlledNVIDIAInventory, "00000000:01:00.0", "unknown", 1),
		strings.Replace(controlledNVIDIAInventory, ", 2,", ", 999,", 1),
		strings.Replace(controlledNVIDIAInventory, "570.12.3", "Not Supported", 1),
		controlledNVIDIAInventory + controlledNVIDIAInventory,
		controlledNVIDIAInventory + strings.Replace(controlledNVIDIAInventory, "GPU-11111111", "GPU-aaaaaaaa", 1),
		"unexpected,field,count\n",
		strings.Repeat("x", (1<<20)+1),
	} {
		if got := parseNVIDIADiscovery(raw); len(got) != 0 {
			t.Fatal("ambiguous/malformed system report became a device", got)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got := discoverNVIDIADevices(ctx); len(got) != 0 {
		t.Fatal("cancelled discovery produced devices", got)
	}
}
