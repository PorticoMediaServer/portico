package subtitleoffer

import "testing"

func TestHearingImpairedTitleVariants(t *testing.T) {
	positive := []string{
		"English SDH",
		"English (CC)",
		"English [CC]",
		"English CC",
		"English (HI)",
		"English [HI]",
		"English HoH",
		"English (HoH)",
		"Closed Captions",
		"Hearing Impaired",
	}
	for _, s := range positive {
		if !HearingImpairedTitle(s) {
			t.Errorf("HearingImpairedTitle(%q) = false, want true", s)
		}
	}
	negative := []string{
		"English",
		"Hindi",
		"Hi-Res Audio Commentary",
		"Soccer Match",
		"Accountant",
		"Forced",
	}
	for _, s := range negative {
		if HearingImpairedTitle(s) {
			t.Errorf("HearingImpairedTitle(%q) = true, want false", s)
		}
	}
}
