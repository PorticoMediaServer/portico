package streaming

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/decodertest"
)

func TestApplyCopySeekDropBSF(t *testing.T) {
	// Video-only (separate audio renditions) prepends video drop BSF before
	// existing video filters and does not touch -bsf:a.
	planRenditions := &DeliveryPlan{
		VideoAction: "copy",
		AudioAction: "copy",
		Renditions:  []AudioRenditionPlan{{Ordinal: 0, Action: "copy"}},
	}
	args := []string{"-bsf:v", "dovi_rpu=strip=1,hevc_mp4toannexb", "-c:v", "copy"}
	got := applyCopySeekDropBSF(args, planRenditions)
	wantVideo := copySeekVideoDropBSF + ",dovi_rpu=strip=1,hevc_mp4toannexb"
	if v := testFlagValue(got, "-bsf:v"); v != wantVideo {
		t.Fatalf("-bsf:v = %q, want %q", v, wantVideo)
	}
	if a := testFlagValue(got, "-bsf:a"); a != "" {
		t.Fatalf("unexpected -bsf:a %q when audio uses separate renditions", a)
	}
	// Idempotent if called again.
	if v := testFlagValue(applyCopySeekDropBSF(got, planRenditions), "-bsf:v"); v != wantVideo {
		t.Fatalf("second apply changed -bsf:v to %q", v)
	}

	// Muxed video+audio copy adds both -bsf:v and -bsf:a.
	planMuxed := &DeliveryPlan{VideoAction: "copy", AudioAction: "copy"}
	muxed := applyCopySeekDropBSF([]string{"-c:v", "copy", "-c:a", "copy"}, planMuxed)
	if v := testFlagValue(muxed, "-bsf:v"); v != copySeekVideoDropBSF {
		t.Fatalf("muxed -bsf:v = %q, want %q", v, copySeekVideoDropBSF)
	}
	if a := testFlagValue(muxed, "-bsf:a"); a != copySeekAudioDropBSF {
		t.Fatalf("muxed -bsf:a = %q, want %q", a, copySeekAudioDropBSF)
	}

	// Converted audio or converted video does not add copy-seek audio/video BSF.
	planConvertAudio := &DeliveryPlan{VideoAction: "copy", AudioAction: "convert"}
	convAudio := applyCopySeekDropBSF([]string{"-c:v", "copy", "-c:a", "aac"}, planConvertAudio)
	if v := testFlagValue(convAudio, "-bsf:v"); v != copySeekVideoDropBSF {
		t.Fatalf("audio-convert -bsf:v = %q, want %q", v, copySeekVideoDropBSF)
	}
	if a := testFlagValue(convAudio, "-bsf:a"); a != "" {
		t.Fatalf("unexpected -bsf:a %q when audio is converted", a)
	}
	planConvertVideo := &DeliveryPlan{VideoAction: "convert", AudioAction: "copy"}
	if v := testFlagValue(applyCopySeekDropBSF([]string{"-c:v", "libx264"}, planConvertVideo), "-bsf:v"); v != "" {
		t.Fatalf("unexpected -bsf:v %q when video is converted", v)
	}
}

func testFlagValue(args []string, flag string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag {
			return args[i+1]
		}
	}
	return ""
}

