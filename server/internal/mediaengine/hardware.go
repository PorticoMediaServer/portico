package mediaengine

import (
	"context"
	"slices"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/hardwarefacts"
	"github.com/PorticoMediaServer/portico/server/internal/streaming"
)

// StreamingHardwareDevice is a discovered adapter and only its measured codec cells.
type StreamingHardwareDevice struct {
	ID                              string                       `json:"id"`
	Name                            string                       `json:"name"`
	Method                          string                       `json:"method,omitempty"`
	InUse                           bool                         `json:"inUse"`
	Formats                         []decoder.HardwareFactFormat `json:"formats"`
	Problem                         string                       `json:"problem,omitempty"`
	ToneMappingWithMasteringData    bool                         `json:"toneMappingWithMasteringData"`
	ToneMappingWithoutMasteringData bool                         `json:"toneMappingWithoutMasteringData"`
}

type StreamingHardwareFault struct {
	Reason string `json:"reason"`
	Detail string `json:"detail,omitempty"`
	Remedy string `json:"remedy,omitempty"`
}

// StreamingHardwareState is the owner's Hardware read. Reading never launches a child.
type StreamingHardwareState struct {
	Checking                        bool                         `json:"checking"`
	Devices                         []StreamingHardwareDevice    `json:"devices"`
	Formats                         []decoder.HardwareFactFormat `json:"formats"`
	ToneMappingWithMasteringData    bool                         `json:"toneMappingWithMasteringData"`
	ToneMappingWithoutMasteringData bool                         `json:"toneMappingWithoutMasteringData"`
	LastTest                        *time.Time                   `json:"lastTest,omitempty"`
	LastError                       *StreamingHardwareFault      `json:"lastError,omitempty"`
}

// TestHardware starts one bounded re-test beside serving. Repeated taps share that test.
func (e *Engine) TestHardware() {
	t := e.tools()
	select {
	case <-t.asked:
		e.testHardware(t, true)
	default:
	}
}

func (e *Engine) testHardware(t *toolset, force bool) {
	if t.hardware == nil {
		return
	}
	e.mu.Lock()
	if t.probing {
		e.mu.Unlock()
		return
	}
	t.probing = true
	e.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(e.ctx, 2*time.Minute)
		defer cancel()
		defer func() { e.mu.Lock(); t.probing = false; e.mu.Unlock() }()
		discover := t.hardware.Devices
		if discover == nil {
			discover = decoder.DiscoverHardwareDevices
		}
		devices := discover(ctx)
		if ctx.Err() != nil {
			return
		}
		e.mu.Lock()
		previous := t.devices
		t.devices = devices
		e.mu.Unlock()
		for _, old := range previous {
			found, moved := false, false
			for _, current := range devices {
				if current.ID == old.ID {
					found, moved = true, current.Path != old.Path
				}
			}
			for _, backend := range old.Backends {
				if moved {
					t.hardware.ForgetDevice(backend, old.Path)
				} else if !found {
					decoder.NoteHardwareDeviceStopped(backend, old.Path)
				}
			}
		}
		if !t.converter {
			return
		}
		if force {
			decoder.ForgetPermitIdentity(t.ffmpeg)
			decoder.HardwarePermits().Retire("", "", "")
		}
		probe := t.hardware.Probe
		if force {
			probe = t.hardware.Reprobe
		}
		observedIdentity := ""
		recordIdentity := func(p decoder.HardwareProbe) {
			if observedIdentity == "" && p.Identity != "" {
				observedIdentity = p.Identity
			}
		}
		// Default selectors also cover platforms whose driver cannot name an adapter.
		for _, b := range decoder.HardwareBackends {
			if ctx.Err() != nil {
				return
			}
			recordIdentity(probe(ctx, t.ffmpeg, b, ""))
		}
		for _, d := range devices {
			if d.Path == "" {
				continue
			} // no observed selector: never guess a device number
			for _, b := range d.Backends {
				if ctx.Err() != nil {
					return
				}
				recordIdentity(probe(ctx, t.ffmpeg, b, d.Path))
			}
		}
		e.reconcileToolchainAfterHardwareProbe(ctx, t, observedIdentity, force)
	}()
}

