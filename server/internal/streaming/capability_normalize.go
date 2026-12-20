package streaming

import (
	"sort"
	"strings"
)

// NoteCapabilityEnumDropped prefixes normalization notes recorded when a
// published capability document carries an unknown enum value that the server
// drops instead of refusing the whole document.
const NoteCapabilityEnumDropped = "capability_unknown_enum_dropped"

var chromaSubsamplingDomain = map[string]bool{
	"4:2:0": true,
	"4:2:2": true,
	"4:4:4": true,
	"4:0:0": true,
}

var knownTransports = map[string]bool{
	TransportDirect:  true,
	TransportHLSTS:   true,
	TransportHLSFMP4: true,
}

func addNormalizationNote(notes *[]string, field string) {
	if notes == nil {
		return
	}
	note := NoteCapabilityEnumDropped + ":" + field
	if !containsString(*notes, note) {
		*notes = append(*notes, note)
	}
}

// filterKnownEnums normalizes and filters enum slices, dropping unknown
// printable enum values gracefully while preserving length-limit and control-
// character validation failures for validate().
func filterKnownEnums(values []string, maxLen int, allowed map[string]bool, field string, notes *[]string) []string {
	if len(values) == 0 {
		return []string{}
	}
	if len(values) > maxLen {
		return values
	}
	out := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, raw := range values {
		v := strings.ToLower(strings.TrimSpace(raw))
		if v == "" || !profileText(v, 32) {
			// Keep malformed empty/control-character values so validate() refuses them.
			out = append(out, v)
			continue
		}
		if !allowed[v] {
			addNormalizationNote(notes, field)
			continue
		}
		if !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	sort.Strings(out)
	return out
}

// filterOptionalEnums behaves like filterKnownEnums, returning nil when the
// input slice was empty or all entries were dropped (matching omitempty fields).
func filterOptionalEnums(values []string, maxLen int, allowed map[string]bool, field string, notes *[]string) []string {
	if len(values) == 0 {
		return nil
	}
	filtered := filterKnownEnums(values, maxLen, allowed, field, notes)
	if len(filtered) == 0 {
		return nil
	}
	return filtered
}

func filterTransports(transports []ClientTransport, notes *[]string) []ClientTransport {
	if len(transports) == 0 {
		return []ClientTransport{}
	}
	if len(transports) > 16 {
		return transports
	}
	out := make([]ClientTransport, 0, len(transports))
	for _, t := range transports {
		name := strings.ToLower(strings.TrimSpace(t.Transport))
		if name == "" || !profileText(name, 32) {
			t.Transport = name
			out = append(out, t)
			continue
		}
		if !knownTransports[name] {
			addNormalizationNote(notes, "transports")
			continue
		}
		t.Transport = name
		out = append(out, t)
	}
	return out
}

// applyDeclaredDefaults populates conservative hardware ceilings for omitted
// fields on declared-evidence native engines and clamps implausible hardware
// claims (such as 10-bit H.264 on non-mpv declared profiles).
func applyDeclaredDefaults(e *EngineCapabilities, engineName string) {
	if e.Evidence != EvidenceDeclared || engineName == EngineMPV {
		return
	}
	for i := range e.Video {
		v := &e.Video[i]
		if v.Evidence != "" && v.Evidence != EvidenceDeclared {
			continue
		}
		switch v.Codec {
		case "h264":
			if len(v.Profiles) == 0 {
				v.Profiles = []string{"baseline", "constrained_baseline", "high", "main"}
			}
			if v.MaxLevel == 0 {
				if v.MaxWidth >= 3840 || v.MaxHeight >= 2160 {
					v.MaxLevel = 51
				} else {
					v.MaxLevel = 42
				}
			}
			if len(v.ChromaSubsampling) == 0 {
				v.ChromaSubsampling = []string{"4:2:0"}
			}
			if len(v.BitDepths) == 0 {
				v.BitDepths = []int{8}
			} else {
				kept := make([]int, 0, len(v.BitDepths))
				clamped := false
				for _, d := range v.BitDepths {
					if d > 8 && d <= 16 {
						clamped = true
						continue
					}
					kept = append(kept, d)
				}
				if clamped {
					if len(kept) == 0 {
						kept = []int{8}
					}
					v.BitDepths = kept
				}
			}
			if len(v.Limits) > 0 {
				keptLimits := make([]ClientVideoLimit, 0, len(v.Limits))
				for _, l := range v.Limits {
					if len(l.BitDepths) == 0 {
						keptLimits = append(keptLimits, l)
						continue
					}
					depths := make([]int, 0, len(l.BitDepths))
					for _, d := range l.BitDepths {
						if d > 8 && d <= 16 {
							continue
						}
						depths = append(depths, d)
					}
					if len(depths) > 0 {
						l.BitDepths = depths
						keptLimits = append(keptLimits, l)
					}
				}
				v.Limits = keptLimits
			}
		case "hevc":
			if len(v.Profiles) == 0 {
				v.Profiles = []string{"main", "main_10"}
			}
			if v.MaxLevel == 0 {
				v.MaxLevel = 153
			}
			if len(v.ChromaSubsampling) == 0 {
				v.ChromaSubsampling = []string{"4:2:0"}
			}
		}
	}
}
