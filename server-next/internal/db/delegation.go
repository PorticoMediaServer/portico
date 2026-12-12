package db

import (
	"slices"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
)

// AccountCaps is the capability ceiling of an account or invitation used to enforce
// monotonic delegation: a non-owner administrator can never create, edit, read codes of,
// or manage an account or invitation whose capabilities exceed their own.
type AccountCaps struct {
	AllLibraries   bool
	Libraries      []string
	AllowDownloads bool
	AllowDVR       bool
	Limits         AccountLimits
}

// Caps returns the account's capability ceiling.
func (m Member) Caps() AccountCaps {
	return AccountCaps{
		AllLibraries:   m.AllLibraries,
		Libraries:      m.Libraries,
		AllowDownloads: m.AllowDownloads,
		AllowDVR:       m.AllowDVR,
		Limits:         m.Limits,
	}
}

// Caps returns the invitation's capability ceiling. Invitations never grant AllowDVR.
func (i Invitation) Caps() AccountCaps {
	return AccountCaps{
		AllLibraries:   i.AllLibraries,
		Libraries:      i.Libraries,
		AllowDownloads: i.AllowDownloads,
		Limits:         i.Limits,
	}
}

// CapsWithin reports whether target's capabilities are a subset of actor's capabilities
// (Cap(target) <= Cap(actor)). Owners are unrestricted and bypass this check at call sites.
func CapsWithin(target, actor AccountCaps) bool {
	if !actor.AllLibraries {
		if target.AllLibraries {
			return false
		}
		for _, lib := range target.Libraries {
			if !slices.Contains(actor.Libraries, lib) {
				return false
			}
		}
	}
	if target.AllowDownloads && !actor.AllowDownloads {
		return false
	}
	if target.AllowDVR && !actor.AllowDVR {
		return false
	}
	return limitsWithin(target.Limits, actor.Limits)
}

func limitsWithin(target, actor AccountLimits) bool {
	if target.AllowLiveTV && !actor.AllowLiveTV {
		return false
	}
	if target.AllowWatchTogether && !actor.AllowWatchTogether {
		return false
	}
	if target.AllowTokens && !actor.AllowTokens {
		return false
	}
	if actor.HomeOnly && !target.HomeOnly {
		return false
	}
	if actor.MaxRatingAge != nil {
		if target.MaxRatingAge == nil || *target.MaxRatingAge > *actor.MaxRatingAge {
			return false
		}
		if !actor.AllowUnrated && target.AllowUnrated {
			return false
		}
	}
	for _, label := range actor.BlockedLabels {
		if !slices.Contains(target.BlockedLabels, label) {
			return false
		}
	}
	if effectiveMaxProfiles(target.MaxProfiles) > effectiveMaxProfiles(actor.MaxProfiles) {
		return false
	}
	return ViewingHoursWithin(target.Hours, actor.Hours)
}

func effectiveMaxProfiles(limit *int) int {
	if limit == nil {
		return MaxProfiles
	}
	return *limit
}

const minutesPerWeek = 7 * 1440

// ViewingHoursWithin reports whether target is open only at times when actor is also open.
func ViewingHoursWithin(target, actor *auth.ViewingHours) bool {
	if actor == nil || len(actor.Windows) == 0 {
		return true
	}
	if !actor.Valid() {
		return false
	}
	actorMask := viewingHoursMask(actor)
	if target == nil || len(target.Windows) == 0 {
		for _, open := range actorMask {
			if !open {
				return false
			}
		}
		return true
	}
	if !target.Valid() {
		return false
	}
	targetMask := viewingHoursMask(target)
	if actor.Timezone == target.Timezone {
		for m, open := range targetMask {
			if open && !actorMask[m] {
				return false
			}
		}
		return true
	}
	locA, errA := time.LoadLocation(actor.Timezone)
	locT, errT := time.LoadLocation(target.Timezone)
	if errA != nil || errT != nil {
		return false
	}
	for _, shift := range offsetDiffMinutes(locA, locT) {
		for m, open := range targetMask {
			if open && !actorMask[(m+shift)%minutesPerWeek] {
				return false
			}
		}
	}
	return true
}

func viewingHoursMask(h *auth.ViewingHours) [minutesPerWeek]bool {
	var mask [minutesPerWeek]bool
	if h == nil || len(h.Windows) == 0 {
		for i := range mask {
			mask[i] = true
		}
		return mask
	}
	for _, w := range h.Windows {
		for _, d := range w.Days {
			if d < 0 || d > 6 {
				continue
			}
			base := d * 1440
			if w.StartMinute < w.EndMinute {
				for m := w.StartMinute; m < w.EndMinute && m < 1440; m++ {
					mask[base+m] = true
				}
			} else {
				for m := w.StartMinute; m < 1440; m++ {
					mask[base+m] = true
				}
				next := ((d + 1) % 7) * 1440
				for m := 0; m < w.EndMinute && m < 1440; m++ {
					mask[next+m] = true
				}
			}
		}
	}
	return mask
}

// offsetDiffMinutes returns all distinct minute offsets (offset(locA) - offset(locT))
// modulo minutesPerWeek observed across a full year (covering standard and DST periods).
func offsetDiffMinutes(locA, locT *time.Location) []int {
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	seen := map[int]bool{}
	var diffs []int
	for step := range 366 * 4 {
		t := base.Add(time.Duration(step) * 6 * time.Hour)
		_, offA := t.In(locA).Zone()
		_, offT := t.In(locT).Zone()
		diffSec := offA - offT
		lo := diffSec / 60
		hi := lo
		if diffSec%60 != 0 {
			if diffSec > 0 {
				hi = lo + 1
			} else {
				lo = hi - 1
			}
		}
		for _, d := range []int{lo, hi} {
			mod := ((d % minutesPerWeek) + minutesPerWeek) % minutesPerWeek
			if !seen[mod] {
				seen[mod] = true
				diffs = append(diffs, mod)
			}
		}
	}
	return diffs
}

func cloneAccountLimits(l AccountLimits) AccountLimits {
	out := l
	if l.MaxRatingAge != nil {
		v := *l.MaxRatingAge
		out.MaxRatingAge = &v
	}
	if l.MaxProfiles != nil {
		v := *l.MaxProfiles
		out.MaxProfiles = &v
	}
	if l.BlockedLabels != nil {
		out.BlockedLabels = slices.Clone(l.BlockedLabels)
	}
	if l.Hours != nil {
		h := auth.ViewingHours{Timezone: l.Hours.Timezone, Windows: make([]auth.ViewingWindow, len(l.Hours.Windows))}
		for i, w := range l.Hours.Windows {
			h.Windows[i] = auth.ViewingWindow{Days: slices.Clone(w.Days), StartMinute: w.StartMinute, EndMinute: w.EndMinute}
		}
		out.Hours = &h
	}
	return out
}

func filterVisibleLibraries(libs, allowed []string) []string {
	out := make([]string, 0, len(libs))
	for _, lib := range libs {
		if slices.Contains(allowed, lib) {
			out = append(out, lib)
		}
	}
	return out
}
