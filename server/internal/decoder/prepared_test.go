package decoder

import (
	"strings"
	"testing"
)

func TestPreparedRecipesUseBoundedFullMediaCommands(t *testing.T) {
	for _, r := range []PreparedRecipe{{Width: 1280, Height: 720, VideoKbps: 4000, AudioKbps: 192}, {Width: 1920, Height: 1080, VideoKbps: 8000, AudioKbps: 192}, {AudioOnly: true, AudioKbps: 192}} {
		args, e := preparedArgs("http://127.0.0.1:1/opaque", r, false)
		if e != nil {
			t.Fatal(e)
		}
		s := strings.Join(args, " ")
		for _, required := range []string{"-max_error_rate 0.05", "-nostdin", "-map 0:a", "-sn -dn", "-c:a aac", "-ac 2", "-f mp4 pipe:1"} {
			if !strings.Contains(s, required) {
				t.Fatal("missing fixed argument", required, s)
			}
		}
		for _, forbidden := range []string{"-ss ", "-t ", "-to ", "concat:", "/source/"} {
			if strings.Contains(s, forbidden) {
				t.Fatal("not a fixed full-media recipe", s)
			}
		}
	}
	if _, e := preparedArgs("input", PreparedRecipe{Width: 4000, Height: 4000, VideoKbps: 99000, AudioKbps: 192}, false); e == nil {
		t.Fatal("arbitrary profile accepted")
	}
	args, e := preparedArgs("input", PreparedRecipe{}, true)
	if e != nil || !strings.Contains(strings.Join(args, " "), "-map 0:v? -map 0:a? -sn -dn -f null -") {
		t.Fatal("validator does not consume complete output", args, e)
	}
}

func TestPreparedChapterPolicyIsExplicitAndVersioned(t *testing.T) {
	legacy := PreparedRecipe{AudioOnly: true, AudioKbps: 192}
	args, err := preparedArgs("input", legacy, false)
	if err != nil || strings.Contains(strings.Join(args, " "), "-map_chapters") {
		t.Fatal("changed legacy recipe", args, err)
	}
	legacy.DropChapters = true
	args, err = preparedArgs("input", legacy, false)
	if err != nil || !strings.Contains(strings.Join(args, " "), "-map_chapters -1") {
		t.Fatal("new recipe copied unremapped chapter data", args, err)
	}
}

func TestPreparedFragmentBoundPreservesLegacyBytes(t *testing.T) {
	for _, audio := range []bool{false, true} {
		r := PreparedRecipe{AudioOnly: audio, DropChapters: true, AudioKbps: 192, Width: 1280, Height: 720, VideoKbps: 4000}
		old, err := preparedArgs("input", r, false)
		if err != nil || strings.Contains(strings.Join(old, " "), "-frag_duration") {
			t.Fatal("legacy fragmentation changed", old, err)
		}
		r.BoundedFragments = true
		current, err := preparedArgs("input", r, false)
		if err != nil || !strings.Contains(strings.Join(current, " "), "-frag_duration 1000000") {
			t.Fatal("streaming fragments not bounded", current, err)
		}
		if !strings.Contains(strings.Join(current, " "), "-map_chapters -1") {
			t.Fatal("new recipe restored unmapped chapters")
		}
	}
}

// Each source range is tone-mapped from its own transfer: an HLG picture read as PQ loses
// its highlights, for good in a downloaded copy.
func TestCopiesAndPreviewsAreToneMappedFromTheirOwnRange(t *testing.T) {
	for source, transfer := range map[string]string{"hdr10": "tin=smpte2084", "hlg": "tin=arib-std-b67"} {
		args, err := preparedArgs("input", PreparedRecipe{Width: 1280, Height: 720, VideoKbps: 4000, AudioKbps: 192, Source: PreparedSource{DynamicRange: source}}, false)
		if err != nil || !strings.Contains(strings.Join(args, " "), transfer) {
			t.Errorf("%s copy: %v %v", source, args, err)
		}
		tone, _, err := analysisPreviewTone(PreviewVideoFacts{DynamicRange: source}, true)
		if err != nil || !strings.Contains(tone, transfer) {
			t.Errorf("%s preview: %q %v", source, tone, err)
		}
	}
	tone, _, err := analysisPreviewTone(PreviewVideoFacts{DynamicRange: "dolby_vision", DolbyVisionProfile: 8, DolbyVisionCompatibility: 4}, true)
	if err != nil || !strings.Contains(tone, "tin=arib-std-b67") {
		t.Errorf("Dolby Vision over HLG: %q %v", tone, err)
	}
}
