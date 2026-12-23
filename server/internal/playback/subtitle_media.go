package playback

import "context"

// SubtitleMediaVisible checks the profile behind a live playback grant now,
// including rating and library limits. A subtitle address never names a path.
func (s *Service) SubtitleMediaVisible(ctx context.Context, grant string) bool {
	found, ok := s.ByGrant(grant)
	if !ok {
		return false
	}
	visible, err := s.db.Visible(ctx, found.Viewer(), found.Item.ID)
	return err == nil && visible
}
