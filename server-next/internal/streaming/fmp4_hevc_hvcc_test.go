package streaming

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
)

// patchMP4EmptyHVCC rewrites an MP4's hvcC box to a valid 23-byte header with
// numOfArrays=0 (as produced by hev1/in-band WEB-DL MKV sources whose VPS/SPS/PPS
// live inside keyframe packets rather than Matroska CodecPrivate).
func patchMP4EmptyHVCC(data []byte) ([]byte, error) {
	var walk func(buf []byte, start, end int) ([]byte, error)
	walk = func(buf []byte, start, end int) ([]byte, error) {
		var out []byte
		for pos := start; pos < end; {
			if end-pos < 8 {
				return nil, fmt.Errorf("truncated box at %d", pos)
			}
			sz := int(binary.BigEndian.Uint32(buf[pos : pos+4]))
			if sz < 8 || pos+sz > end {
				return nil, fmt.Errorf("invalid box size %d at %d", sz, pos)
			}
			kind := string(buf[pos+4 : pos+8])
			body := buf[pos+8 : pos+sz]
			var newBody []byte
			var err error
			switch kind {
			case "moov", "trak", "mdia", "minf", "stbl":
				newBody, err = walk(buf, pos+8, pos+sz)
			case "stsd":
				if len(body) < 8 {
					return nil, fmt.Errorf("short stsd")
				}
				children, walkErr := walk(buf, pos+16, pos+sz)
				if walkErr != nil {
					return nil, walkErr
				}
				newBody = append(append([]byte(nil), body[:8]...), children...)
			case "hev1", "hvc1":
				if len(body) < 78 {
					return nil, fmt.Errorf("short %s", kind)
				}
				children, walkErr := walk(buf, pos+8+78, pos+sz)
				if walkErr != nil {
					return nil, walkErr
				}
				newBody = append(append([]byte(nil), body[:78]...), children...)
			case "hvcC":
				if len(body) < 23 {
					return nil, fmt.Errorf("short hvcC")
				}
				newBody = append(append([]byte(nil), body[:22]...), 0)
			default:
				out = append(out, buf[pos:pos+sz]...)
				pos += sz
				continue
			}
			if err != nil {
				return nil, err
			}
			hdr := make([]byte, 8)
			binary.BigEndian.PutUint32(hdr[0:4], uint32(8+len(newBody)))
			copy(hdr[4:8], kind)
			out = append(out, hdr...)
			out = append(out, newBody...)
			pos += sz
		}
		return out, nil
	}
	return walk(data, 0, len(data))
}

// inspectHVCCBox locates the hvcC box in an MP4 init segment and returns its
// payload length, numOfArrays, and the set of HEVC NALU types present (32=VPS,
// 33=SPS, 34=PPS).
func inspectHVCCBox(data []byte) (bodyLen int, numArrays int, nalTypes map[byte]bool, err error) {
	idx := bytes.Index(data, []byte("hvcC"))
	if idx < 4 {
		return 0, 0, nil, fmt.Errorf("hvcC box not found")
	}
	sz := int(binary.BigEndian.Uint32(data[idx-4 : idx]))
	if sz < 8 || idx-4+sz > len(data) {
		return 0, 0, nil, fmt.Errorf("invalid hvcC size %d", sz)
	}
	body := data[idx+4 : idx-4+sz]
	if len(body) < 23 {
		return len(body), 0, nil, fmt.Errorf("empty or truncated hvcC body (%d bytes)", len(body))
	}
	numArrays = int(body[22])
	nalTypes = map[byte]bool{}
	pos := 23
	for i := 0; i < numArrays && pos+3 <= len(body); i++ {
		nalType := body[pos] & 0x3f
		nalTypes[nalType] = true
		count := int(binary.BigEndian.Uint16(body[pos+1 : pos+3]))
		pos += 3
		for j := 0; j < count && pos+2 <= len(body); j++ {
			nalLen := int(binary.BigEndian.Uint16(body[pos : pos+2]))
			pos += 2 + nalLen
		}
	}
	return len(body), numArrays, nalTypes, nil
}

func ffmpegHasBSF(ctx context.Context, ffmpeg, name string) bool {
	out, err := exec.CommandContext(ctx, ffmpeg, "-hide_banner", "-bsfs").CombinedOutput()
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.TrimSpace(line) == name {
			return true
		}
	}
	return false
}

