package streaming

import (
	"encoding/json"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

// An 8-bit 4K film that has to be converted, for every declared device: when a chip
// encodes H.264 in hardware (and HEVC/AV1 only in software), live transcoding chooses the
// hardware H.264 encoder for every device that accepts H.264 instead of falling back to
// slow software HEVC/AV1 encoding.
func TestAChipThatOnlyMakesH264PrefersHardwareOverSoftwareHEVC(t *testing.T) {
	facts := &decoder.ToolchainFacts{Identity: "unit-selected-device",
		Encoders: map[string]bool{"libx264": true, "libx265": true, "libaom-av1": true, "aac": true, "ac3": true, "eac3": true, "flac": true, "libopus": true},
		Decoders: map[string]bool{"h264": true, "hevc": true, "av1": true, "vp9": true, "vc1": true, "truehd": true, "aac": true},
		Filters:  map[string]bool{"zscale": true, "tonemap": true}}
	probe := decoder.HardwareProbe{Available: true, Identity: facts.Identity, Device: "unit-device",
		OutputEncoders: map[string]bool{"h264:8": true}, OutputQuality: map[string]bool{"h264:8": true}}
	found := false
	for _, b := range decoder.HardwareBackends {
		probe.Backend = b
		if outputs := decoder.AvailableConversionOutputsForHardware(facts, probe); len(outputs.Video) > 0 && outputs.Video[0].Hardware {
			found = true
			break
		}
	}
	if !found {
		t.Skip("no compiled hardware backend on this platform")
	}
	aac := SourceAudio{Index: 1, Codec: "aac", Channels: 2, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}}
	uhd8 := mediafacts.StreamDetail{Profile: "Advanced", Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 8, DynamicRange: mediafacts.RangeSDR}
	source := videoSource("mkv", "vc1", uhd8, aac)
	target := QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true}
	documents := plannerDocuments(t)
	for _, name := range profileNames(t) {
		var d CapabilityDocument
		if err := json.Unmarshal(profileDocument(t, name), &d); err != nil {
			t.Fatal(err)
		}
		documents["profile "+name] = d
		if d.Engines.MPV != nil {
			d.EngineSetting = EngineSettingMPV
			documents["profile "+name+" (mpv)"] = d
		}
	}
	for name, doc := range documents {
		docCopy := doc
		p, err := planDelivery(DeliveryInput{Source: source, Device: &docCopy, Server: facts, Hardware: probe, Policy: openPolicy(),
			Target: target, Config: DefaultDeliveryConfiguration(), TranscodingEnabled: true, FMP4Output: true})
		if err != nil || p.VideoAction != "convert" {
			continue
		}
		if p.OutputVideoCodec != "h264" || p.HardwareBackend == string(decoder.BackendSoftware) || p.HardwareBackend == "" {
			t.Errorf("%s: expected hardware h264 over software %s, got codec=%s backend=%s", name, p.OutputVideoCodec, p.OutputVideoCodec, p.HardwareBackend)
		}
	}
}
