package api

// CapabilityDocumentSchema is the documented structure of a device's capability document
// (PUT/GET /v1/devices/{id}/capabilities). Only Version and Client.Family are required;
// unknown fields are preserved so newer clients can negotiate with older servers.
type CapabilityDocumentSchema struct {
	// Version is the capability document format version (currently 2).
	Version int `json:"version"`
	// Client identifies the app and device for playback decision tracing.
	Client CapabilityClient `json:"client"`
	// Engines describes the device's media player engines (native and optional mpv).
	Engines *CapabilityEngines `json:"engines,omitempty"`
	// EngineSetting is the viewer's player preference: automatic, native or mpv.
	EngineSetting string `json:"engineSetting,omitempty"`
	// Display reports what dynamic ranges the screen can show.
	Display *CapabilityDisplay `json:"display,omitempty"`
	// AudioOutput reports the current audio output route and channel ceiling.
	AudioOutput *CapabilityAudioOutput `json:"audioOutput,omitempty"`
	// MaxBitrateBps is the device's own stream bitrate ceiling in bits per second.
	MaxBitrateBps int64 `json:"maxBitrateBps,omitempty"`
	// Overrides holds viewer troubleshooting switches that narrow playback planning.
	Overrides *CapabilityOverrides `json:"overrides,omitempty"`
	// AudioDecode lists codecs the app's own music engine decodes directly.
	AudioDecode []CapabilityAudioDecode `json:"audioDecode,omitempty"`
}

// CapabilityClient describes the client app and platform for decision tracing.
type CapabilityClient struct {
	// Family is a short client family identifier such as web, ios, android or roku.
	Family          string `json:"family"`
	Form            string `json:"form,omitempty"`
	Platform        string `json:"platform,omitempty"`
	PlatformVersion string `json:"platformVersion,omitempty"`
	OS              string `json:"os,omitempty"`
	OSVersion       string `json:"osVersion,omitempty"`
	Model           string `json:"model,omitempty"`
	App             string `json:"app,omitempty"`
	AppVersion      string `json:"appVersion,omitempty"`
}

// CapabilityEngines holds the platform's own player and an optional secondary player.
type CapabilityEngines struct {
	// Native is the platform's built-in player.
	Native *CapabilityEngine `json:"native,omitempty"`
	// MPV is an optional secondary player bundled with the app.
	MPV *CapabilityEngine `json:"mpv,omitempty"`
}

// CapabilityEngine describes what one player engine can decode, pass through and render.
type CapabilityEngine struct {
	Name                   string                    `json:"name,omitempty"`
	Version                string                    `json:"version,omitempty"`
	Evidence               string                    `json:"evidence,omitempty"`
	Video                  []CapabilityVideoCodec    `json:"video,omitempty"`
	Audio                  []CapabilityAudioCodec    `json:"audio,omitempty"`
	AudioPassthrough       []CapabilityAudioCodec    `json:"audioPassthrough,omitempty"`
	Transports             []CapabilityTransport     `json:"transports,omitempty"`
	SubtitleRendering      []string                  `json:"subtitleRendering,omitempty"`
	EmbeddedSubtitles      *bool                     `json:"embeddedSubtitles,omitempty"`
	ToneMapsHDR            bool                      `json:"toneMapsHdr,omitempty"`
	EmbeddedAudioSwitching bool                      `json:"embeddedAudioSwitching,omitempty"`
	LiveChannels           bool                      `json:"liveChannels,omitempty"`
	LiveNeedsHLS           bool                      `json:"liveNeedsHls,omitempty"`
}

