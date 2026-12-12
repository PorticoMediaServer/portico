package scan

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os/exec"
	"runtime"
	"slices"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/processpool"
)

// FileProber is the Prober a server runs: ffprobe, confined to the one file, reading its
// headers. The program that uses it must answer the sandbox's helper request in its main
// (mediaexec.RunHelper), as the server binary does.
type FileProber struct {
	DataDir string
}

// pooled runs the tool on a long-lived confined worker that is handed the open file and
// never its path, so a scan does not build a sandbox for every file. Where there is no such
// worker (not Linux, or no sandbox) it reports false and the tool is run on the path.
func (p FileProber) pooled(ctx context.Context, binary string, args []string, path string, mode mediafacts.ScanMode, out io.Writer) (bool, error) {
	if mode != mediafacts.ScanFile || runtime.GOOS != "linux" {
		return false, nil
	}
	args = slices.Clone(args)
	at := slices.Index(args, path)
	if at < 0 {
		return false, nil
	}
	args[at] = "/proc/self/fd/3"
	job := mediaexec.Job{Executable: binary, Args: args, Background: true, MaxCPUSeconds: 300}
	if !mediaexec.ProbePoolAccepts(job) {
		return false, nil
	}
	file, err := libraryfile.OpenReadPath(path, p.DataDir)
	if err != nil {
		return true, err
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return true, fmt.Errorf("%w: not a regular file", errToolRefused)
	}
	result, handled, err := mediaexec.RunPooledProbe(ctx, mediaexec.PooledProbe{Job: job, Input: file, OutputLimit: 4 << 20, LowPriority: true})
	if !handled || err != nil {
		return handled, err
	}
	if _, err := out.Write(result.Stdout); err != nil {
		return true, err
	}
	if result.Err != nil {
		return true, fmt.Errorf("%w: %v", errToolRefused, result.Err)
	}
	return true, nil
}

// errToolRefused says the tool ran on a pooled worker and could not make sense of the file.
var errToolRefused = errors.New("the media tool could not read the file")

func (p FileProber) Probe(ctx context.Context, path string) (Facts, error) {
	return p.probe(ctx, path, false)
}

// ProbeAudioPackets also measures the packet clock used to place audiobook parts.
func (p FileProber) ProbeAudioPackets(ctx context.Context, path string) (Facts, error) {
	return p.probe(ctx, path, true)
}

func (p FileProber) probe(ctx context.Context, path string, packets bool) (Facts, error) {
	// The confined tool is given one real file, so a link is resolved first through
	// libraryfile so symlinks into ServerData are refused.
	// A film disc kept as a folder is read by the disc reader, as one title. The file the
	// scan lists for it is only the disc's index, which the media tool cannot read.
	if folder, ok := discOf(path); ok {
		resolved, err := libraryfile.ResolveReadPathWith(folder, true, p.DataDir)
		if err != nil {
			return Facts{}, err
		}
		reader, err := libraryfile.ResolveReadPathWith(readerFolder(resolved), true, p.DataDir)
		if err != nil {
			return Facts{}, err
		}
		return probeDisc(ctx, reader, true)
	}
	real, err := libraryfile.ResolveReadPathWith(path, false, p.DataDir)
	if err != nil {
		return Facts{}, err
	}
	if discImage(real) {
		// A disc image too, which the media tool cannot read either.
		return probeDisc(ctx, real, false)
	}
	prober := mediafacts.Probe{ScanCommand: p.pooled}
	found, err := prober.Inspect(ctx, real)
	if err == nil {
		if packets {
			err = prober.CompleteAudioPackets(ctx, real, &found)
		} else {
			err = prober.CompleteMP3Length(ctx, real, &found)
		}
	}
	return factsOf(ctx, found, err)
}

// RemoteProber is the ReaderProber a server runs: ffprobe on the decoder's isolated bridge,
// able to reach only the one loopback address that serves the file by range (package
// inputbridge), never told where the file is.
type RemoteProber struct {
	// Processes supervises the probes; nil uses one shared by every RemoteProber.
	Processes *processpool.Supervisor
}

// A scan reads four files at once by itself. A limit of four here as well would refuse, not
// queue, the probes of a second remote library scanned at the same time.
var remoteProbes = &processpool.Supervisor{}