// Regression test for Wave 4 mid-file copy-remux A/V desync on MKVs with sparse
// Matroska Cues. When input-side -ss snaps backward by multiple seconds to an
// earlier Cue keyframe, the restarted copy-remux window must still start segment
// `from` on the exact planned keyframe at timeline.Boundaries[from] and keep
// video and audio timestamps aligned across segments from..from+2 with monotonic
// DTS and no gaps or overlaps.
func TestCopyRemuxMidFileSeekAlignsSparseCueMKV(t *testing.T) {
	ffmpeg := decodertest.QualifiedFFmpeg(t)
	ffprobe := decodertest.QualifiedFFprobe(t)

	for _, tc := range []struct {
		name      string
		codec     string
		vEncode   []string
		container string // "fmp4_hls" or "mpegts_hls"
	}{
		{
			name:      "h264_bframes_fmp4_hls",
			codec:     "h264",
			vEncode:   []string{"-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "48", "-keyint_min", "48", "-sc_threshold", "0"},
			container: "fmp4_hls",
		},
		{
			name:      "hevc_opengop_fmp4_hls",
			codec:     "hevc",
			vEncode:   []string{"-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "keyint=48:min-keyint=48:scenecut=0:open-gop=1:log-level=error"},
			container: "fmp4_hls",
		},
		{
			name:      "h264_bframes_mpegts_hls",
			codec:     "h264",
			vEncode:   []string{"-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "48", "-keyint_min", "48", "-sc_threshold", "0"},
			container: "mpegts_hls",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rig := newMediaRig(t)
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()

			// Synthesize a 34s 24fps multi-GOP B-frame MKV with 2s GOPs and 15s
			// clusters so Matroska Cues are sparse and mid-file -ss snaps backward
			// by multiple seconds to an earlier GOP.
			genArgs := append([]string{}, tc.vEncode...)
			genArgs = append(genArgs, "-c:a", "aac", "-b:a", "128k", "-cluster_time_limit", "15000", "-cluster_size_limit", "50000000")
			source := rig.generate(tc.name+".mkv", 34, genArgs...)

			// Compute the source's true copy timeline and verify that raw input
			// -ss at Boundaries[from]+0.002 genuinely snaps backward by >= 1.5s
			// on this fixture (proving the bug condition is exercised).
			wantBoundaries := sourceCutList(t, source)
			const from = 3
			if len(wantBoundaries) <= from+3 {
				t.Fatalf("expected at least %d boundaries, got %v", from+4, wantBoundaries)
			}
			target := wantBoundaries[from]
			rawPTS := probeRawInputSeekFirstVideoPTS(t, ctx, ffmpeg, source, target+0.002)
			if rawPTS > -1.5 {
				t.Fatalf("fixture did not trigger sparse-Cue backward snap at target=%.3f: raw input -ss first PTS=%.3fs (want <= -1.5s)", target, rawPTS)
			}

			// Compute the exact decoded frame CRC of the source keyframe at
			// target (and of the earlier snapped keyframe) so we can prove the
			// published segment contains the exact planned keyframe.
			sourceStart := probeStartTime(t, ctx, ffprobe, source)
			wantFrameCRC := decodedFrameCRCAtPTS(t, ctx, ffmpeg, source, target+sourceStart)
			earlierFrameCRC := decodedFrameCRCAtPTS(t, ctx, ffmpeg, source, target+sourceStart+rawPTS)
			if wantFrameCRC == earlierFrameCRC {
				t.Fatalf("expected distinct frame CRCs at target and earlier GOP, both %q", wantFrameCRC)
			}

			adjust := func(req *PlanRequest) {
				req.Device = planTestDevice(t, "ios")
				if tc.container == "mpegts_hls" {
					req.Device.Engines.Native.Transports = []ClientTransport{{
						Transport:  TransportHLSTS,
						Containers: []string{"mpegts"},
						Video:      []string{"h264", "hevc"},
						Audio:      []string{"aac"},
					}}
				} else {
					req.Device.Engines.Native.Transports = []ClientTransport{{
						Transport:  TransportHLSFMP4,
						Containers: []string{"fmp4"},
						Video:      []string{"h264", "hevc"},
						Audio:      []string{"aac"},
					}}
				}
			}

			// Start the copy-remux session mid-file at target (slot `from`).
			startMS := int64(math.Round((target + 0.5) * 1000))
			stream, plan := rig.start(tc.name, source, startMS, adjust)
			defer rig.streams.Stop(tc.name)

			if plan.VideoAction != "copy" || plan.OutputContainer != tc.container {
				t.Fatalf("unexpected plan: video=%s audio=%s container=%s", plan.VideoAction, plan.AudioAction, plan.OutputContainer)
			}
			if tc.container == "fmp4_hls" && len(plan.Renditions) == 0 {
				t.Fatalf("expected separate audio rendition for fmp4_hls copy-remux, got none")
			}
			if tc.container == "mpegts_hls" && len(plan.Renditions) != 0 {
				t.Fatalf("expected muxed audio for mpegts_hls copy-remux, got %d renditions", len(plan.Renditions))
			}
			rig.ready(tc.name)

			videoManifestName := "master.m3u8"
			if len(plan.Renditions) > 0 {
				videoManifestName = "video.m3u8"
			}
			boundaries := manifestBoundaries(t, string(rig.fetch(stream.Grant, videoManifestName)))
			if len(boundaries) <= from+3 || math.Abs(boundaries[from]-target) > 0.01 {
				t.Fatalf("manifest boundaries mismatch: got[%d]=%.3f want %.3f (all=%v)", from, boundaries[from], target, boundaries)
			}

			var initBytes []byte
			if tc.container == "fmp4_hls" {
				initBytes = rig.fetch(stream.Grant, "init.mp4")
				if bytes.Contains(initBytes, []byte("elst")) {
					t.Fatal("init.mp4 must not contain an elst edit list")
				}
			}

			tmp := t.TempDir()
			var prevLastDTS, prevEndPTS float64
			for idx := from; idx <= from+2; idx++ {
				ext := "ts"
				if tc.container == "fmp4_hls" {
					ext = "m4s"
				}
				segName := fmt.Sprintf("segment-%06d.%s", idx, ext)
				segBytes := rig.fetch(stream.Grant, segName)

				if tc.container == "fmp4_hls" {
					boxPTS, ok := keyframePresentationSeconds(initBytes, segBytes)
					if !ok || math.Abs(boxPTS-boundaries[idx]) > 0.01 {
						t.Fatalf("segment %d keyframe PTS=%.6f (ok=%v), want %.6f", idx, boxPTS, ok, boundaries[idx])
					}
				}

				probePath := filepath.Join(tmp, fmt.Sprintf("seg-%d.%s", idx, ext))
				if tc.container == "fmp4_hls" {
					probePath = filepath.Join(tmp, fmt.Sprintf("seg-%d.mp4", idx))
					if err := os.WriteFile(probePath, append(append([]byte(nil), initBytes...), segBytes...), 0600); err != nil {
						t.Fatal(err)
					}
				} else if err := os.WriteFile(probePath, segBytes, 0600); err != nil {
					t.Fatal(err)
				}

				// 1. Verify segment `from` starts on the exact source keyframe at
				// timeline.Boundaries[from] (NOT the earlier snapped Cue GOP).
				if idx == from {
					gotCRC := decodedFirstFrameCRC(t, ctx, ffmpeg, probePath)
					if gotCRC == earlierFrameCRC {
						t.Fatalf("segment %d decoded first frame matches earlier snapped Cue GOP (%s), not target keyframe (%s)", idx, earlierFrameCRC, wantFrameCRC)
					}
					if gotCRC != wantFrameCRC {
						t.Fatalf("segment %d decoded first frame CRC=%s, want exact source keyframe CRC=%s", idx, gotCRC, wantFrameCRC)
					}
				}

				// 2. Verify video packet timing, monotonic DTS, and continuity across from..from+2.
				vpkts := probeStreamPackets(t, ctx, ffprobe, probePath, "v:0")
				if len(vpkts) < 24 {
					t.Fatalf("segment %d has only %d video packets", idx, len(vpkts))
				}
				if !vpkts[0].key {
					t.Fatalf("segment %d does not start on a keyframe", idx)
				}
				minVPTS, maxVPTS := vpkts[0].pts, vpkts[0].pts
				for i, p := range vpkts {
					if p.pts < minVPTS {
						minVPTS = p.pts
					}
					if p.pts > maxVPTS {
						maxVPTS = p.pts
					}
					if i > 0 && p.dts < vpkts[i-1].dts-0.001 {
						t.Fatalf("segment %d non-monotonic video DTS at pkt %d: %.6f < %.6f", idx, i, p.dts, vpkts[i-1].dts)
					}
				}
				// Allow normal B-frame reorder shift on raw ffprobe PTS for HEVC open-GOP
				// / MPEG-TS while still catching any whole-GOP (>1s) slip or drift.
				ptsTol := 0.10
				if tc.codec == "hevc" || tc.container == "mpegts_hls" {
					ptsTol = 0.25
				}
				if math.Abs(minVPTS-boundaries[idx]) > ptsTol {
					t.Fatalf("segment %d video first PTS=%.3f, want %.3f (tol %.3f)", idx, minVPTS, boundaries[idx], ptsTol)
				}
				if idx > from {
					if vpkts[0].dts <= prevLastDTS-0.001 {
						t.Fatalf("segment %d video DTS stepped backward across boundary: %.6f <= prev %.6f", idx, vpkts[0].dts, prevLastDTS)
					}
					gap := minVPTS - prevEndPTS
					if math.Abs(gap) > 0.15 {
						t.Fatalf("segment %d video boundary discontinuity: gap=%.3fs (prevEnd=%.3f, curStart=%.3f)", idx, gap, prevEndPTS, minVPTS)
					}
				}
				prevLastDTS = vpkts[len(vpkts)-1].dts
				prevEndPTS = maxVPTS + 1.0/24.0

				// Verify muxed audio alignment when audio lives in the same segment.
				if len(plan.Renditions) == 0 {
					apkts := probeStreamPackets(t, ctx, ffprobe, probePath, "a:0")
					if len(apkts) == 0 {
						t.Fatalf("segment %d has no muxed audio packets", idx)
					}
					if math.Abs(apkts[0].pts-minVPTS) > 0.10 {
						t.Fatalf("segment %d muxed audio PTS=%.3f drifted from video PTS=%.3f", idx, apkts[0].pts, minVPTS)
					}
				}
			}

			// Verify separate audio rendition alignment (fmp4_hls with -c:a copy)
			// and confirm seeking back to slot 0 preserves tfdt=0 and init.mp4.
			if len(plan.Renditions) > 0 {
				audioInit := rig.fetch(stream.Grant, "audio-0-init.mp4")
				audioSlot := int(boundaries[from]) / HLSSegmentSeconds
				var prevAudioEnd float64
				for slot := audioSlot; slot <= audioSlot+2; slot++ {
					aSeg := rig.fetch(stream.Grant, fmt.Sprintf("audio-0-%06d.m4s", slot))
					aPath := filepath.Join(tmp, fmt.Sprintf("audio-%d.mp4", slot))
					if err := os.WriteFile(aPath, append(append([]byte(nil), audioInit...), aSeg...), 0600); err != nil {
						t.Fatal(err)
					}
					apkts := probeStreamPackets(t, ctx, ffprobe, aPath, "a:0")
					if len(apkts) == 0 {
						t.Fatalf("audio slot %d has no packets", slot)
					}
					wantAudio := float64(slot * HLSSegmentSeconds)
					if math.Abs(apkts[0].pts-wantAudio) > 0.10 {
						t.Fatalf("audio slot %d first PTS=%.3f, want %.3f", slot, apkts[0].pts, wantAudio)
					}
					if slot > audioSlot {
						if gap := apkts[0].pts - prevAudioEnd; math.Abs(gap) > 0.10 {
							t.Fatalf("audio slot %d boundary discontinuity: gap=%.3fs", slot, gap)
						}
					}
					prevAudioEnd = apkts[len(apkts)-1].pts + 1024.0/48000.0
				}
				seg0 := rig.fetch(stream.Grant, "segment-000000.m4s")
				if tfdt, ok := firstTFDT(seg0); !ok || tfdt != 0 {
					t.Fatalf("segment 0 tfdt=%d (ok=%v), want 0", tfdt, ok)
				}
				if initAfter := rig.fetch(stream.Grant, "init.mp4"); !bytes.Equal(initBytes, initAfter) {
					t.Fatal("init.mp4 changed after seeking back to segment 0")
				}
			}
		})
	}
}

type probedPacket struct {
	pts float64
	dts float64
	key bool
}

func probeStreamPackets(t *testing.T, ctx context.Context, ffprobe, path, sel string) []probedPacket {
	t.Helper()
	out, err := exec.CommandContext(ctx, ffprobe, "-v", "error", "-select_streams", sel,
		"-show_entries", "packet=pts_time,dts_time,flags", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatalf("ffprobe %s %s: %v", sel, path, err)
	}
	var packets []probedPacket
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) < 3 {
			continue
		}
		pts, err1 := strconv.ParseFloat(fields[0], 64)
		dts, err2 := strconv.ParseFloat(fields[1], 64)
		if err1 != nil {
			continue
		}
		if err2 != nil {
			dts = pts
		}
		packets = append(packets, probedPacket{pts: pts, dts: dts, key: strings.HasPrefix(fields[2], "K")})
	}
	return packets
}

