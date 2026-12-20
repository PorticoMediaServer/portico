package mediafacts

import (
	"encoding/json"
	"math"
)

const playbackFactsCodecVersion = 1

// MaxPlaybackFactsBytes bounds the serialized playback-facts payload persisted in files.extra.
const MaxPlaybackFactsBytes = 64 << 10

const maxPersistedTagBytes = 4 << 10

type storedPlaybackFacts struct {
	Version             int                    `json:"v"`
	DetailVersion       int                    `json:"dv"`
	Size                int64                  `json:"sz"`
	ModifiedNS          int64                  `json:"mt"`
	FrameHDRChecked     bool                   `json:"fh,omitempty"`
	FrameCadenceChecked bool                   `json:"fc,omitempty"`
	OriginUS            int64                  `json:"or,omitempty"`
	TimingKnown         bool                   `json:"tk,omitempty"`
	AttachedPicture     bool                   `json:"ap,omitempty"`
	Container           string                 `json:"c,omitempty"`
	VideoCodec          string                 `json:"vc,omitempty"`
	AudioCodec          string                 `json:"ac,omitempty"`
	Width               int                    `json:"w,omitempty"`
	Height              int                    `json:"h,omitempty"`
	Duration            float64                `json:"d,omitempty"`
	BitRate             int64                  `json:"br,omitempty"`
	Tags                map[string]string      `json:"tags,omitempty"`
	Streams             []storedPlaybackStream `json:"s,omitempty"`
}

type storedPlaybackStream struct {
	Index             int          `json:"i"`
	Type              string       `json:"t"`
	Codec             string       `json:"c"`
	Language          string       `json:"l,omitempty"`
	Title             string       `json:"ti,omitempty"`
	Channels          int          `json:"ch,omitempty"`
	ChannelLayout     string       `json:"cl,omitempty"`
	Default           bool         `json:"df,omitempty"`
	Forced            bool         `json:"fo,omitempty"`
	CodecSetupHash    string       `json:"sh,omitempty"`
	CodecSetupSize    int          `json:"ss,omitempty"`
	TimeBase          string       `json:"tb,omitempty"`
	ColorTransfer     string       `json:"ct,omitempty"`
	ColorPrimaries    string       `json:"cp,omitempty"`
	HearingImpaired   bool         `json:"hi,omitempty"`
	Commentary        bool         `json:"cm,omitempty"`
	AverageFrameRate  string       `json:"afr,omitempty"`
	DeclaredFrameRate string       `json:"dfr,omitempty"`
	Detail            StreamDetail `json:"d,omitempty"`
}

