package settings

import (
	"net/netip"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
)

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

// GeneralSettings is Settings › General.
type GeneralSettings struct {
	// Name is the server's name, shown in every app's server list and to people signing in.
	Name            string `json:"name"`
	BackgroundSpeed string `json:"backgroundSpeed"`
	// UpdateCheck is how the server looks for a new version, once a day and on Check now:
	// "automatic" (Portico's releases), "never", or "address" (UpdateAddress, the owner's own).
	UpdateCheck   string `json:"updateCheck"`
	UpdateAddress string `json:"updateAddress,omitempty"`
	// UpdateChannel chooses which release stream automatic checks follow: "stable" or "nightly".
	UpdateChannel string `json:"updateChannel,omitempty"`
	// AutoInstall automatically downloads, verifies, and installs newer sealed releases when
	// the server is idle (no active playback, live TV viewings, or DVR recordings) and the
	// installation supports in-place self-updating.
	AutoInstall bool `json:"autoInstall"`
	// HeavyWork is when heavy background work runs: see HeavyWorkSettings.
	HeavyWork HeavyWorkSettings `json:"heavyWork"`
}

// The values of UpdateCheck.
const (
	UpdatesAutomatic  = "automatic"
	UpdatesNever      = "never"
	UpdatesOwnAddress = "address"
)

// The values of UpdateChannel.
const (
	UpdateChannelStable  = "stable"
	UpdateChannelNightly = "nightly"
)

// General is the general settings document.
var General = Define("general", GeneralSettings{
	Name:            "Portico",
	BackgroundSpeed: "normal",
	UpdateCheck:     UpdatesAutomatic,
	UpdateChannel:   UpdateChannelStable,
	HeavyWork:       HeavyWorkSettings{Hours: HeavyAnyTime},
}, func(g *GeneralSettings) error {
	g.Name = strings.TrimSpace(g.Name)
	switch g.BackgroundSpeed {
	case "":
		g.BackgroundSpeed = "normal"
	case "gentle", "normal", "fast":
	default:
		return &Invalid{Field: "backgroundSpeed", Message: "Choose Gentle, Normal or Fast."}
	}
	if g.Name == "" || utf8.RuneCountInString(g.Name) > 50 {
		return &Invalid{Field: "name", Message: "Give the server a name of up to 50 characters."}
	}
	switch g.UpdateCheck {
	case UpdatesAutomatic, UpdatesNever:
	case UpdatesOwnAddress:
		u, err := url.Parse(strings.TrimSpace(g.UpdateAddress))
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.Opaque != "" {
			return &Invalid{Field: "updateAddress", Message: "Give the address as http:// or https://."}
		}
		if u.User != nil {
			return &Invalid{Field: "updateAddress", Message: "Leave the username and password out of the update address."}
		}
		if u.Fragment != "" {
			return &Invalid{Field: "updateAddress", Message: "Leave out the part after #."}
		}
		host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
		if host == "localhost" || strings.HasSuffix(host, ".localhost") {
			return &Invalid{Field: "updateAddress", Message: "The update address cannot use a loopback address."}
		}
		if ip, err := netip.ParseAddr(host); err == nil {
			ip = ip.Unmap()
			if why := dialguard.Forbidden(ip); why != "" {
				return &Invalid{Field: "updateAddress", Message: "The update address cannot use " + why + "."}
			}
			if ip.IsPrivate() || cgnatPrefix.Contains(ip) {
				return &Invalid{Field: "updateAddress", Message: "The update address cannot use a private network address."}
			}
		}
		g.UpdateAddress = u.String()
	default:
		return &Invalid{Field: "updateCheck", Message: "Choose Automatically, Never, or your own address."}
	}
	switch g.UpdateChannel {
	case "":
		g.UpdateChannel = UpdateChannelStable
	case UpdateChannelStable, UpdateChannelNightly:
	default:
		return &Invalid{Field: "updateChannel", Message: "Choose Stable or Nightly."}
	}
	return g.HeavyWork.check()
})
