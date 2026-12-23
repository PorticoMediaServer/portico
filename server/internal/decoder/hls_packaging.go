package decoder

import (
	"regexp"
	"strings"
)

var hlsInitName = regexp.MustCompile(`^(?:init|init-[0-9]{1,6}|audio-[0-9]{1,2}-init-[0-9]{1,6})\.mp4$`)

// HEVCSampleEntry names a copied Dolby Vision picture's required MP4 entry.
// A zero profile describes ordinary HEVC, including converted pictures.
func HEVCSampleEntry(dolbyVisionProfile int) string {
	switch dolbyVisionProfile {
	case 5, 8:
		return "dvh1"
	case 7:
		return "dvhe"
	}
	return "hvc1"
}

// HLSMuxArgs keeps live and VOD codec signalling identical. The caller supplies
// only a delivered copy profile and copied audio codec; converted Dolby Vision
// must not retain its source profile's entry. Empty codecs mean no such stream.
func HLSMuxArgs(fragmented bool, videoCodec, copiedAudioCodec string, dolbyVisionProfile int) []string {
	if !fragmented {
		return nil
	}
	var args []string
	strict := ""
	if videoCodec == "hevc" {
		entry := HEVCSampleEntry(dolbyVisionProfile)
		args = append(args, "-tag:v", entry)
		if entry == "dvh1" || entry == "dvhe" {
			strict = "unofficial"
		}
	}
	if copiedAudioCodec == "truehd" || copiedAudioCodec == "flac" {
		// Experimental also permits Dolby Vision's unofficial signalling; one
		// strictness option avoids a later, weaker value overriding this one.
		strict = "-2"
	}
	if strict != "" {
		args = append(args, "-strict", strict)
	}
	return args
}

// FragmentedAudioCopyArgs is what copying a codec into fragmented MP4 through the HLS muxer
// needs besides the copy. AAC in a broadcast carries a header on every packet that MP4 has no
// place for, and FFmpeg's HLS muxer, unlike its MP4 one, refuses the packet instead of moving
// the header itself. AAC that has no such headers passes through unchanged.
func FragmentedAudioCopyArgs(codec string) []string {
	if codec != "aac" {
		return nil
	}
	return []string{"-bsf:a", "aac_adtstoasc"}
}

// HLSPackagingArgs selects the container and the per-window init segment. The
// producer promotes an init only after checking it matches the presentation.
func HLSPackagingArgs(packaging, initName string) ([]string, string, error) {
	switch packaging {
	case "mpegts_hls":
		return []string{"-hls_segment_type", "mpegts"}, "ts", nil
	case "fmp4_hls":
		if !hlsInitName.MatchString(initName) {
			return nil, "", ErrInvalidConfiguration
		}
		return []string{
			"-hls_segment_type",
			"fmp4",
			"-hls_fmp4_init_filename",
			initName,
			"-hls_segment_options",
			"use_editlist=0:avoid_negative_ts=disabled",
			"-map_metadata",
			"-1",
			"-map_chapters",
			"-1",
			"-fflags",
			"+bitexact",
		}, "m4s", nil
	}
	return nil, "", ErrInvalidConfiguration
}

// MergeVideoBSF appends filter to an existing -bsf:v argument (comma-separated,
// avoiding duplicates) or appends a new -bsf:v pair. FFmpeg overwrites earlier
// -bsf:v options when the flag is repeated, so merging preserves every filter.
func MergeVideoBSF(args []string, filter string) []string {
	filter = strings.TrimSpace(filter)
	if filter == "" {
		return args
	}
	for i := 0; i+1 < len(args); i++ {
		if args[i] != "-bsf:v" {
			continue
		}
		existing := args[i+1]
		for _, part := range strings.Split(existing, ",") {
			if strings.TrimSpace(part) == filter {
				return args
			}
		}
		out := append([]string(nil), args...)
		if existing == "" {
			out[i+1] = filter
		} else {
			out[i+1] = existing + "," + filter
		}
		return out
	}
	return append(args, "-bsf:v", filter)
}

// FragmentedCopyMovflags ensures -segment_format_options enables delay_moov
// alongside empty_moov so movenc waits for the first packet's parameter sets
// (e.g. HEVC VPS/SPS/PPS from in-band MKV streams) before writing hvcC.
func FragmentedCopyMovflags(options string) string {
	if strings.Contains(options, "delay_moov") {
		return options
	}
	if strings.Contains(options, "+empty_moov+") {
		return strings.Replace(options, "+empty_moov+", "+empty_moov+delay_moov+", 1)
	}
	if strings.Contains(options, "+empty_moov") {
		return strings.Replace(options, "+empty_moov", "+empty_moov+delay_moov", 1)
	}
	return options
}
