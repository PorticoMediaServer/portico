package hosted

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
)

// ErrRelayDormant reports that Portico Services answered that there is no relay for this
// server. Callers stay dormant without treating this as an error condition.
var ErrRelayDormant = errors.New("portico relay is dormant or unavailable")

// ErrRelayQuotaExceeded reports that this server exhausted its monthly relay transfer quota (403).
var ErrRelayQuotaExceeded = errors.New("portico relay monthly quota exceeded")

// RelayGrantResult is Portico Services' response to POST /v1/servers/{serverId}/relay/grant.
type RelayGrantResult struct {
	Grant        string                 `json:"grant"`
	Relay        relayproto.GrantClaims `json:"relay"`
	RetryAfterMs int64                  `json:"retryAfterMs,omitempty"`
}

// RelayGrant requests a short-lived Ed25519-signed relay tunnel grant from Portico Services.
// A 404 or 409 name_space_missing response returns ErrRelayDormant. A 429 or 503 says nothing
// about whether this server has a relay, so it returns a *BusyError with how long to wait, and a
// tunnel that is already open stays good until its grant runs out. A 403 quota_exceeded response returns ErrRelayQuotaExceeded
// (with Relay.QuotaResetsAt populated when present in the response body).
func (c *Client) RelayGrant(ctx context.Context, serverID string) (RelayGrantResult, error) {
	if err := ctx.Err(); err != nil {
		return RelayGrantResult{}, err
	}
	if serverID == "" {
		serverID = c.o.ServerID
	}
	ctx, cancel := context.WithTimeout(ctx, startTimeout)
	defer cancel()

	var out RelayGrantResult
	err := c.call(ctx, http.MethodPost, "/v1/servers/"+serverID+"/relay/grant", time.Time{}, "", nil, &out)
	if err != nil {
		if errors.Is(err, ErrUnknownServer) {
			return RelayGrantResult{}, ErrRelayDormant
		}
		var refused *RefusedError
		if errors.As(err, &refused) {
			switch {
			case refused.Status == http.StatusNotFound:
				return RelayGrantResult{}, ErrRelayDormant
			case refused.Status == http.StatusConflict && refused.Code == "name_space_missing":
				return RelayGrantResult{}, ErrRelayDormant
			case refused.Status == http.StatusForbidden && refused.Code == "quota_exceeded":
				var detail struct {
					QuotaResetsAt time.Time `json:"quotaResetsAt"`
					Error         struct {
						QuotaResetsAt time.Time `json:"quotaResetsAt"`
					} `json:"error"`
				}
				if json.Unmarshal([]byte(refused.Detail), &detail) == nil {
					if !detail.QuotaResetsAt.IsZero() {
						out.Relay.QuotaResetsAt = detail.QuotaResetsAt
					} else if !detail.Error.QuotaResetsAt.IsZero() {
						out.Relay.QuotaResetsAt = detail.Error.QuotaResetsAt
					}
				}
				return out, ErrRelayQuotaExceeded
			}
		}
		return RelayGrantResult{}, err
	}
	if out.Grant == "" || out.Relay.TunnelAddress == "" {
		return out, ErrRelayDormant
	}
	return out, nil
}
