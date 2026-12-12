package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// MemberLimits are what the owner or an administrator holds a person's whole account to:
// every profile of it, the main one included, whatever that person sets on their own
// profiles. Only someone who manages the account can change them (PATCH on the member with
// "limits": see MemberLimitsEdit), so nobody lifts their own. Which libraries the account is
// given is beside them on the member.
type MemberLimits struct {
	// HomeOnly: the account works on the home network only. Away from home it cannot sign in
	// and a device already signed in gets no new token; it keeps its sign-in for when it is back.
	HomeOnly bool `json:"homeOnly"`
	// ViewingHours are the times of the week the account may be used, in a named timezone,
	// or null for any time. Outside them it is refused as away from home is, and keeps its
	// sign-in for later. A title playing when the hours end stops within about 17 minutes.
	ViewingHours *auth.ViewingHours `json:"viewingHours"`
	// MaxRatingAge is the highest age rating any profile is shown (13 shows PG-13 and below),
	// or null for no limit. Under a limit a title with no rating is hidden unless
	// AllowUnrated is set. A profile's own limit applies as well: the lower one wins.
	MaxRatingAge *int `json:"maxRatingAge"`
	AllowUnrated bool `json:"allowUnrated"`
	// BlockedLabels are the ids of labels whose titles no profile of the account is shown.
	BlockedLabels []string `json:"blockedLabels"`
	// MaxProfiles is how many profiles the account may have: 1, 2 or 4, or null for the full
	// eight (8 is taken as null). Only the owner changes it, not an administrator. Lowering
	// it removes no profile.
	MaxProfiles *int `json:"maxProfiles"`
	// What the account may do at all. A profile's own switch can only narrow these. The
	// account's Downloads switch is allowDownloads on the member itself.
	AllowWatchTogether bool `json:"allowWatchTogether"`
	// AllowTokens: the account's people may make personal tokens and app passwords.
	AllowTokens bool `json:"allowTokens"`
	// AllowLiveTv: the account may watch Live TV at all, and so record it. Off, no profile of it
	// starts a channel; one already watching carries on to its end, as a profile's own switch does.
	AllowLiveTv bool `json:"allowLiveTv"`
}

func memberLimitsOut(l db.AccountLimits) MemberLimits {
	labels := slices.Clone(l.BlockedLabels)
	if labels == nil {
		labels = []string{}
	}
	var maxAge, maxProf *int
	if l.MaxRatingAge != nil {
		v := *l.MaxRatingAge
		maxAge = &v
	}
	if l.MaxProfiles != nil {
		v := *l.MaxProfiles
		maxProf = &v
	}
	var hours *auth.ViewingHours
	if l.Hours != nil {
		h := auth.ViewingHours{Timezone: l.Hours.Timezone, Windows: make([]auth.ViewingWindow, len(l.Hours.Windows))}
		for i, w := range l.Hours.Windows {
			h.Windows[i] = auth.ViewingWindow{Days: slices.Clone(w.Days), StartMinute: w.StartMinute, EndMinute: w.EndMinute}
		}
		hours = &h
	}
	return MemberLimits{HomeOnly: l.HomeOnly, ViewingHours: hours, MaxRatingAge: maxAge, AllowUnrated: l.AllowUnrated,
		BlockedLabels: labels, MaxProfiles: maxProf,
		AllowWatchTogether: l.AllowWatchTogether, AllowTokens: l.AllowTokens, AllowLiveTv: l.AllowLiveTV}
}

// MemberLimitsEdit changes what an account is held to. Only the fields sent change: one left
// out stays as it is, and null clears a limit that can be cleared (viewingHours,
// maxRatingAge, maxProfiles). blockedLabels, when sent, is the whole list.
type MemberLimitsEdit struct {
	HomeOnly           *bool              `json:"homeOnly,omitempty"`
	ViewingHours       *auth.ViewingHours `json:"viewingHours,omitempty"`
	MaxRatingAge       *int               `json:"maxRatingAge,omitempty"`
	AllowUnrated       *bool              `json:"allowUnrated,omitempty"`
	BlockedLabels      *[]string          `json:"blockedLabels,omitempty"`
	MaxProfiles        *int               `json:"maxProfiles,omitempty"`
	AllowWatchTogether *bool              `json:"allowWatchTogether,omitempty"`
	AllowTokens        *bool              `json:"allowTokens,omitempty"`
	AllowLiveTv        *bool              `json:"allowLiveTv,omitempty"`

	// sent is the edit as it arrived, which alone tells a field left out from one sent as null.
	sent json.RawMessage
}

