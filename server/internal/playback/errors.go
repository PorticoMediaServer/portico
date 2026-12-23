package playback

import (
	"errors"
	"net/http"
)

// FailureOwner attributes a playback failure to what caused it so server, storage, source,
// media, and policy faults never poison a device's route-compatibility memory.
type FailureOwner string

const (
	OwnerDevice  FailureOwner = "device"
	OwnerMedia   FailureOwner = "media"
	OwnerServer  FailureOwner = "server"
	OwnerStorage FailureOwner = "storage"
	OwnerSource  FailureOwner = "source"
	OwnerPolicy  FailureOwner = "policy"
)

// Structured failure codes shared across streaming, mediaengine, playback, and api.
const (
	CodeConversionStorageFull           = "conversion_storage_full"
	CodeSourceUnreadable                = "source_unreadable"
	CodeSourceUnavailable               = "source_unavailable"
	CodeConverterNotStarted             = "converter_not_started"
	CodeEncoderUnavailable              = "encoder_unavailable"
	CodeFilterUnavailable               = "filter_unavailable"
	CodeDolbyVisionReshapingUnavailable = "dolby_vision_reshaping_unavailable"
	CodeSourceCodecNotDecodable         = "source_codec_not_decodable"
	CodeCopyTimelineUnavailable         = "copy_timeline_unavailable"
	CodeConverterFailed                 = "converter_failed"
	CodeAccountUnavailable              = "account_unavailable"
	CodeConversionUnavailable           = "conversion_unavailable"
	CodeUnsupportedMedia                = "unsupported_media"
	CodeDurationUnsupported             = "hls_duration_unsupported"
)

// Sentinel errors for classified playback failures beyond the original set in engine.go.
var (
	ErrConversionStorageFull           = errors.New("not enough free space to convert this title right now")
	ErrDolbyVisionReshapingUnavailable = errors.New("this server cannot convert this Dolby Vision title for this device")
	ErrSourceCodecNotDecodable         = errors.New("this title's media codec can't be decoded by this server")
	ErrAccountUnavailable              = errors.New("this account is turned off")
)

// ProblemError carries a classified playback failure with its owner, internal code,
// external API code, HTTP status, retryability, and viewer message.
type ProblemError struct {
	Code      string
	APICode   string
	Owner     FailureOwner
	Status    int
	Message   string
	Retryable bool
	// Reroute says another way of playing may still work: the session tries one, and nothing
	// is remembered against the device.
	Reroute bool
	Cause   error
}

func (e *ProblemError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	if e.Cause != nil {
		return e.Cause.Error()
	}
	return e.Code
}

