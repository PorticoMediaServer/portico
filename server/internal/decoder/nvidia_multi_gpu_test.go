package decoder

import (
	"context"
	"os/exec"
	"strings"
	"testing"
)

func TestNVIDIAMultiGPUCUDAIndexMapping(t *testing.T) {
	if !backendSpecs[BackendNVENC].supported() {
		t.Skip("NVENC requires Linux or Windows")
	}
	clearDeviceCircuit(BackendNVENC, "1")
	t.Cleanup(func() { clearDeviceCircuit(BackendNVENC, "1") })

	gpu1 := HardwareDevice{
		ID:                "nvidia-gpu1",
		Name:              "NVIDIA GPU 1",
		Vendor:            "0x10de",
		Driver:            "nvidia",
		DriverVersion:     "560.35.03",
		DriverDeviceIndex: "1",
		Backends:          []HardwareBackend{BackendNVENC},
	}
	var sawCUDA1 bool
	d := HardwareDetector{
		Devices: func(context.Context) []HardwareDevice { return []HardwareDevice{gpu1} },
		Run: func(_ context.Context, cmd *exec.Cmd) error {
			for _, arg := range confinedArguments(t, cmd) {
				if arg == "cuda=hw:1" {
					sawCUDA1 = true
				}
			}
			return nil
		},
	}
	probe, err := d.SelectDevice(context.Background(), fakeFFmpeg(t), gpu1.ID)
	if err != nil || !probe.Available || probe.Device != "1" || !sawCUDA1 {
		t.Fatalf("expected multi-GPU NVIDIA selection to probe cuda=hw:1, got probe=%+v sawCUDA1=%v err=%v", probe, sawCUDA1, err)
	}

	graph, err := BuildConversion(ConversionRequest{
		ConvertVideo:     true,
		SourceVideoCodec: "h264",
		SourceBitDepth:   8,
		Probe:            HardwareProbe{Backend: BackendNVENC, Available: true, Device: "1", ScaleFilters: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if argValue(graph.Input, "-init_hw_device") != "cuda=hw:1" {
		t.Fatalf("expected -init_hw_device cuda=hw:1, got %v", graph.Input)
	}
	if !strings.Contains(argValue(graph.Video, "-vf"), "hwupload_cuda=device=1") || argValue(graph.Video, "-gpu") != "1" {
		t.Fatalf("expected hwupload_cuda=device=1 and -gpu 1, got %v", graph.Video)
	}
}
