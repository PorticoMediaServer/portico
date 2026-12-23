package streaming

import (
	"errors"
	"net/http"
	"strings"
)

// FailureOwner attributes a streaming/planning failure to what caused it.
type FailureOwner string

const (
	OwnerDevice  FailureOwner = "device"
	OwnerMedia   FailureOwner = "media"
	OwnerServer  FailureOwner = "server"
	OwnerStorage FailureOwner = "storage"
	OwnerSource  FailureOwner = "source"
	OwnerPolicy  FailureOwner = "policy"
)

// Additional structured failure codes beyond the converter constants in hls_produce_support.go.
const (
	FailureSourceUnavailable    = "source_unavailable"
	FailureDolbyVisionReshaping = "dolby_vision_reshaping_unavailable"
	FailureAccountUnavailable   = "account_unavailable"
)

// FailureClassification is the structured taxonomy entry for one failure code.
//
// Only a failure owned by the device is remembered against it, and so changes how the title
// is played there for hours. Every code names its owner, and one that is not listed is the
// server's: a fault nobody classified must not take a working route away from a device.
type FailureClassification struct {
	Code      string
	APICode   string
	Owner     FailureOwner
	Status    int
	Message   string
	Retryable bool
	// Reroute says another way of playing may still work although the device is not to blame:
	// the session tries one, and nothing is remembered once it ends.
	Reroute bool
}

// ClassifyFailureCode maps an internal failure code to its owner, HTTP status, API code,
// retryability, and viewer-facing message.
func ClassifyFailureCode(code string) FailureClassification {
	switch code {
	case FailureOutOfSpace:
		return FailureClassification{
			Code:      FailureOutOfSpace,
			APICode:   FailureOutOfSpace,
			Owner:     OwnerStorage,
			Status:    http.StatusServiceUnavailable,
			Message:   "Not enough free space on this server to convert this title right now. Try again shortly.",
			Retryable: true,
		}
	case FailureSourceUnreadable, FailureSourceUnavailable:
		return FailureClassification{
			Code:      code,
			APICode:   FailureSourceUnavailable,
			Owner:     OwnerSource,
			Status:    http.StatusServiceUnavailable,
			Message:   "The file for this title can't be reached right now.",
			Retryable: true,
		}
	case FailureNotStarted, FailureEncoderMissing, FailureFilterMissing:
		return FailureClassification{
			Code:      code,
			APICode:   "conversion_unavailable",
			Owner:     OwnerServer,
			Status:    http.StatusInternalServerError,
			Message:   "This server could not start converting this title. Its owner can find the reason in the server log.",
			Retryable: false,
		}
	case FailureDolbyVisionReshaping:
		return FailureClassification{
			Code:      FailureDolbyVisionReshaping,
			APICode:   FailureDolbyVisionReshaping,
			Owner:     OwnerServer,
			Status:    http.StatusUnprocessableEntity,
			Message:   "This server cannot convert this Dolby Vision title for this device.",
			Retryable: false,
		}
	case FailureDecoderMissing:
		return FailureClassification{
			Code:      FailureDecoderMissing,
			APICode:   "unsupported_media",
			Owner:     OwnerMedia,
			Status:    http.StatusUnprocessableEntity,
			Message:   "This title's media codec can't be decoded by this server.",
			Retryable: false,
		}
	case FailureAccountUnavailable:
		return FailureClassification{
			Code:      FailureAccountUnavailable,
			APICode:   FailureAccountUnavailable,
			Owner:     OwnerPolicy,
			Status:    http.StatusForbidden,
			Message:   "This account is turned off.",
			Retryable: false,
		}
	case FailureDurationUnsupported:
		return FailureClassification{
			Code:      code,
			APICode:   "unsupported_media",
			Owner:     OwnerMedia,
			Status:    http.StatusUnprocessableEntity,
			Message:   "This title is too long for this server to convert.",
			Retryable: false,
		}
	case FailureConverter:
		// The converter ran and refused the output this device was planned: the next play on
		// it is better off starting another way.
		return FailureClassification{
			Code:      code,
			APICode:   "unsupported_media",
			Owner:     OwnerDevice,
			Status:    http.StatusUnprocessableEntity,
			Message:   "This title can't be played on this device.",
			Retryable: false,
		}
	case FailureOutputFolder, FailureSubtitleInput:
		// Any other conversion writes to the same folder and burns in the same subtitle.
		return serverStoppedConverting(code, false)
	default:
		// FailureConverterStopped, FailureCopyTimeline and any code this list does not know.
		return serverStoppedConverting(code, true)
	}
}

func serverStoppedConverting(code string, reroute bool) FailureClassification {
	return FailureClassification{
		Code:      code,
		APICode:   "conversion_unavailable",
		Owner:     OwnerServer,
		Status:    http.StatusServiceUnavailable,
		Message:   "This server had trouble converting this title. Try again in a moment.",
		Retryable: true,
		Reroute:   reroute,
	}
}

// PlanWithTrace is Plan, keeping the evaluated DeliveryPlan trace on refusal errors so
// callers can distinguish server/media blockers from device incompatibility.
func PlanWithTrace(r PlanRequest) (DeliveryPlan, error) {
	plan, err := planDelivery(r.deliveryInput())
	if err != nil {
		return plan, err
	}
	plan.BurnIn = r.BurnIn
	if !r.TranscodingEnabled && (plan.AudioAction == "convert" || plan.VideoAction == "convert") {
		return plan, ErrTranscodingDisabled
	}
	return plan, nil
}

// ClassifyPlanError inspects a refused plan's trace to distinguish server/media blockers
// (missing DV reshaping, missing decoder, missing encoder, missing filter) from device or
// preference refusals. Returns nil when the refusal is a policy or device refusal.
func ClassifyPlanError(plan DeliveryPlan, err error) *FailureClassification {
	if err == nil || errors.Is(err, ErrTranscodingDisabled) || errors.Is(err, ErrQualityUnavailable) {
		return nil
	}
	var refused ErrDeliveryRefused
	if !errors.As(err, &refused) || refused.Code != ReasonNoAdmissibleRoute {
		return nil
	}
	if plan.Trace == nil {
		return nil
	}
	code := planConversionBlocker(plan.Trace.Routes)
	if code == "" {
		return nil
	}
	cls := ClassifyFailureCode(code)
	return &cls
}

func planConversionBlocker(routes []RouteEvaluation) string {
	// Inspect conversion routes from most general (safe fallback / video conversion) to audio conversion.
	for _, want := range []string{
		string(DeliverySafeFallback),
		string(DeliveryVideoConversion),
		string(DeliveryAudioConversion),
	} {
		for _, r := range routes {
			if r.Route != want || r.Admissible {
				continue
			}
			if hasRejection(r.Rejections, RejectClientFailure, RejectTranscodingDisabled) {
				continue
			}
			for _, rej := range r.Rejections {
				switch {
				case rej.Code == RejectDolbyVision && strings.Contains(strings.ToLower(rej.Detail), "reshape"):
					return FailureDolbyVisionReshaping
				case rej.Code == FailureDecoderMissing:
					return FailureDecoderMissing
				case rej.Code == "hdr_tone_mapping_filter_unavailable":
					return FailureFilterMissing
				case rej.Code == RejectServerOutput && strings.Contains(strings.ToLower(rej.Detail), "encoder unavailable"):
					return FailureEncoderMissing
				}
			}
		}
	}
	return ""
}
