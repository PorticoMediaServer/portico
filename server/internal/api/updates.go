package api

import (
	"errors"
	"net/http"

	"github.com/PorticoMediaServer/portico/server/internal/updates"
)

// Updates: current version, newest release on the configured channel, self-update capability,
// and cryptographically verified in-place installation. Channel and auto-install settings live
// in the `general` settings document.

func (s *Server) updateRoutes() {
	Handle(s, "GET /v1/admin/updates", Owner, func(r *http.Request, _ None) (updates.State, error) {
		return s.updates.State(), nil
	})
	Handle(s, "POST /v1/admin/updates/check", Owner, func(r *http.Request, _ None) (updates.State, error) {
		return s.updates.Check(r.Context()), nil
	})
	Handle(s, "POST /v1/admin/updates/install", Owner, func(r *http.Request, _ None) (updates.State, error) {
		state, err := s.updates.StartInstall(s.updateCtx)
		if err != nil {
			switch {
			case errors.Is(err, updates.ErrUnsupportedInstall):
				return updates.State{}, ErrConflict("update_unsupported", err.Error())
			case errors.Is(err, updates.ErrNoUpdateAvailable):
				return updates.State{}, ErrConflict("no_update_available", err.Error())
			case errors.Is(err, updates.ErrUpdateInProgress):
				return updates.State{}, ErrConflict("update_in_progress", err.Error())
			default:
				return updates.State{}, err
			}
		}
		return state, nil
	}).Status = http.StatusAccepted
}