func probeStartTime(t *testing.T, ctx context.Context, ffprobe, path string) float64 {
	t.Helper()
	out, err := exec.CommandContext(ctx, ffprobe, "-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatalf("ffprobe start_time: %v", err)
	}
	s := strings.TrimSpace(string(out))
	if s == "" || s == "N/A" {
		return 0
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		t.Fatalf("parse start_time %q: %v", s, err)
	}
	return v
}

func probeRawInputSeekFirstVideoPTS(t *testing.T, ctx context.Context, ffmpeg, source string, seek float64) float64 {
	t.Helper()
	out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-fflags", "+genpts+discardcorrupt",
		"-ss", strconv.FormatFloat(seek, 'f', 6, 64), "-i", source,
		"-map", "0:v:0", "-c:v", "copy", "-frames:v", "1", "-f", "framecrc", "-").CombinedOutput()
	if err != nil {
		t.Fatalf("raw seek probe: %v %s", err, out)
	}
	var num, den float64 = 1, 1000
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "#tb 0:") {
			fmt.Sscanf(line, "#tb 0: %f/%f", &num, &den)
			continue
		}
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) < 3 {
			continue
		}
		pts, err := strconv.ParseFloat(strings.TrimSpace(fields[2]), 64)
		if err != nil {
			t.Fatalf("parse raw pts %q: %v", line, err)
		}
		return pts * num / den
	}
	t.Fatalf("no video packet in raw seek output: %s", out)
	return 0
}

