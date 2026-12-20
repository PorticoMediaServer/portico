package playback

// Streams is the engine set with SetEngine, or nil before it is set.
func (s *Service) Streams() Streams {
	if e := s.engine.Load(); e != nil {
		return e.streams
	}
	return nil
}