func (e *ProblemError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

// NewProblem constructs a ProblemError from an internal taxonomy code and optional cause.
func NewProblem(code string, cause error) *ProblemError {
	switch code {
	case CodeConversionStorageFull:
		if cause == nil {
			cause = ErrConversionStorageFull
		} else if !errors.Is(cause, ErrConversionStorageFull) {
			cause = errors.Join(ErrConversionStorageFull, cause)
		}
		return &ProblemError{
			Code:      CodeConversionStorageFull,
			APICode:   CodeConversionStorageFull,
			Owner:     OwnerStorage,
			Status:    http.StatusServiceUnavailable,
			Message:   "Not enough free space on this server to convert this title right now. Try again shortly.",
			Retryable: true,
			Cause:     cause,
		}
	case CodeSourceUnreadable, CodeSourceUnavailable:
		if cause == nil {
			cause = ErrSourceUnavailable
		} else if !errors.Is(cause, ErrSourceUnavailable) {
			cause = errors.Join(ErrSourceUnavailable, cause)
		}
		return &ProblemError{
			Code:      code,
			APICode:   CodeSourceUnavailable,
			Owner:     OwnerSource,
			Status:    http.StatusServiceUnavailable,
			Message:   "The file for this title can't be reached right now.",
			Retryable: true,
			Cause:     cause,
		}
	case CodeConverterNotStarted, CodeEncoderUnavailable, CodeFilterUnavailable, CodeConversionUnavailable:
		if cause == nil {
			cause = ErrConversionBroken
		} else if !errors.Is(cause, ErrConversionBroken) {
			cause = errors.Join(ErrConversionBroken, cause)
		}
		return &ProblemError{
			Code:      code,
			APICode:   CodeConversionUnavailable,
			Owner:     OwnerServer,
			Status:    http.StatusInternalServerError,
			Message:   ConversionBroken,
			Retryable: false,
			Cause:     cause,
		}
	case CodeDolbyVisionReshapingUnavailable:
		if cause == nil {
			cause = ErrDolbyVisionReshapingUnavailable
		} else if !errors.Is(cause, ErrDolbyVisionReshapingUnavailable) {
			cause = errors.Join(ErrDolbyVisionReshapingUnavailable, cause)
		}
		return &ProblemError{
			Code:      CodeDolbyVisionReshapingUnavailable,
			APICode:   CodeDolbyVisionReshapingUnavailable,
			Owner:     OwnerServer,
			Status:    http.StatusUnprocessableEntity,
			Message:   "This server cannot convert this Dolby Vision title for this device.",
			Retryable: false,
			Cause:     cause,
		}
	case CodeSourceCodecNotDecodable, CodeUnsupportedMedia:
		if cause == nil {
			cause = ErrSourceCodecNotDecodable
		} else if !errors.Is(cause, ErrSourceCodecNotDecodable) {
			cause = errors.Join(ErrSourceCodecNotDecodable, cause)
		}
		return &ProblemError{
			Code:      code,
			APICode:   CodeUnsupportedMedia,
			Owner:     OwnerMedia,
			Status:    http.StatusUnprocessableEntity,
			Message:   "This title's media codec can't be decoded by this server.",
			Retryable: false,
			Cause:     cause,
		}
	case CodeDurationUnsupported:
		return &ProblemError{
			Code:    code,
			APICode: CodeUnsupportedMedia,
			Owner:   OwnerMedia,
			Status:  http.StatusUnprocessableEntity,
			Message: "This title is too long for this server to convert.",
			Cause:   cause,
		}
	case CodeConverterFailed:
		if cause == nil {
			cause = ErrUnsupported
		}
		return &ProblemError{
			Code:    code,
			APICode: CodeUnsupportedMedia,
			Owner:   OwnerDevice,
			Status:  http.StatusUnprocessableEntity,
			Message: "This title can't be played on this device.",
			Cause:   cause,
		}
	case CodeAccountUnavailable:
		if cause == nil {
			cause = ErrAccountUnavailable
		} else if !errors.Is(cause, ErrAccountUnavailable) {
			cause = errors.Join(ErrAccountUnavailable, cause)
		}
		return &ProblemError{
			Code:      CodeAccountUnavailable,
			APICode:   CodeAccountUnavailable,
			Owner:     OwnerPolicy,
			Status:    http.StatusForbidden,
			Message:   "This account is turned off.",
			Retryable: false,
			Cause:     cause,
		}
	default:
		// A fault nobody classified is the server's: blamed on the device, it would take a
		// working route away from it for hours.
		if cause == nil {
			cause = ErrConversionBroken
		} else if !errors.Is(cause, ErrConversionBroken) {
			cause = errors.Join(ErrConversionBroken, cause)
		}
		return &ProblemError{
			Code:      code,
			APICode:   CodeConversionUnavailable,
			Owner:     OwnerServer,
			Status:    http.StatusServiceUnavailable,
			Message:   "This server had trouble converting this title. Try again in a moment.",
			Retryable: true,
			Cause:     cause,
		}
	}
}

// IsNonDeviceOwner reports whether owner attributes the failure outside the playing device.
// Failures with these owners must never be recorded in device route failure memory.
func IsNonDeviceOwner(owner FailureOwner) bool {
	switch owner {
	case OwnerServer, OwnerStorage, OwnerSource, OwnerMedia, OwnerPolicy:
		return true
	}
	return false
}

// ProblemOf extracts a classified ProblemError when err carries or matches one.
func ProblemOf(err error) (*ProblemError, bool) {
	if err == nil {
		return nil, false
	}
	var prob *ProblemError
	if errors.As(err, &prob) {
		return prob, true
	}
	switch {
	case errors.Is(err, ErrConversionStorageFull):
		return NewProblem(CodeConversionStorageFull, err), true
	case errors.Is(err, ErrSourceUnavailable):
		return NewProblem(CodeSourceUnavailable, err), true
	case errors.Is(err, ErrConversionBroken):
		return NewProblem(CodeConversionUnavailable, err), true
	case errors.Is(err, ErrDolbyVisionReshapingUnavailable):
		return NewProblem(CodeDolbyVisionReshapingUnavailable, err), true
	case errors.Is(err, ErrSourceCodecNotDecodable):
		return NewProblem(CodeSourceCodecNotDecodable, err), true
	case errors.Is(err, ErrAccountUnavailable):
		return NewProblem(CodeAccountUnavailable, err), true
	}
	return nil, false
}

// IsNonDeviceFailure reports whether err represents a server, storage, source, media,
// policy, or capacity failure that must never be recorded against the device.
func IsNonDeviceFailure(err error) bool {
	if err == nil {
		return false
	}
	if prob, ok := ProblemOf(err); ok {
		return IsNonDeviceOwner(prob.Owner)
	}
	return errors.Is(err, ErrConversionBroken) ||
		errors.Is(err, ErrSourceUnavailable) ||
		errors.Is(err, ErrBusy) ||
		errors.Is(err, ErrConversionOff) ||
		errors.Is(err, ErrDisc) ||
		errors.Is(err, ErrUploadFull) ||
		errors.Is(err, ErrConversionStorageFull) ||
		errors.Is(err, ErrDolbyVisionReshapingUnavailable) ||
		errors.Is(err, ErrSourceCodecNotDecodable) ||
		errors.Is(err, ErrAccountUnavailable)
}