func decodedFirstFrameCRC(t *testing.T, ctx context.Context, ffmpeg, path string) string {
	t.Helper()
	out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-i", path,
		"-map", "0:v:0", "-frames:v", "1", "-f", "framecrc", "-").CombinedOutput()
	if err != nil {
		t.Fatalf("decode first frame %s: %v %s", path, err, out)
	}
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) >= 6 {
			return strings.TrimSpace(fields[5])
		}
	}
	t.Fatalf("no decoded frame in %s: %s", path, out)
	return ""
}

func decodedFrameCRCAtPTS(t *testing.T, ctx context.Context, ffmpeg, source string, sourcePTS float64) string {
	t.Helper()
	out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-copyts", "-i", source,
		"-map", "0:v:0", "-fps_mode", "passthrough", "-f", "framecrc", "-").CombinedOutput()
	if err != nil {
		t.Fatalf("decode source %s: %v %s", source, err, out)
	}
	var num, den float64 = 1, 1000
	bestDelta := math.Inf(1)
	bestCRC := ""
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "#tb 0:") {
			fmt.Sscanf(line, "#tb 0: %f/%f", &num, &den)
			continue
		}
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) < 6 {
			continue
		}
		pts, err := strconv.ParseFloat(strings.TrimSpace(fields[2]), 64)
		if err != nil {
			continue
		}
		sec := pts * num / den
		if d := math.Abs(sec - sourcePTS); d < bestDelta {
			bestDelta = d
			bestCRC = strings.TrimSpace(fields[5])
		}
	}
	if bestCRC == "" || bestDelta > 0.05 {
		t.Fatalf("could not find source frame near %.3fs (bestDelta=%.3fs)", sourcePTS, bestDelta)
	}
	return bestCRC
}