// reconcileToolchainAfterHardwareProbe keeps the installed toolchain's runtime
// identity aligned with freshly measured hardware probes (and refreshes
// graphics filters on explicit re-tests). If the kept toolchain cache or
// runtime libraries drifted from the probed hardware identity, the planner
// would reject every hardware probe as a runtime mismatch and fall back to CPU.
func (e *Engine) reconcileToolchainAfterHardwareProbe(ctx context.Context, t *toolset, observedIdentity string, force bool) {
	if ctx.Err() != nil || observedIdentity == "" || t.ffmpeg == "" {
		return
	}
	installed := decoder.InstalledToolchain()
	if installed == nil {
		return
	}
	if installed.Identity != observedIdentity {
		facts, err := decoder.RefreshToolchainKept(ctx, t.ffmpeg, e.kept)
		if err != nil || facts.Identity == "" {
			return
		}
		e.switching.Lock()
		if e.tools() == t {
			decoder.ConfigureToolchain(facts)
			e.tryGraphics(t, t.ffmpeg, facts)
		}
		e.switching.Unlock()
		return
	}
	if force && e.tools() == t {
		e.tryGraphics(t, t.ffmpeg, *installed)
	}
}

// hardwareCandidates is also what the owner sees selected. A physical choice goes first,
// then all other qualified devices in the detector's backend order, then the processor.
func (e *Engine) hardwareCandidates(ctx context.Context, t *toolset, refresh bool) []decoder.HardwareProbe {
	software := decoder.HardwareProbe{Backend: decoder.BackendSoftware, Available: true, Reason: decoder.ProbeDisabled}
	owner := e.owner()
	if owner.GraphicsDevice == "processor" || t.hardware == nil {
		return []decoder.HardwareProbe{software}
	}
	e.mu.Lock()
	devices := append([]decoder.HardwareDevice(nil), t.devices...)
	e.mu.Unlock()
	var out []decoder.HardwareProbe
	needsRefresh := false
	for _, b := range decoder.HardwareBackends {
		for _, d := range devices {
			if d.Path == "" {
				continue
			}
			for _, p := range t.hardware.KnownDevice(ctx, t.ffmpeg, d.Path) {
				needsRefresh = needsRefresh || p.Reason == decoder.ProbeWarming
				if p.Backend == b && p.Available {
					p.SelectedDeviceID = d.ID
					out = append(out, p)
				}
			}
		}
	}
	defaults := t.hardware.Known(ctx, t.ffmpeg)
	assignedDefault := map[decoder.HardwareBackend]bool{}
	for _, p := range defaults {
		needsRefresh = needsRefresh || p.Reason == decoder.ProbeWarming
		if !p.Available {
			continue
		}
		// Match default-selector probes (VideoToolbox on macOS, Windows QSV/AMF,
		// or a DRM-only NVIDIA fallback) to the first discovered adapter without
		// an explicit path that supports that backend so owners can select it by ID.
		if p.SelectedDeviceID == "" && !assignedDefault[p.Backend] {
			for _, d := range devices {
				if d.Path == "" && slices.Contains(d.Backends, p.Backend) {
					p.SelectedDeviceID = d.ID
					assignedDefault[p.Backend] = true
					break
				}
			}
		}
		out = append(out, p)
	}
	if refresh && (needsRefresh || len(out) == 0 && len(defaults) == 0) {
		e.testHardware(t, false)
	}
	// Stable partition keeps the detector's order within the selected and fallback groups.
	var preferred, others []decoder.HardwareProbe
	for _, p := range out {
		if p.SelectedDeviceID == owner.GraphicsDevice || string(p.Backend) == owner.GraphicsDevice {
			preferred = append(preferred, p)
		} else {
			others = append(others, p)
		}
	}
	out = append(preferred, others...)
	software.Reason = decoder.ProbeEncodeFailed
	return append(out, software)
}

// planWithHardware plans for the first device, in the owner's order, that can do the work.
func (e *Engine) planWithHardware(ctx context.Context, t *toolset, r *streaming.PlanRequest) (streaming.DeliveryPlan, error) {
	return e.planOnDevices(ctx, t, r, streaming.Plan)
}

// planWithHardwareClassified is planWithHardware, keeping why a refused plan was refused.
func (e *Engine) planWithHardwareClassified(ctx context.Context, t *toolset, r *streaming.PlanRequest) (streaming.DeliveryPlan, error) {
	return e.planOnDevices(ctx, t, r, streaming.PlanWithTrace)
}

