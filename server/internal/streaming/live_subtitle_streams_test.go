package streaming

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func livePlanForTest(container, video, audio string) *DeliveryPlan {
	return &DeliveryPlan{
		Profile: DeliveryProfileLegacy, Mode: "hls", VideoAction: video, AudioAction: audio,
		SourceVideoCodec: "h264", OutputVideoCodec: "h264", OutputBitDepth: 8, OutputRange: "sdr",
		OutputAudioCodec: "aac", AudioChannels: 2, AudioStream: -1, OutputContainer: container,
	}
}

// The HLS muxer refuses the whole output for one subtitle stream it cannot write, so no live
// plan may map one, whatever its container and whether it converts or repackages.
func TestLiveOutputCarriesNoSubtitleStream(t *testing.T) {
	for _, container := range []string{"mpegts_hls", "fmp4_hls"} {
		for _, action := range []string{"copy", "convert"} {
			for _, audio := range []string{action, "none"} {
				plan := livePlanForTest(container, action, audio)
				for name, p := range map[string]DeliveryPlan{"plan": *plan, "safe plan": safeLiveConversionPlan(*plan, DeliveryConfiguration{})} {
					args, _, err := liveArgs(&p, 1, t.TempDir(), 2, 10)
					if err != nil {
						t.Fatalf("%s %s/%s %s: %v", container, action, audio, name, err)
					}
					if !slices.Contains(args, "-sn") {
						t.Fatalf("%s %s/%s %s leaves subtitles in the output: %v", container, action, audio, name, args)
					}
				}
			}
		}
	}
}

// A broadcast that declares two DVB subtitle streams makes segments with the converter
// itself, not only with arguments that look right.
func TestLiveBroadcastWithSubtitlesConverts(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("no ffmpeg on this machine")
	}
	if testing.Short() {
		t.Skip("runs the converter")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	dir := t.TempDir()
	broadcast := filepath.Join(dir, "channel.ts")
	clip := exec.CommandContext(ctx, ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
		"-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-g", "25",
		"-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "mpegts", broadcast)
	if out, err := clip.CombinedOutput(); err != nil {
		t.Skipf("this ffmpeg cannot make the clip: %v: %s", err, out)
	}
	withSubtitles := filepath.Join(dir, "channel-subtitles.ts")
	raw, err := os.ReadFile(broadcast)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(withSubtitles, addDVBSubtitleStreams(t, raw, 2), 0600); err != nil {
		t.Fatal(err)
	}
	if probe, lookErr := exec.LookPath("ffprobe"); lookErr == nil {
		out, err := exec.CommandContext(ctx, probe, "-v", "error", "-select_streams", "s", "-show_entries", "stream=codec_name", "-of", "csv=p=0", withSubtitles).Output()
		if err != nil || bytes.Count(out, []byte("dvb_subtitle")) < 2 {
			t.Fatalf("the test channel has no DVB subtitles: %q %v", out, err)
		}
	}
	for _, container := range []string{"mpegts_hls", "fmp4_hls"} {
		for _, action := range []string{"copy", "convert"} {
			t.Run(fmt.Sprintf("%s-%s", container, action), func(t *testing.T) {
				out := t.TempDir()
				args, _, err := liveArgs(livePlanForTest(container, action, action), 1, out, 2, 10)
				if err != nil {
					t.Fatal(err)
				}
				source, err := os.Open(withSubtitles)
				if err != nil {
					t.Fatal(err)
				}
				defer source.Close()
				cmd := exec.CommandContext(ctx, ffmpeg, args...)
				cmd.ExtraFiles = []*os.File{source}
				if said, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("the converter refused the channel: %v: %s", err, said)
				}
				if segments, _ := filepath.Glob(filepath.Join(out, "segment-1-*")); len(segments) == 0 {
					t.Fatal("the converter wrote no segment")
				}
			})
		}
	}
}

// addDVBSubtitleStreams declares DVB subtitle streams in every program map of an MPEG-TS
// clip, as a broadcaster does. FFmpeg opens a declared stream whether or not it has said
// anything yet, so the clip needs no subtitle pictures.
func addDVBSubtitleStreams(t *testing.T, ts []byte, count int) []byte {
	t.Helper()
	out := append([]byte(nil), ts...)
	programMap := -1
	for at := 0; at+188 <= len(out); at += 188 {
		packet := out[at : at+188]
		pid := int(packet[1]&0x1f)<<8 | int(packet[2])
		if packet[1]&0x40 == 0 || packet[3]&0x20 != 0 {
			continue
		}
		section := packet[5+int(packet[4]):]
		switch {
		case pid == 0:
			programMap = int(section[10]&0x1f)<<8 | int(section[11])
		case pid == programMap && section[0] == 2:
			length := int(section[1]&0x0f)<<8 | int(section[2])
			body := append([]byte(nil), section[:3+length-4]...)
			for i := range count {
				descriptor := []byte{0x59, 8, 'e', 'n', 'g', 0x10, 0, 1, 0, 1}
				body = append(body, 0x06, 0xe3, byte(i), 0xf0, byte(len(descriptor)))
				body = append(body, descriptor...)
			}
			length = len(body) - 3 + 4
			body[1], body[2] = body[1]&0xf0|byte(length>>8), byte(length)
			crc := mpegCRC32(body)
			body = append(body, byte(crc>>24), byte(crc>>16), byte(crc>>8), byte(crc))
			copy(section, body)
		}
	}
	if programMap < 0 {
		t.Fatal("the clip has no program map")
	}
	return out
}

func mpegCRC32(data []byte) uint32 {
	crc := uint32(0xffffffff)
	for _, b := range data {
		crc ^= uint32(b) << 24
		for range 8 {
			if crc&0x80000000 != 0 {
				crc = crc<<1 ^ 0x04c11db7
			} else {
				crc <<= 1
			}
		}
	}
	return crc
}
