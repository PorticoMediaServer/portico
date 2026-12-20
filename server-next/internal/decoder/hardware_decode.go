package decoder

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

func normalizeHardwareDecodeCodec(codec string) string {
	switch strings.ToLower(strings.TrimSpace(codec)) {
	case "avc":
		return "h264"
	case "h265":
		return "hevc"
	case "mpeg2video":
		return "mpeg2"
	default:
		return strings.ToLower(strings.TrimSpace(codec))
	}
}

func hardwareDecodeMaxDimensions(codec string) (int, int) {
	switch normalizeHardwareDecodeCodec(codec) {
	case "mpeg2":
		return 1920, 1080
	case "h264":
		return 4096, 2304
	case "hevc", "av1", "vp9":
		return 7680, 4320
	default:
		return 4096, 2160
	}
}

func normalizeHardwareChroma(chroma string) string {
	switch strings.ToLower(strings.TrimSpace(chroma)) {
	case "", "4:2:0", "420":
		return "4:2:0"
	case "4:2:2", "422":
		return "4:2:2"
	case "4:4:4", "444":
		return "4:4:4"
	case "4:0:0", "400":
		return "4:0:0"
	default:
		return strings.ToLower(strings.TrimSpace(chroma))
	}
}

func hardwareDecodeKey(codec string, depth int) string {
	codec = normalizeHardwareDecodeCodec(codec)
	if codec == "" || depth != 8 && depth != 10 && depth != 12 {
		return ""
	}
	return codec + ":" + strconv.Itoa(depth)
}

// hardwareDecodeCellKey keys hardware decode capability by codec, bit depth,
// chroma subsampling, and maximum supported dimensions (codec:depth:chroma:maxW:maxH)
// so non-4:2:0 or oversized sources fall back to software decode without tripping
// the GPU circuit.
func hardwareDecodeCellKey(codec string, depth int, chroma string, maxW, maxH int) string {
	base := hardwareDecodeKey(codec, depth)
	if base == "" || maxW <= 0 || maxH <= 0 {
		return ""
	}
	return base + ":" + normalizeHardwareChroma(chroma) + ":" + strconv.Itoa(maxW) + ":" + strconv.Itoa(maxH)
}

func parseHardwareDecodeCellKey(key string) (codec string, depth int, chroma string, maxW, maxH int, ok bool) {
	parts := strings.Split(key, ":")
	if len(parts) < 5 {
		return "", 0, "", 0, 0, false
	}
	d, err := strconv.Atoi(parts[1])
	if err != nil {
		return "", 0, "", 0, 0, false
	}
	w, err1 := strconv.Atoi(parts[len(parts)-2])
	h, err2 := strconv.Atoi(parts[len(parts)-1])
	if err1 != nil || err2 != nil || w <= 0 || h <= 0 {
		return "", 0, "", 0, 0, false
	}
	return normalizeHardwareDecodeCodec(parts[0]), d, normalizeHardwareChroma(strings.Join(parts[2:len(parts)-2], ":")), w, h, true
}

func hardwareDecodeQualified(cells map[string]bool, codec string, depth int, chroma string, width, height int) bool {
	if len(cells) == 0 {
		return false
	}
	normCodec := normalizeHardwareDecodeCodec(codec)
	if normCodec == "" || depth != 8 && depth != 10 && depth != 12 {
		return false
	}
	normChroma := normalizeHardwareChroma(chroma)
	hasDetailedForCodec := false
	for k, supported := range cells {
		c, d, ch, maxW, maxH, ok := parseHardwareDecodeCellKey(k)
		if !ok {
			continue
		}
		if c == normCodec && d == depth {
			hasDetailedForCodec = true
		}
		if !supported || c != normCodec || d != depth || ch != normChroma {
			continue
		}
		if (width <= 0 || width <= maxW) && (height <= 0 || height <= maxH) {
			return true
		}
	}
	if hasDetailedForCodec {
		return false
	}
	if normChroma != "4:2:0" {
		return false
	}
	if width > 0 || height > 0 {
		maxW, maxH := hardwareDecodeMaxDimensions(normCodec)
		if width > maxW || height > maxH {
			return false
		}
	}
	return cells[hardwareDecodeKey(normCodec, depth)]
}

func hardwareDecodeArgs(backend HardwareBackend) []string {
	name := map[HardwareBackend]string{
		BackendNVENC:        "cuda",
		BackendVAAPI:        "vaapi",
		BackendQSV:          "qsv",
		BackendVideoToolbox: "videotoolbox",
		BackendAMF:          "d3d11va",
	}[backend]
	if name == "" {
		return nil
	}
	surface := name
	switch backend {
	case BackendVideoToolbox:
		surface = "videotoolbox_vld"
	case BackendAMF:
		surface = "d3d11"
	}
	args := []string{"-hwaccel", name, "-hwaccel_output_format", surface}
	if backend != BackendVideoToolbox {
		args = append(args, "-hwaccel_device", "hw")
	}
	return args
}