func (e *MemberLimitsEdit) UnmarshalJSON(raw []byte) error {
	type fields MemberLimitsEdit
	if err := json.Unmarshal(raw, (*fields)(e)); err != nil {
		return err
	}
	e.sent = append(json.RawMessage(nil), raw...)
	return nil
}

// over returns the edit as a change to make by someone with this role: it lays the edit
// over the limits as they are and checks the result.
func (e *MemberLimitsEdit) over(role string) func(db.AccountLimits) (db.AccountLimits, error) {
	return func(current db.AccountLimits) (db.AccountLimits, error) { return e.overlay(role, current) }
}

func (e *MemberLimitsEdit) overlay(role string, current db.AccountLimits) (db.AccountLimits, error) {
	next := memberLimitsOut(current)
	var named map[string]json.RawMessage
	if err := json.Unmarshal(e.sent, &named); err != nil {
		return current, ErrInvalid("Send limits as an object.")
	}
	if _, ok := named["viewingHours"]; ok {
		next.ViewingHours = nil // new hours replace the old whole, timezone included
	}
	if err := json.Unmarshal(e.sent, &next); err != nil {
		return current, ErrInvalid("These limits could not be read.")
	}
	if next.ViewingHours != nil && len(next.ViewingHours.Windows) == 0 {
		next.ViewingHours = nil // no windows is any time
	}
	if next.MaxProfiles != nil && *next.MaxProfiles == db.MaxProfiles {
		next.MaxProfiles = nil // the full count is no lower limit
	}
	// How many profiles an account may have is the owner's to lower, nobody else's.
	was, now := current.MaxProfiles, next.MaxProfiles
	if role != "owner" && ((was == nil) != (now == nil) || was != nil && *was != *now) {
		return current, ErrNotPermitted()
	}
	return memberLimitsIn(next)
}

// memberLimitsIn checks limits before they are kept.
func memberLimitsIn(l MemberLimits) (db.AccountLimits, error) {
	var none db.AccountLimits
	switch {
	case l.ViewingHours != nil && !l.ViewingHours.Valid():
		return none, ErrField("limits.viewingHours", "Name a timezone (such as America/Halifax) and give up to 64 windows, each with days 0 to 6 and a start and end in minutes after midnight.")
	case l.MaxRatingAge != nil && (*l.MaxRatingAge < 0 || *l.MaxRatingAge > maxRatingAge):
		return none, ErrField("limits.maxRatingAge", "Use an age from 0 to 21, or null for no limit.")
	case len(l.BlockedLabels) > maxRestrictionEntries:
		return none, ErrField("limits.blockedLabels", "That is too many labels.")
	case l.MaxProfiles != nil && *l.MaxProfiles != 1 && *l.MaxProfiles != 2 && *l.MaxProfiles != 4:
		return none, ErrField("limits.maxProfiles", "Choose 1, 2 or 4, or null for the full eight.")
	}
	return db.AccountLimits{HomeOnly: l.HomeOnly, Hours: l.ViewingHours, MaxRatingAge: l.MaxRatingAge, AllowUnrated: l.AllowUnrated,
		BlockedLabels: l.BlockedLabels, MaxProfiles: l.MaxProfiles,
		AllowWatchTogether: l.AllowWatchTogether, AllowTokens: l.AllowTokens, AllowLiveTV: l.AllowLiveTv}, nil
}

// accountLimitRefusal turns the two ways an account's limits stop a sign-in, a renewal, a
// choice of profile or a key into their answers, wherever they came from. Both keep the
// sign-in the device holds, so an app shows the reason and tries again later.
func (s *Server) accountLimitRefusal(r *http.Request, err error) error {
	switch {
	case errors.Is(err, db.ErrAccountUnavailable):
		return refusal(http.StatusForbidden, "account_unavailable", "This account is turned off.", false)
	case errors.Is(err, db.ErrOutsideHours):
		return refusal(http.StatusForbidden, "outside_viewing_hours", "Viewing hours have ended for this account.", false)
	case errors.Is(err, db.ErrAwayFromHome):
		message := "This account can only be used on the home network."
		if s.networks().ThroughUnlistedProxy(r) {
			// At home behind a proxy the owner has not listed, everyone counts as away.
			message += " If you are at home, ask the server's owner to add its proxy under Remote access."
		}
		return refusal(http.StatusForbidden, "away_from_home", message, false)
	}
	return err
}