// CapabilityVideoCodec describes one video codec a player can decode and its limits.
type CapabilityVideoCodec struct {
	Codec                            string                 `json:"codec"`
	Evidence                         string                 `json:"evidence,omitempty"`
	Profiles                         []string               `json:"profiles,omitempty"`
	MaxLevel                         int                    `json:"maxLevel,omitempty"`
	BitDepths                        []int                  `json:"bitDepths,omitempty"`
	MaxWidth                         int                    `json:"maxWidth,omitempty"`
	MaxHeight                        int                    `json:"maxHeight,omitempty"`
	MaxFrameRate                     float64                `json:"maxFrameRate,omitempty"`
	MaxBitrateBps                    int64                  `json:"maxBitrateBps,omitempty"`
	Limits                           []CapabilityVideoLimit `json:"limits,omitempty"`
	DynamicRanges                    []string               `json:"dynamicRanges,omitempty"`
	DolbyVisionProfiles              []int                  `json:"dolbyVisionProfiles,omitempty"`
	DolbyVisionProfile8Compatibility []int                  `json:"dolbyVisionProfile8Compatibility,omitempty"`
	Interlaced                       bool                   `json:"interlaced,omitempty"`
	ChromaSubsampling                []string               `json:"chromaSubsampling,omitempty"`
	FrameRateModes                   []string               `json:"frameRateModes,omitempty"`
	CodecTags                        []string               `json:"codecTags,omitempty"`
}

// CapabilityVideoLimit defines one operating-point ceiling (for example 4K@30 vs 1080p@60).
type CapabilityVideoLimit struct {
	MaxWidth     int     `json:"maxWidth,omitempty"`
	MaxHeight    int     `json:"maxHeight,omitempty"`
	MaxFrameRate float64 `json:"maxFrameRate,omitempty"`
	BitDepths    []int   `json:"bitDepths,omitempty"`
	MaxLevel     int     `json:"maxLevel,omitempty"`
}

// CapabilityAudioCodec describes one audio codec a player decodes or passes through.
type CapabilityAudioCodec struct {
	Codec         string   `json:"codec"`
	Evidence      string   `json:"evidence,omitempty"`
	MaxChannels   int      `json:"maxChannels,omitempty"`
	MaxSampleRate int      `json:"maxSampleRate,omitempty"`
	SampleRates   []int    `json:"sampleRates,omitempty"`
	MaxBitDepth   int      `json:"maxBitDepth,omitempty"`
	Variants      []string `json:"variants,omitempty"`
	ObjectAudio   []string `json:"objectAudio,omitempty"`
}

// CapabilityTransport describes one stream delivery transport and the containers/codecs it takes.
type CapabilityTransport struct {
	// Transport is direct, hls_ts or hls_fmp4.
	Transport  string   `json:"transport"`
	Containers []string `json:"containers,omitempty"`
	Video      []string `json:"video,omitempty"`
	Audio      []string `json:"audio,omitempty"`
}

// CapabilityDisplay reports dynamic ranges supported by the current display.
type CapabilityDisplay struct {
	// DynamicRanges lists any of sdr, hdr10, hdr10plus, hlg and dolby_vision.
	DynamicRanges []string `json:"dynamicRanges,omitempty"`
}

// CapabilityAudioOutput describes where sound leaves the device and its channel limit.
type CapabilityAudioOutput struct {
	// Route is hdmi, arc, earc, optical, spdif, speaker, headphones, bluetooth or airplay.
	Route       string `json:"route,omitempty"`
	MaxChannels int    `json:"maxChannels,omitempty"`
}

// CapabilityOverrides holds viewer troubleshooting switches that restrict playback planning.
type CapabilityOverrides struct {
	ForceStereo        bool `json:"forceStereo,omitempty"`
	DisablePassthrough bool `json:"disablePassthrough,omitempty"`
	DisableHDR         bool `json:"disableHdr,omitempty"`
}

// CapabilityAudioDecode describes one codec decoded directly by the client's music engine.
type CapabilityAudioDecode struct {
	Codec         string   `json:"codec"`
	Via           string   `json:"via,omitempty"`
	Containers    []string `json:"containers,omitempty"`
	MaxSampleRate int      `json:"maxSampleRate,omitempty"`
	SampleRates   []int    `json:"sampleRates,omitempty"`
	MaxChannels   int      `json:"maxChannels,omitempty"`
	MaxBitDepth   int      `json:"maxBitDepth,omitempty"`
}
