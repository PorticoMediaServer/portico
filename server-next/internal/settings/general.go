package settings

import (
	"net/netip"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

// GeneralSettings is Settings › General.
type GeneralSettings struct {
	// Name is the server's name, shown in every app's server list and to people signing in.
	Name            string `json:"name"`
	BackgroundSpeed string `json:"backgroundSpeed"`
	// UpdateCheck is how the server looks for a new version, once a day and on Check now:
	// "automatic" (Portico's releases), "never", or "address" (UpdateAddress, the owner's own).
	// It only ever tells the owner; nothing is installed.
	UpdateCheck   string `json:"updateCheck"`
	UpdateAddress string `json:"updateAddress,omitempty"`
	// HeavyWork is when heavy background work runs: see HeavyWorkSettings.
	HeavyWork HeavyWorkSettings `json:"heavyWork"`
}

// The values of UpdateCheck.
const (
	UpdatesAutomatic  = "automatic"
	UpdatesNever      = "never"
	UpdatesOwnAddress = "address"
)

// General is the general settings document.
var General = Define("general", GeneralSettings{Name: "Portico", BackgroundSpeed: "normal", UpdateCheck: UpdatesAutomatic,
	HeavyWork: HeavyWorkSettings{Hours: HeavyAnyTime}}, func(g *GeneralSettings) error {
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
	return g.HeavyWork.check()
})