func (p RemoteProber) ProbeReader(ctx context.Context, file io.ReaderAt, size int64) (Facts, error) {
	return p.probeReader(ctx, file, size, false)
}

// ProbeAudioPacketsReader is a whole-file operation, for Complete-depth audiobooks only.
func (p RemoteProber) ProbeAudioPacketsReader(ctx context.Context, file io.ReaderAt, size int64) (Facts, error) {
	return p.probeReader(ctx, file, size, true)
}

func (p RemoteProber) probeReader(ctx context.Context, file io.ReaderAt, size int64, packets bool) (Facts, error) {
	processes := p.Processes
	if processes == nil {
		processes = remoteProbes
	}
	inspect := inputbridge.Inspect
	if packets {
		inspect = inputbridge.InspectAudioPackets
	}
	found, err := inspect(ctx, processes, "", file, size)
	return factsOf(ctx, found, err)
}

// factsOf turns what ffprobe found into a file's facts, or says why there are none.
func factsOf(ctx context.Context, found mediafacts.Facts, err error) (Facts, error) {
	var exit *exec.ExitError
	switch {
	case err == nil:
	case ctx.Err() != nil:
		return Facts{}, ctx.Err()
	case errors.Is(err, mediafacts.ErrNoTimedStream):
		return Facts{}, ErrNotMedia
	case errors.As(err, &exit), errors.Is(err, errToolRefused):
		// The tool ran and could not make sense of the file.
		return Facts{}, ErrDamaged
	default:
		// The tool could not be run or took too long: try the file again next scan.
		return Facts{}, err
	}
	return FromMedia(found), nil
}

// FromMedia is what the media tool found in a file, as the scanner stores it.
func FromMedia(found mediafacts.Facts) Facts {
	facts := Facts{Container: found.Container, DurationMS: int64(math.Round(found.Duration * 1000)), Bitrate: found.BitRate,
		Title: embeddedTitle(found.Tags["title"])}
	if found.Packets != nil {
		facts.Packets = &db.Packets{StartUS: found.Packets.StartUS, LengthUS: found.Packets.LengthUS}
	}
	for _, s := range found.Streams {
		d := s.Detail
		stream := db.Stream{Codec: s.Codec, Profile: d.Profile, Language: s.Language, Title: s.Title, Default: s.Default, Forced: s.Forced,
			HearingImpaired: s.HearingImpaired, Commentary: s.Commentary, ObjectAudio: d.ObjectAudio,
			Bitrate: d.BitRate, Channels: s.Channels, ChannelLayout: s.ChannelLayout, SampleRate: d.SampleRate}
		switch s.Type {
		case "video":
			stream.Kind = db.StreamVideo
			stream.Width, stream.Height, stream.FrameRate, stream.BitDepth = d.Width, d.Height, d.FrameRate, d.BitDepth
			if d.DynamicRange != mediafacts.RangeSDR {
				stream.HDR = d.DynamicRange
			}
		case "audio":
			stream.Kind = db.StreamAudio
			stream.BitDepth = d.BitsPerSample
		case "subtitle":
			stream.Kind = db.StreamSubtitle
		default:
			continue
		}
		facts.Streams = append(facts.Streams, stream)
	}
	for _, c := range found.Chapters {
		facts.Chapters = append(facts.Chapters, db.Marker{StartMS: int64(math.Round(c.Start * 1000)), EndMS: int64(math.Round(c.End * 1000)), Title: c.Title})
	}
	return facts
}

// embeddedTitle is a title written inside a file, or "" when what is there is not one: tools
// often write the release's file name ("Heat.1995.1080p.BluRay.x264-GRP") or their own name
// into that tag.
func embeddedTitle(tag string) string {
	tag = strings.TrimSpace(tag)
	switch {
	case tag == "" || len(tag) > 200:
		return ""
	case !strings.Contains(tag, " ") && strings.ContainsAny(tag, "._"):
		return "" // a file name, not a title
	case strings.ContainsFunc(tag, func(c rune) bool {
		return c == '\u2028' || c == '\u2029' || (c >= '\u202a' && c <= '\u202e') || (c >= '\u2066' && c <= '\u2069')
	}):
		return "" // it would turn the title around, or break it, on everyone's screen
	}
	return tag
}