// EncodePlaybackFacts serializes the full planning fact set (including observed
// frame HDR and cadence flags) bound to a file's exact size and modification time.
func EncodePlaybackFacts(f Facts, size, modifiedNS int64) (string, bool) {
	if (f.VideoCodec == "" && f.AudioCodec == "") || f.Duration <= 0 || math.IsNaN(f.Duration) || math.IsInf(f.Duration, 0) || len(f.Streams) > 128 {
		return "", false
	}
	payload := storedPlaybackFacts{
		Version:             playbackFactsCodecVersion,
		DetailVersion:       StreamDetailVersion,
		Size:                size,
		ModifiedNS:          modifiedNS,
		FrameHDRChecked:     f.FrameHDRChecked,
		FrameCadenceChecked: f.FrameCadenceChecked,
		OriginUS:            f.OriginUS,
		TimingKnown:         f.TimingKnown,
		AttachedPicture:     f.AttachedPicture,
		Container:           f.Container,
		VideoCodec:          f.VideoCodec,
		AudioCodec:          f.AudioCodec,
		Width:               f.Width,
		Height:              f.Height,
		Duration:            f.Duration,
		BitRate:             f.BitRate,
	}
	if len(f.Tags) > 0 {
		tags := make(map[string]string, len(f.Tags))
		total := 0
		for k, v := range f.Tags {
			if total+len(k)+len(v) > maxPersistedTagBytes {
				break
			}
			tags[k] = v
			total += len(k) + len(v)
		}
		if len(tags) > 0 {
			payload.Tags = tags
		}
	}
	if len(f.Streams) > 0 {
		payload.Streams = make([]storedPlaybackStream, len(f.Streams))
		for i, s := range f.Streams {
			payload.Streams[i] = storedPlaybackStream{
				Index:             s.Index,
				Type:              s.Type,
				Codec:             s.Codec,
				Language:          s.Language,
				Title:             s.Title,
				Channels:          s.Channels,
				ChannelLayout:     s.ChannelLayout,
				Default:           s.Default,
				Forced:            s.Forced,
				CodecSetupHash:    s.CodecSetupHash,
				CodecSetupSize:    s.CodecSetupSize,
				TimeBase:          s.TimeBase,
				ColorTransfer:     s.ColorTransfer,
				ColorPrimaries:    s.ColorPrimaries,
				HearingImpaired:   s.HearingImpaired,
				Commentary:        s.Commentary,
				AverageFrameRate:  s.Detail.AverageFrameRate,
				DeclaredFrameRate: s.Detail.DeclaredFrameRate,
				Detail:            s.Detail,
			}
		}
	}
	raw, err := json.Marshal(payload)
	if err != nil || len(raw) > MaxPlaybackFactsBytes {
		return "", false
	}
	return string(raw), true
}

// DecodePlaybackFacts restores persisted playback facts only when they match
// the current codec/detail version and the file's exact size and modified time.
func DecodePlaybackFacts(raw string, size, modifiedNS int64) (Facts, bool) {
	if raw == "" || len(raw) > MaxPlaybackFactsBytes {
		return Facts{}, false
	}
	var p storedPlaybackFacts
	if json.Unmarshal([]byte(raw), &p) != nil {
		return Facts{}, false
	}
	if p.Version != playbackFactsCodecVersion || p.DetailVersion != StreamDetailVersion ||
		p.Size != size || p.ModifiedNS != modifiedNS || len(p.Streams) > 128 {
		return Facts{}, false
	}
	if (p.VideoCodec == "" && p.AudioCodec == "") || p.Duration <= 0 || math.IsNaN(p.Duration) || math.IsInf(p.Duration, 0) {
		return Facts{}, false
	}
	f := Facts{
		FrameHDRChecked:     p.FrameHDRChecked,
		FrameCadenceChecked: p.FrameCadenceChecked,
		OriginUS:            p.OriginUS,
		TimingKnown:         p.TimingKnown,
		AttachedPicture:     p.AttachedPicture,
		Container:           p.Container,
		VideoCodec:          p.VideoCodec,
		AudioCodec:          p.AudioCodec,
		Width:               p.Width,
		Height:              p.Height,
		Duration:            p.Duration,
		BitRate:             p.BitRate,
		Tags:                p.Tags,
		Streams:             make([]Stream, len(p.Streams)),
	}
	if f.Tags == nil {
		f.Tags = map[string]string{}
	}
	for i, s := range p.Streams {
		detail := s.Detail
		detail.AverageFrameRate = s.AverageFrameRate
		detail.DeclaredFrameRate = s.DeclaredFrameRate
		f.Streams[i] = Stream{
			Index:           s.Index,
			Type:            s.Type,
			Codec:           s.Codec,
			Language:        s.Language,
			Title:           s.Title,
			Channels:        s.Channels,
			ChannelLayout:   s.ChannelLayout,
			Default:         s.Default,
			Forced:          s.Forced,
			CodecSetupHash:  s.CodecSetupHash,
			CodecSetupSize:  s.CodecSetupSize,
			TimeBase:        s.TimeBase,
			ColorTransfer:   s.ColorTransfer,
			ColorPrimaries:  s.ColorPrimaries,
			HearingImpaired: s.HearingImpaired,
			Commentary:      s.Commentary,
			Detail:          detail,
		}
	}
	return f, true
}
