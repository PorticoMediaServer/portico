package streaming

import (
	"context"
	"errors"
	"os/exec"
	"syscall"
	"testing"
)

// Only what the converter was asked to make can be the device's failure: that is remembered
// for hours. The server's own faults, and any fault nobody has named, are not.
func TestOnlyARefusedOutputIsTheDevicesFailure(t *testing.T) {
	for code, want := range map[string]struct {
		owner   FailureOwner
		reroute bool
	}{
		FailureConverter:           {OwnerDevice, false},
		FailureConverterStopped:    {OwnerServer, true},
		FailureCopyTimeline:        {OwnerServer, true},
		FailureOutputFolder:        {OwnerServer, false},
		FailureSubtitleInput:       {OwnerServer, false},
		FailureNotStarted:          {OwnerServer, false},
		FailureOutOfSpace:          {OwnerStorage, false},
		FailureSourceUnreadable:    {OwnerSource, false},
		FailureDecoderMissing:      {OwnerMedia, false},
		FailureDurationUnsupported: {OwnerMedia, false},
		"a code of tomorrow":       {OwnerServer, true},
	} {
		if got := ClassifyFailureCode(code); got.Owner != want.owner || got.Reroute != want.reroute {
			t.Errorf("%s: owner %s, reroute %v", code, got.Owner, got.Reroute)
		}
	}
}

func TestTheSourceIsBlamedOnlyWhenItCannotBeRead(t *testing.T) {
	for text, want := range map[string]string{
		"[mp4 @ 0x1] Malformed AAC bitstream\nError writing trailer: Invalid data found when processing input": FailureConverter,
		"[vost#0:0] Error submitting packet to decoder: Invalid data found when processing input":              FailureConverter,
		"[in#0 @ 0x1] Error opening input: No such file or directory":                                          FailureSourceUnreadable,
		"[in#0 @ 0x1] Error during demuxing: Input/output error":                                               FailureSourceUnreadable,
		"/conversions/x/segment-000001.ts: Permission denied":                                                  FailureConverter,
	} {
		if got := runFailureCode(errors.New("exit status 1"), text, nil); got != want {
			t.Errorf("%q: %s, want %s", text, got, want)
		}
	}
	if got := runFailureCode(asSourceFault(ErrSourceChanged), "", nil); got != FailureSourceUnreadable {
		t.Errorf("a source that changed: %s", got)
	}
	if got := outputFailureCode(syscall.EACCES); got != FailureOutputFolder {
		t.Errorf("an unwritable folder: %s", got)
	}
}

// After a device failed to play a sound codec, the sound the viewer gets keeps to the plan
// made around that failure. The renditions beside the picture must not offer it again.
func TestTheDefaultSoundIsTheOneThePlanDecidedOn(t *testing.T) {
	source := videoSource("mkv", "h264", avcDetail,
		SourceAudio{Codec: "eac3", Channels: 6, Language: "eng", Default: true}, SourceAudio{Codec: "eac3", Channels: 6, Language: "fre"})
	fmp4 := func(in *DeliveryInput) { in.FMP4Output = true }
	if p := decide(t, source, appleTVProfile(), fmp4); len(p.Renditions) != 2 || p.Renditions[0].Action != "copy" {
		t.Fatalf("before any failure: %+v", p.Renditions)
	}
	p := decide(t, source, appleTVProfile(), func(in *DeliveryInput) {
		fmp4(in)
		in.Failures = []FailureRecord{{Cause: "audio_decode_error", Strategy: DeliveryCopyRemux, AudioCodec: "eac3", AudioStream: -1}}
	})
	if p.AudioAction != "convert" || p.OutputAudioCodec == "eac3" {
		t.Fatalf("the plan itself: %s %s", p.AudioAction, p.OutputAudioCodec)
	}
	for _, r := range p.Renditions {
		if r.Action != "convert" || r.Codec == "eac3" {
			t.Errorf("track %d is offered as %s %s again", r.StreamIndex, r.Action, r.Codec)
		}
		if r.Default && (r.Codec != p.OutputAudioCodec || r.Channels != p.AudioChannels || r.BitrateBPS != p.AudioBitrateBPS) {
			t.Errorf("default sound %+v is not the plan's %s %d", r, p.OutputAudioCodec, p.AudioChannels)
		}
	}
}

// An upright 1080 by 1920 phone video is a 1080p picture.
func TestAnUprightVideoFitsTheHeightItFits(t *testing.T) {
	detail := avcDetail
	detail.Width, detail.Height, detail.BitRate = 1080, 1920, 4_000_000
	limited := func(height int) func(*DeliveryInput) {
		return func(in *DeliveryInput) { in.Target.MaxVideoHeight = height }
	}
	upright := videoSource("mp4", "h264", detail, SourceAudio{Codec: "aac", Channels: 2, Default: true})
	if p := decide(t, upright, appleTVProfile(), limited(1080)); p.Strategy != DeliveryOriginal {
		t.Fatalf("under a 1080p limit: %s %+v", p.Strategy, p.Trace.Routes)
	}
	p := decide(t, upright, appleTVProfile(), limited(720))
	if p.VideoAction != "convert" || p.TargetWidth > 720 || p.TargetHeight > 1280 || p.TargetHeight <= p.TargetWidth {
		t.Fatalf("under a 720p limit: %s %dx%d", p.VideoAction, p.TargetWidth, p.TargetHeight)
	}
	detail.Width, detail.Height, detail.Rotation = 1920, 1080, 90
	if p := decide(t, videoSource("mp4", "h264", detail, SourceAudio{Codec: "aac", Channels: 2, Default: true}), appleTVProfile(), limited(1080)); p.Strategy != DeliveryOriginal {
		t.Fatalf("turned upright by its container: %s", p.Strategy)
	}
}

// A resume point is a time. Until the file's own cuts are known it is counted on the
// six-second grid, whose slot of that number may be minutes away on the cut list.
func TestAResumePointIsFoundOnTheFilesOwnCuts(t *testing.T) {
	// A cut every ten seconds: 95 seconds is grid slot 15, and slot 9 of the file.
	timeline := &copyTimeline{}
	for at := 0.0; at <= 200; at += 10 {
		timeline.Boundaries = append(timeline.Boundaries, at)
	}
	owned := &hlsWindow{start: 15, produced: 14}
	h := &HLS{streams: map[string]*stream{"a": {duration: 200, initialPosition: 95}}, windows: map[string]*hlsWindow{"a": owned}}
	if got := h.startOnTimeline("a", owned, 15, timeline); got != 9 || owned.start != 9 || owned.produced != 8 {
		t.Fatalf("starts at slot %d, window %+v", got, owned)
	}
	// Another window has taken over: this one changes nothing.
	if got := h.startOnTimeline("a", &hlsWindow{}, 15, timeline); got != 15 || owned.start != 9 {
		t.Fatalf("a retired window moved to %d", got)
	}
}

// A subtitle that could not be read for a passing reason is read again; one that is not a
// subtitle is not.
func TestAPassingSubtitleFailureIsNotKept(t *testing.T) {
	local, remote := &stream{source: libraryFile{}}, &stream{source: remoteFile{}}
	refused := &exec.ExitError{}
	for name, c := range map[string]struct {
		st   *stream
		err  error
		want bool
	}{
		"out of time":              {local, context.DeadlineExceeded, true},
		"source gone for a moment": {remote, ErrSourceUnavailable, true},
		"a tool reading remotely":  {remote, refused, true},
		"not a subtitle":           {local, errors.New("no cues"), false},
	} {
		if got := temporarySubtitleError(c.st, c.err); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}
