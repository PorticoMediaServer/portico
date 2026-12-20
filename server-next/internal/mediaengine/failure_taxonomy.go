package mediaengine

import (
	"context"
	"errors"
	"fmt"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func (e *Engine) planWithHardwareClassified(ctx context.Context, t *toolset, r *streaming.PlanRequest) (streaming.DeliveryPlan, error) {
	var first streaming.DeliveryPlan
	var firstErr error
	var chosen decoder.HardwareProbe
	for n, p := range e.hardwareCandidates(ctx, t, true) {
		probe := p
		if r.Settings.SoftwareDecode {
			probe.DecodeCodecs = nil
		}
		cand := *r
		cand.Hardware = probe
		plan, err := streaming.PlanWithTrace(cand)
		if n == 0 || err == nil {
			first, firstErr, chosen = plan, err, probe
		}
		if err == nil && (plan.VideoAction != "convert" || plan.HardwareBackend != "" && plan.HardwareBackend != "software") {
			r.Hardware = probe
			return plan, nil
		}
	}
	r.Hardware = chosen
	return first, firstErr
}

func classifyPlanError(plan streaming.DeliveryPlan, err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, streaming.ErrTranscodingDisabled):
		return playback.ErrConversionOff
	case errors.Is(err, streaming.ErrQualityUnavailable):
		return &playback.Invalid{Field: "quality", Message: "This is not a quality this title offers."}
	}
	if cls := streaming.ClassifyPlanError(plan, err); cls != nil {
		return playback.NewProblem(cls.Code, err)
	}
	return playback.ErrUnsupported
}

func mapStreamStartError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, streaming.ErrConversionCapacity):
		return playback.ErrBusy
	case errors.Is(err, streaming.ErrConversionSpace):
		return playback.NewProblem(playback.CodeConversionStorageFull, err)
	case errors.Is(err, streaming.ErrSourceUnavailable), errors.Is(err, streaming.ErrSourceChanged):
		return playback.NewProblem(playback.CodeSourceUnavailable, err)
	case errors.Is(err, streaming.ErrNoConverter):
		return playback.ErrConversionOff
	case errors.Is(err, streaming.ErrIncompatible):
		return playback.ErrUnsupported
	default:
		return err
	}
}

func mapStreamReadyError(status streaming.StreamStatus, hasStatus bool, err error) error {
	if hasStatus && status.Failure != nil {
		cls := streaming.ClassifyFailureCode(status.Failure.Code)
		if cls.Owner != streaming.OwnerDevice {
			return playback.NewProblem(cls.Code, err)
		}
	}
	return fmt.Errorf("%w: %v", playback.ErrUnsupported, err)
}

func applyStreamFailure(out *playback.Stream, code string) {
	if code == "" {
		return
	}
	cls := streaming.ClassifyFailureCode(code)
	out.ProblemCode = cls.Code
	out.ProblemOwner = playback.FailureOwner(cls.Owner)
	if cls.Owner != streaming.OwnerDevice {
		out.ProblemMessage = cls.Message
		out.Problem = cls.Message
	}
}