func TestHEVCMain10FMP4CopyPopulatesHVCCBox(t *testing.T) {
	ffmpeg := decodertest.QualifiedFFmpeg(t)
	ffprobe := decodertest.QualifiedFFprobe(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	root := t.TempDir()
	hasDoviRPU := ffmpegHasBSF(ctx, ffmpeg, "dovi_rpu")

	// Build a synthetic 10-bit HEVC HDR10 + EAC3 MP4 with in-band parameter sets,
	// strip hvcC arrays (mimicking hev1/in-band WEB-DL MKV like Hubie Halloween),
	// and remux to MKV alongside a standard out-of-band MKV.
	rawMP4 := filepath.Join(root, "inband_src.mp4")
	if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "12",
		"-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
		"-x265-params", "profile=main10:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:keyint=48:min-keyint=48:scenecut=0:log-level=error",
		"-tag:v", "hev1",
		"-c:a", "eac3", "-b:a", "384k",
		rawMP4).CombinedOutput(); err != nil {
		t.Fatalf("create hev1 mp4: %v %s", err, out)
	}
	mp4Bytes, err := os.ReadFile(rawMP4)
	if err != nil {
		t.Fatal(err)
	}
	emptyHVCCMP4, err := patchMP4EmptyHVCC(mp4Bytes)
	if err != nil {
		t.Fatalf("patch empty hvcC: %v", err)
	}
	patchedMP4 := filepath.Join(root, "inband_empty.mp4")
	if err := os.WriteFile(patchedMP4, emptyHVCCMP4, 0600); err != nil {
		t.Fatal(err)
	}
	inbandMKV := filepath.Join(root, "inband_hdr10_eac3.mkv")
	if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-y", "-i", patchedMP4, "-c", "copy", inbandMKV).CombinedOutput(); err != nil {
		t.Fatalf("remux inband mkv: %v %s", err, out)
	}

	standardMKV := filepath.Join(root, "standard_hdr10_eac3.mkv")
	if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "12",
		"-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
		"-x265-params", "profile=main10:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:keyint=48:min-keyint=48:scenecut=0:log-level=error",
		"-c:a", "eac3", "-b:a", "384k",
		standardMKV).CombinedOutput(); err != nil {
		t.Fatalf("create standard mkv: %v %s", err, out)
	}

	// Also build an in-band empty-hvcC HEVC Main 10 MKV with per-frame picture-hash
	// SEI (hash=2), matching real HDR10+/SEI WEB-DLs where every keyframe carries
	// different SEI bytes. presentationOriginInit must strip SEI arrays (39/40) from
	// hvcC so init.mp4 stays byte-identical across segments and seeks.
	rawSEIMP4 := filepath.Join(root, "inband_sei_src.mp4")
	if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "12",
		"-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
		"-x265-params", "profile=main10:repeat-headers=1:hash=2:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:keyint=48:min-keyint=48:scenecut=0:log-level=error",
		"-tag:v", "hev1",
		"-c:a", "eac3", "-b:a", "384k",
		rawSEIMP4).CombinedOutput(); err != nil {
		t.Fatalf("create hev1 sei mp4: %v %s", err, out)
	}
	seiBytes, err := os.ReadFile(rawSEIMP4)
	if err != nil {
		t.Fatal(err)
	}
	emptySEIMP4, err := patchMP4EmptyHVCC(seiBytes)
	if err != nil {
		t.Fatalf("patch empty sei hvcC: %v", err)
	}
	patchedSEIMP4 := filepath.Join(root, "inband_sei_empty.mp4")
	if err := os.WriteFile(patchedSEIMP4, emptySEIMP4, 0600); err != nil {
		t.Fatal(err)
	}
	inbandSEIMKV := filepath.Join(root, "inband_sei_hdr10_eac3.mkv")
	if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-y", "-i", patchedSEIMP4, "-c", "copy", inbandSEIMKV).CombinedOutput(); err != nil {
		t.Fatalf("remux inband sei mkv: %v %s", err, out)
	}

	timeline := &copyTimeline{Boundaries: []float64{0, 6, 12}}
	for _, tc := range []struct {
		name        string
		source      string
		extraBSF    string
		requireDovi bool
	}{
		{"inband_empty_hvcc_mkv", inbandMKV, "", false},
		{"inband_empty_hvcc_mkv_per_frame_sei", inbandSEIMKV, "", false},
		{"inband_empty_hvcc_mkv_with_dovi_strip", inbandMKV, "dovi_rpu=strip=1", true},
		{"standard_hdr10_mkv", standardMKV, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.requireDovi && !hasDoviRPU {
				t.Skip("ffmpeg lacks dovi_rpu bitstream filter")
			}
			// Share one outdir across from=0 and from=1 so publishMP4Init enforces
			// byte-identical init.mp4 across both multi-segment runs and seeks.
			outdir := filepath.Join(root, fmt.Sprintf("%s-out", tc.name))
			if err := os.MkdirAll(outdir, 0700); err != nil {
				t.Fatal(err)
			}
			var firstInit []byte
			for _, from := range []int{0, 1} {
				stage := filepath.Join(root, fmt.Sprintf("%s-stage-%d", tc.name, from))
				if err := os.MkdirAll(stage, 0700); err != nil {
					t.Fatal(err)
				}
				args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts+discardcorrupt"}
				if from > 0 {
					args = append(args, "-ss", fmt.Sprintf("%.6f", timeline.Boundaries[from]+0.002))
				}
				args = append(args, "-i", tc.source, "-map", "0:V:0", "-map", "0:a:0", "-sn", "-dn")
				if tc.extraBSF != "" {
					args = append(args, "-bsf:v", tc.extraBSF)
				}
				args = append(args, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000")
				args = append(args, "-map_metadata", "-1", "-fflags", "+bitexact")
				args = append(args, decoder.HLSMuxArgs(true, "hevc", "", 0)...)
				args = decoder.MergeVideoBSF(args, "hevc_mp4toannexb")
				args = append(args, "-max_muxing_queue_size", "1024", "-muxdelay", "0", "-muxpreload", "0")
				pack := copySegmentArgs(timeline, from, stage, true)
				applyFragmentedCopyOptions(pack, true)
				args = append(args, pack...)
				if out, err := exec.CommandContext(ctx, ffmpeg, args...).CombinedOutput(); err != nil {
					t.Fatalf("ffmpeg from=%d: %v %s", from, err, out)
				}
				if _, err := promoteFMP4Segments(stage, outdir, timeline, from, true, &soundClock{}); err != nil {
					t.Fatalf("promote from=%d: %v", from, err)
				}
				initData, err := os.ReadFile(filepath.Join(outdir, "init.mp4"))
				if err != nil {
					t.Fatal(err)
				}
				bodyLen, numArrays, nalTypes, err := inspectHVCCBox(initData)
				if err != nil {
					t.Fatalf("from=%d inspect hvcC: %v", from, err)
				}
				if bodyLen <= 23 || numArrays < 3 || !nalTypes[32] || !nalTypes[33] || !nalTypes[34] {
					t.Fatalf("from=%d hvcC missing VPS/SPS/PPS: len=%d arrays=%d nalTypes=%v", from, bodyLen, numArrays, nalTypes)
				}
				if nalTypes[39] || nalTypes[40] {
					t.Fatalf("from=%d hvcC still contains SEI array(s): nalTypes=%v", from, nalTypes)
				}
				if from == 0 {
					firstInit = initData
				} else if !bytes.Equal(firstInit, initData) {
					t.Fatalf("init.mp4 changed between from=0 and from=%d", from)
				}
				segData, err := os.ReadFile(filepath.Join(outdir, fmt.Sprintf("segment-%06d.m4s", from)))
				if err != nil {
					t.Fatal(err)
				}
				joined := filepath.Join(outdir, fmt.Sprintf("joined-%d.mp4", from))
				if err := os.WriteFile(joined, append(append([]byte(nil), firstInit...), segData...), 0600); err != nil {
					t.Fatal(err)
				}
				probeOut, err := exec.CommandContext(ctx, ffprobe, "-v", "error", "-select_streams", "v:0",
					"-show_entries", "stream=codec_name,profile,codec_tag_string,pix_fmt,width,height", "-of", "csv=p=0", joined).CombinedOutput()
				if err != nil {
					t.Fatalf("ffprobe from=%d failed: %v %s", from, err, probeOut)
				}
				got := strings.TrimSpace(string(probeOut))
				if !strings.Contains(got, "hevc,Main 10,hvc1,320,180,yuv420p10le") {
					t.Fatalf("ffprobe from=%d unexpected stream info: %q", from, got)
				}
				if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-i", joined, "-f", "null", "-").CombinedOutput(); err != nil {
					t.Fatalf("decode from=%d failed: %v %s", from, err, out)
				}
			}
		})
	}
}