func (e *Engine) planOnDevices(ctx context.Context, t *toolset, r *streaming.PlanRequest,
	planFor func(streaming.PlanRequest) (streaming.DeliveryPlan, error)) (streaming.DeliveryPlan, error) {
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
		plan, err := planFor(cand)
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

func (e *Engine) HardwareState(ctx context.Context) StreamingHardwareState {
	out := StreamingHardwareState{Devices: []StreamingHardwareDevice{}, Formats: []decoder.HardwareFactFormat{}}
	t := e.tools()
	select {
	case <-t.asked:
	default:
		out.Checking = true
		return out
	}
	e.mu.Lock()
	devices, checking := append([]decoder.HardwareDevice(nil), t.devices...), t.probing
	e.mu.Unlock()
	out.Checking = checking
	if !t.converter {
		out.LastError = &StreamingHardwareFault{Reason: "ffmpeg_unavailable", Detail: t.problem, Remedy: hardwarefacts.Detect().Remedy}
		for _, d := range devices {
			out.Devices = append(out.Devices, StreamingHardwareDevice{ID: d.ID, Name: d.Name,
				Formats: []decoder.HardwareFactFormat{}, Problem: "FFmpeg is not available to test this device."})
		}
		return out
	}
	selected := e.hardwareCandidates(ctx, t, false)[0]
	defaults := t.hardware.Known(ctx, t.ffmpeg)
	assignedDefault := map[decoder.HardwareBackend]bool{}
	var probes []decoder.HardwareProbe
	for _, d := range devices {
		var known []decoder.HardwareProbe
		if d.Path != "" {
			known = t.hardware.KnownDevice(ctx, t.ffmpeg, d.Path)
		} else if len(d.Backends) > 0 {
			for _, b := range d.Backends {
				if assignedDefault[b] {
					continue
				}
				for _, p := range defaults {
					if p.Backend == b {
						known = append(known, p)
						if p.Available {
							assignedDefault[b] = true
						}
						break
					}
				}
			}
		}
		probes = append(probes, known...)
		row := StreamingHardwareDevice{ID: d.ID, Name: d.Name, Formats: []decoder.HardwareFactFormat{}}
		if len(d.Backends) == 0 {
			row.Problem = "The graphics driver does not expose a selector for this physical device; Automatic uses the driver's default."
		} else if d.Path == "" && len(known) == 0 && !out.Checking {
			row.Problem = "The graphics driver does not expose a selector for this physical device; Automatic uses the driver's default."
		}

		for _, p := range known {
			if !p.Available {
				continue
			}
			inUse := selected.Available && selected.Backend == p.Backend &&
				(selected.SelectedDeviceID == d.ID || (selected.SelectedDeviceID == "" && selected.Device == d.Path))
			if row.Method != "" && !inUse {
				continue
			}
			row.Method = string(p.Backend)
			row.InUse = inUse
			row.Formats = decoder.ComposeHardwareFacts(nil, known, "auto", &p).Formats
			row.ToneMappingWithMasteringData = p.ToneMapFilters
			row.ToneMappingWithoutMasteringData = p.ToneMapWithoutMastering
			if row.InUse {
				break
			}
		}
		if row.Method == "" && row.Problem == "" && !out.Checking {
			row.Problem = "This graphics device has not completed a working hardware probe."
			for _, p := range known {
				if failure, ok := decoder.LastProbeFailure(p.Backend, p.Device); ok && failure.Detail != "" {
					row.Problem = failure.Detail
					break
				}
			}
		}
		out.Devices = append(out.Devices, row)
	}
	probes = append(probes, defaults...)
	configured := "auto"
	if e.owner().GraphicsDevice == "processor" {
		configured = "software"
	}
	facts := decoder.ComposeHardwareFacts(devices, probes, configured, &selected)
	out.Formats = facts.Formats
	out.ToneMappingWithMasteringData = selected.ToneMapFilters
	out.ToneMappingWithoutMasteringData = selected.ToneMapWithoutMastering
	if facts.LastTest != 0 {
		at := time.Unix(facts.LastTest, 0).UTC()
		out.LastTest = &at
	}
	if !out.Checking && facts.Fault != nil {
		out.LastError = &StreamingHardwareFault{Reason: facts.Fault.Reason, Detail: facts.Fault.Detail, Remedy: hardwarefacts.Detect().Remedy}
	}
	return out
}
