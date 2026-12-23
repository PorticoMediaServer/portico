package streaming

import (
	"errors"
	"log"
	"strings"
	"syscall"

	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/subtitles"
)

// Failures of the server's own around a converter, not of the film or of what the device
// was given. Each has its own code so that none is mistaken for a converter that refused
// the output it was asked for (FailureConverter), the one failure of a conversion that says
// something about the route.
const (
	// FailureOutputFolder is a conversion folder or playlist that could not be written.
	FailureOutputFolder = "conversion_output_unwritable"
	// FailureSubtitleInput is a subtitle to burn in or offer that could not be read out of
	// its file in time.
	FailureSubtitleInput = "subtitle_input_unavailable"
	// FailureDurationUnsupported is a title longer than a playlist may list.
	FailureDurationUnsupported = "hls_duration_unsupported"
)

// sourceFault marks an error of the source itself: its file changed, or it can no longer be
// read. The step that failed knows this; the converter's words do not say it reliably.
type sourceFault struct{ error }

func (e *sourceFault) Unwrap() error { return e.error }

func asSourceFault(err error) error {
	if err == nil {
		return nil
	}
	return &sourceFault{err}
}

func isSourceFault(err error) bool {
	var fault *sourceFault
	return errors.As(err, &fault)
}

// runFailureCode names why a converter's run failed. What the failing step knows comes
// first; the converter's own output is read only when nothing else says.
func runFailureCode(err error, diagnostic string, remoteInput subtitles.WindowInput) string {
	var refused *notStarted
	switch {
	case errors.As(err, &refused):
		return FailureNotStarted
	case isSourceFault(err), sourceLost(remoteInput):
		return FailureSourceUnreadable
	}
	return classifyConverterFailure(diagnostic)
}

// outputFailureCode names a failure to write or publish converted output. Output whose
// initialization changed is the converter's doing; anything else is the folder's.
func outputFailureCode(err error) string {
	switch {
	case errors.Is(err, syscall.ENOSPC):
		return FailureOutOfSpace
	case errors.Is(err, errMP4InitChanged):
		return FailureConverter
	}
	return FailureOutputFolder
}

// hardwarePermitCell is the adapter a plan's hardware encode takes a session slot of.
func hardwarePermitCell(binary string, plan *DeliveryPlan) decoder.PermitCell {
	return decoder.PermitCell{Identity: decoder.PermitIdentity(binary), Backend: decoder.HardwareBackend(plan.HardwareBackend), Device: plan.HardwareDevice}
}

// hardwareRunError is a run's error, or errHardwarePermitUnavailable when the driver refused
// the run for having no encoder session left. It is asked while the run still holds its slot,
// so the sessions counted beside it are the ones the driver was running.
func hardwareRunError(cell decoder.PermitCell, err error, diagnostic string) error {
	if err == nil || cell.Backend == "" || !decoder.HardwarePermits().RefusedBusy(cell, diagnostic) {
		return err
	}
	log.Printf("Hardware encoder %s has no session free; this conversion runs in software for now", cell.Backend)
	return errHardwarePermitUnavailable
}

// unreadableSourceLine says a line of the converter's output is about its input being out of
// reach: it could not be opened, or reading it failed at the disk or network. FFmpeg says
// "Invalid data found when processing input" for any packet a filter, decoder or container
// rejects, and names folders of its own when it cannot write, so the words alone say nothing.
func unreadableSourceLine(line string) bool {
	if strings.Contains(line, "error opening input") {
		return true
	}
	return strings.Contains(line, "input/output error") &&
		(strings.Contains(line, "error during demuxing") || strings.Contains(line, "error while reading") || strings.Contains(line, "error reading"))
}

func namesUnreadableSource(diagnostic string) bool {
	for _, line := range strings.Split(strings.ToLower(diagnostic), "\n") {
		if unreadableSourceLine(line) {
			return true
		}
	}
	return false
}
