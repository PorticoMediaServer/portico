package streaming

import (
	"slices"
	"strconv"
	"strings"
	"testing"
)

// A player opens a playlist where its start tag says, before any seek of its own. For a
// resumed title that has to be the slot the converter was started at: a tag naming zero
// moves the converter back to the opening and makes the resume wait for another run.
func TestResumedStreamOpensWhereItsConverterStarted(t *testing.T) {
	rig := newMediaRig(t)
	film := rig.generate("two-sounds.avi", 60, "-map", "0:v", "-map", "1:a", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "5", "-c:a", "mp3")
	runs := rig.countRuns()
	stream, plan := rig.start("resumed", film, 44500, nil)
	defer rig.streams.Stop("resumed")
	if plan.VideoAction != "convert" || len(plan.Renditions) != 2 {
		t.Fatalf("this test needs a converted picture with two sounds: %+v", plan)
	}
	rig.ready("resumed")
	lists := rig.playlists(stream.Grant)
	if len(lists) != 3 {
		t.Fatalf("published %d playlists, want the picture and two sounds", len(lists))
	}
	for _, list := range lists {
		opening := startSlot(t, string(rig.fetch(stream.Grant, list.name)))
		if opening != 7 {
			t.Fatalf("%s opens at slot %d, want 7", list.name, opening)
		}
		if list.name == "video.m3u8" {
			rig.fetch(stream.Grant, list.segments[opening])
		}
	}
	if n := runs.Load(); n != 1 {
		t.Fatalf("opening a resumed stream ran the picture's converter %d times, want once", n)
	}
}

// startSlot is the segment a media playlist's start tag falls in.
func startSlot(t *testing.T, manifest string) int {
	t.Helper()
	_, rest, found := strings.Cut(manifest, "#EXT-X-START:TIME-OFFSET=")
	value, _, precise := strings.Cut(rest, ",PRECISE=YES\n")
	offset, err := strconv.ParseFloat(value, 64)
	if !found || !precise || err != nil {
		t.Fatalf("no exact start position in %s", manifest)
	}
	end, slot := 0.0, 0
	for _, line := range strings.Split(manifest, "\n") {
		length, ok := strings.CutPrefix(line, "#EXTINF:")
		if !ok {
			continue
		}
		seconds, err := strconv.ParseFloat(strings.TrimSuffix(length, ","), 64)
		if err != nil {
			t.Fatal(err)
		}
		if end += seconds; offset < end {
			return slot
		}
		slot++
	}
	t.Fatalf("the start position %v is past the end of the playlist", offset)
	return 0
}

func TestManifestStartPosition(t *testing.T) {
	copied := &copyTimeline{Boundaries: []float64{0, 10, 20, 30}}
	for name, manifest := range map[string][]byte{
		"grid": hlsTimelineManifest(30), "copied": copyTimelineManifest(copied), "fragmented": fragmentedManifest(hlsTimelineManifest(30)),
	} {
		for _, tc := range []struct {
			position float64
			want     string
		}{{0, "0"}, {12.345, "12.345"}, {30, "0"}, {45, "0"}, {-1, "0"}} {
			got := manifestStartingAt(slices.Clone(manifest), tc.position, 30)
			if tag := "#EXT-X-START:TIME-OFFSET=" + tc.want + ",PRECISE=YES\n"; strings.Count(string(got), "#EXT-X-START:") != 1 || !strings.Contains(string(got), tag) {
				t.Errorf("%s at %v: want %q in %s", name, tc.position, tag, got)
			}
			if _, err := sourceOriginManifest(got, true); err != nil {
				t.Errorf("%s at %v is refused when served: %v", name, tc.position, err)
			}
		}
	}
	foreign := strings.Replace(string(hlsTimelineManifest(30)), "TIME-OFFSET=0,", "TIME-OFFSET=-18,", 1)
	if _, err := sourceOriginManifest([]byte(foreign), true); err == nil {
		t.Error("a start position counted back from the end was served")
	}
}