func hardwareDownloadFormat(depth int) string {
	switch depth {
	case 10:
		return "p010le"
	case 12:
		return "yuv420p12le"
	default:
		return "nv12"
	}
}

// probeDecodeCodecs proves decode independently of encode: software creates a
// tiny owned fixture, then the selected device must deliver hardware frames.
// hwdownload fails if FFmpeg silently falls back to software decoding. Absent
// cells are unmeasured (including VC-1 until a licensed fixture is supplied).
func (d *HardwareDetector) probeDecodeCodecs(ctx context.Context, executable string, backend HardwareBackend, device string, timeout time.Duration) map[string]bool {
	out := map[string]bool{}
	if len(hardwareDecodeArgs(backend)) == 0 {
		return out
	}
	dir, err := os.MkdirTemp("", "portico-hardware-decode-")
	if err != nil {
		return out
	}
	defer os.RemoveAll(dir)
	for _, cell := range []struct {
		codec, encoder, mux string
		depth               int
	}{{"h264", "libx264", "h264", 8}, {"h264", "libx264", "h264", 10}, {"hevc", "libx265", "hevc", 8}, {"hevc", "libx265", "hevc", 10}, {"hevc", "libx265", "hevc", 12}, {"av1", "libsvtav1",
		"ivf", 8}, {"av1", "libsvtav1", "ivf", 10}, {"vp9", "libvpx-vp9", "ivf", 8}, {"vp9", "libvpx-vp9", "ivf", 10}, {"mpeg2", "mpeg2video", "mpeg2video", 8}} {
		if ctx.Err() != nil {
			break
		}
		key := hardwareDecodeKey(cell.codec, cell.depth)
		file := filepath.Join(dir, strings.ReplaceAll(key, ":", "-")+".bin")
		pixel := "yuv420p"
		if cell.depth > 8 {
			pixel = "yuv420p" + strconv.Itoa(cell.depth) + "le"
		}
		args := []string{"-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x128:rate=25", "-frames:v", "2", "-threads", "1", "-c:v", cell.encoder, "-pix_fmt", pixel}
		switch cell.encoder {
		case "libx264":
			args = append(args, "-preset", "ultrafast")
		case "libx265":
			args = append(args, "-preset", "ultrafast", "-x265-params", "pools=none:frame-threads=1:log-level=error")
		case "libsvtav1":
			args = append(args, "-svtav1-params", "lp=1", "-preset", "12")
		case "libvpx-vp9":
			args = append(args, "-deadline", "realtime", "-cpu-used", "8")
		}
		args = append(args, "-f", cell.mux, file)
		bounded, cancel := context.WithTimeout(ctx, timeout)
		cmd, err := mediaexec.CommandContext(bounded, mediaexec.Job{Executable: executable, Args: args, WriteDirs: []string{dir}, MaxFileBytes: 1 << 20, Background: true})
		if err == nil {
			cmd.WaitDelay = time.Second
			if d.Run != nil {
				err = d.Run(bounded, cmd)
			} else {
				cmd.Stderr = &toolOutput{}
				err = cmd.Run()
			}
		}
		cancel()
		info, statErr := os.Stat(file)
		if err != nil || statErr != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > 1<<20 {
			continue
		}
		decode := []string{"-v", "error", "-nostdin"}
		if spec := backendSpecs[backend]; spec.device != nil {
			decode = append(decode, spec.device(device)...)
		}
		decode = append(decode, hardwareDecodeArgs(backend)...)
		demux := cell.mux
		if cell.codec == "mpeg2" {
			demux = "mpegvideo" // Raw MPEG-2 has a different demuxer/muxer name.
		}
		decode = append(decode, "-f", demux, "-i", file, "-frames:v", "2", "-threads", "1", "-vf", "hwdownload,format="+hardwareDownloadFormat(cell.depth), "-an", "-sn", "-f", "null", "-")
		bounded, cancel = context.WithTimeout(ctx, timeout)
		ok := d.runInput(bounded, executable, decode, []string{file}) == nil
		cancel()
		maxW, maxH := hardwareDecodeMaxDimensions(cell.codec)
		out[key] = ok
		if cellKey := hardwareDecodeCellKey(cell.codec, cell.depth, "4:2:0", maxW, maxH); cellKey != "" {
			out[cellKey] = ok
		}
	}
	return out
}
