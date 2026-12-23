package dvr

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// RuleAiring is one airing a series rule would record, on the channel it would be recorded
// from, and whether that airing is booked already.
type RuleAiring struct {
	Programme db.GuideProgramme
	Channel   db.LiveChannel
	Booked    bool
	ended     bool // booked, and over without a recording
}

// RuleAirings lists what a rule records over the next 14 days: its airings in the guide, new
// ones only if it asks, leaving out episodes it already has (in recordings, TV libraries, or
// pruned history), each on the preferred channel (HD first, then channel number) using
// batched queries instead of per-airing N+1 lookups. An episode which airs several times is
// there each time: Repeats leaves out all but the first that is recorded.
func (s *Service) RuleAirings(ctx context.Context, rule db.RecordingRule, now time.Time) ([]RuleAiring, error) {
	airings, err := s.db.GuideAirings(ctx, rule.SeriesKey, rule.Title, now, now.AddDate(0, 0, 14), 2000)
	if err != nil {
		return nil, err
	}
	if len(airings) == 0 {
		return nil, nil
	}
	recorded, err := s.db.RecordedEpisodes(ctx, rule.SeriesKey, rule.Title)
	if err != nil {
		return nil, err
	}
	var filtered []db.GuideProgramme
	seenGuideKeys := map[db.GuideKeyPair]bool{}
	var guideKeys []db.GuideKeyPair
	for _, p := range airings {
		if rule.NewOnly && p.Flags&live.FlagNew == 0 {
			continue
		}
		if p.Season != nil && p.Episode != nil && recorded[db.EpisodeKey{Season: *p.Season, Episode: *p.Episode}] {
			continue
		}
		filtered = append(filtered, p)
		gk := db.GuideKeyPair{SourceID: p.SourceID, GuideKey: p.GuideKey}
		if !seenGuideKeys[gk] {
			seenGuideKeys[gk] = true
			guideKeys = append(guideKeys, gk)
		}
	}
	if len(filtered) == 0 {
		return nil, nil
	}
	channelsByKey, err := s.db.ChannelsForListingsBatch(ctx, guideKeys)
	if err != nil {
		return nil, err
	}
	type picked struct {
		p db.GuideProgramme
		c db.LiveChannel
	}
	var picks []picked
	var airingKeys []db.AiringKey
	seenAirings := map[db.AiringKey]bool{}
	for _, p := range filtered {
		channels := channelsByKey[db.GuideKeyPair{SourceID: p.SourceID, GuideKey: p.GuideKey}]
		for _, c := range channels {
			if c.SourceID != rule.SourceID || rule.ChannelID != 0 && c.ID != rule.ChannelID {
				continue
			}
			picks = append(picks, picked{p: p, c: c})
			ak := db.AiringKey{ChannelID: c.ID, ProgrammeKey: p.ProgrammeKey}
			if !seenAirings[ak] {
				seenAirings[ak] = true
				airingKeys = append(airingKeys, ak)
			}
			break // one airing of a programme is recorded once, on the preferred (HD/number) channel
		}
	}
	if len(picks) == 0 {
		return nil, nil
	}
	states, err := s.db.AiringRecordingsBatch(ctx, airingKeys)
	if err != nil {
		return nil, err
	}
	out := make([]RuleAiring, 0, len(picks))
	for _, item := range picks {
		state, exists := states[db.AiringKey{ChannelID: item.c.ID, ProgrammeKey: item.p.ProgrammeKey}]
		out = append(out, RuleAiring{
			Programme: item.p,
			Channel:   item.c,
			Booked:    exists && state != db.RecordingCancelled,
			ended:     state == db.RecordingFailed || state == db.RecordingSkipped,
		})
	}
	return out, nil
}

// Repeats remembers the episodes chosen from a rule's airings, in the order they air.
type Repeats map[db.EpisodeKey]bool

// Choose says whether an airing is to be recorded: its episode has not been chosen before. An
// airing which failed or was skipped leaves its episode to the next.
func (chosen Repeats) Choose(a RuleAiring) bool {
	if a.Programme.Season == nil || a.Programme.Episode == nil {
		return true
	}
	key := db.EpisodeKey{Season: *a.Programme.Season, Episode: *a.Programme.Episode}
	if a.ended {
		return true
	}
	if chosen[key] {
		return false
	}
	chosen[key] = true
	return true
}

func (s *Service) followRule(ctx context.Context, rule db.RecordingRule, now time.Time) error {
	profile, err := s.db.ProfileNames(ctx, rule.ProfileID)
	if err != nil {
		return err
	}
	v, err := s.db.DvrRuleViewer(ctx, profile.PublicID)
	if errors.Is(err, db.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	lv, err := s.db.ViewerLive(ctx, v)
	if err != nil {
		return err
	}
	if !lv.Record || !lv.LiveTV {
		return nil
	}
	airings, err := s.RuleAirings(ctx, rule, now)
	if err != nil {
		return err
	}
	opts := s.options()
	chosen := Repeats{}
	for _, a := range airings {
		if a.Booked {
			chosen.Choose(a)
			continue // booked already: nothing to write
		}
		p, c := a.Programme, a.Channel
		if lv.MaxAge != nil && p.RatingAge != nil && *p.RatingAge > *lv.MaxAge {
			continue
		}
		visible, err := s.db.LiveChannelByID(ctx, v, c.PublicID)
		if errors.Is(err, db.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if visible.Audience == "owner" && !lv.Owner {
			continue
		}
		if !chosen.Choose(a) {
			continue
		}
		b := db.Booking{ProfileID: rule.ProfileID, ProfileName: profile.Name, ProfilePub: profile.PublicID, RuleID: rule.ID, ChannelID: c.ID,
			ChannelName: c.Name, ProgrammeKey: p.ProgrammeKey, SeriesKey: p.SeriesKey, Title: p.Title, EpisodeTitle: p.EpisodeTitle,
			Season: p.Season, Episode: p.Episode, Details: p.Summary, Rating: p.Rating, RatingAge: p.RatingAge, StartsAt: p.StartsAt,
			EndsAt: p.EndsAt, PadBefore: opts.PadBefore,
			PadAfter: opts.PadAfter, Priority: rule.Priority, Now: now}
		if rule.PadBefore != nil {
			b.PadBefore = *rule.PadBefore
		}
		if rule.PadAfter != nil {
			b.PadAfter = *rule.PadAfter
		}
		if _, _, err := s.db.BookAiring(ctx, b); err != nil {
			return err
		}
	}
	return nil
}

// follow moves each upcoming booking with its programme when the guide has moved it, by the
// guide's own key, and marks one the guide no longer lists, which is then never recorded:
// a different programme is never recorded in its place.
func (s *Service) follow(ctx context.Context, now time.Time) error {
	upcoming, err := s.db.Upcoming(ctx, now.AddDate(0, 0, 15))
	if err != nil {
		return err
	}
	for _, r := range upcoming {
		if r.State != db.RecordingScheduled || r.ChannelID == 0 {
			continue
		}
		source, key, err := s.db.ChannelListings(ctx, r.ChannelID)
		if err != nil || source == 0 {
			continue
		}
		p, err := s.db.GuideProgrammeByKey(ctx, source, key, r.ProgrammeKey, r, now)
		switch {
		case errors.Is(err, db.ErrNotFound):
			if r.InGuide {
				err = s.db.MoveBooking(ctx, r.ID, r.ProgrammeKey, r.StartsAt, r.EndsAt, false, now)
			} else {
				err = nil
			}
		case err == nil && (!r.InGuide || p.ProgrammeKey != r.ProgrammeKey || !p.StartsAt.Equal(r.StartsAt) || !p.EndsAt.Equal(r.EndsAt)):
			err = s.db.MoveBooking(ctx, r.ID, p.ProgrammeKey, p.StartsAt, p.EndsAt, true, now)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// scanLibrary runs one Recorded TV scan at a time, coalescing concurrent callers so
// simultaneous recording completions or bulk Keep() deletions trigger at most one follow-up
// scan instead of concurrent scan storms.
func (s *Service) scanLibrary(ctx context.Context, lib db.Library) error {
	s.scanMu.Lock()
	if s.scanBusy {
		ch := make(chan error, 1)
		s.scanWaiting = append(s.scanWaiting, ch)
		s.scanMu.Unlock()
		select {
		case err := <-ch:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	s.scanBusy = true
	s.scanMu.Unlock()

	runOne := func(c context.Context) error {
		if s.ScanLibrary != nil {
			return s.ScanLibrary(c, lib)
		}
		_, err := s.scanner.Scan(c, lib)
		return err
	}

	firstErr := runOne(ctx)
	for {
		s.scanMu.Lock()
		waiters := s.scanWaiting
		if len(waiters) == 0 {
			s.scanBusy = false
			s.scanMu.Unlock()
			return firstErr
		}
		s.scanWaiting = nil
		stopping := s.stopping.Load()
		s.scanMu.Unlock()
		if stopping {
			for _, ch := range waiters {
				ch <- context.Canceled
			}
			continue
		}
		followCtx := s.stopCtx
		if followCtx == nil {
			followCtx = context.WithoutCancel(ctx)
		}
		err := runOne(followCtx)
		for _, ch := range waiters {
			ch <- err
		}
	}
}

// Rescan scans the Recorded TV library, so a deleted recording's title goes with its file.
func (s *Service) Rescan(ctx context.Context) {
	lib, err := s.Library(ctx)
	if err == nil {
		err = s.scanLibrary(ctx, lib)
	}
	if err != nil && ctx.Err() == nil {
		s.log.Warn("scanning Recorded TV failed", "error", err)
	}
}

// ErrFileKept is a recording whose file could not be deleted, so the recording stays too.
var ErrFileKept = errors.New("the recording's file could not be deleted")

// Delete removes a recording: its file and the guide's details beside it, then its row, and
// scans the library so its title goes too. Whoever plays it is stopped by the caller.
func (s *Service) Delete(ctx context.Context, r db.Recording) error {
	return s.deleteRecord(ctx, r, true)
}

func (s *Service) deleteRecord(ctx context.Context, r db.Recording, rescan bool) error {
	var done chan struct{}
	var activeFolder string
	s.mu.Lock()
	if run := s.running[r.ID]; run != nil {
		activeFolder = run.folder
		done = run.done
		run.byHand.Store(true)
		run.deleted.Store(true)
		run.stop()
		if run.cancelPost != nil {
			run.cancelPost()
		}
	}
	s.mu.Unlock()
	if done != nil {
		<-done
	}
	if r.ItemID == 0 {
		if latest, err := s.db.Recording(ctx, r.PublicID); err == nil && latest.ItemID != 0 {
			r.ItemID = latest.ItemID
		}
	}
	if r.ItemID != 0 && s.Deleted != nil {
		s.Deleted(ctx, r.ItemID)
	}
	if err := s.removeFilesIn(r, activeFolder); err != nil {
		// Without its row the file would come back as a title nobody recorded.
		if current, readErr := s.db.Recording(ctx, r.PublicID); readErr == nil && current.State == db.RecordingRecording {
			s.finishRecording(context.WithoutCancel(ctx), current, db.RecordingPartial, "Stopped by hand", s.now())
		}
		return fmt.Errorf("%w: %w", ErrFileKept, err)
	}
	if err := s.db.DeleteRecording(ctx, r.ID); err != nil {
		return err
	}
	s.mu.Lock()
	delete(s.again, r.ID)
	s.mu.Unlock()
	if rescan {
		go s.Rescan(context.WithoutCancel(ctx))
	}
	return nil
}

// discardEmpty ends a recording that captured nothing as failed, removes its empty file and
// the guide's details beside it, and unlinks and drops the title a scan may already have made.
func (s *Service) discardEmpty(ctx context.Context, r db.Recording, why string) {
	if why == "" {
		why = "Nothing came from the source"
	}
	if err := s.removeFilesIn(r, ""); err != nil {
		s.log.Warn("the empty file of a recording could not be removed", "error", err)
	}
	if current, err := s.db.Recording(ctx, r.PublicID); err == nil && current.ItemID != 0 {
		if s.Deleted != nil {
			s.Deleted(ctx, current.ItemID)
		}
		s.db.RecordingTitle(ctx, r.ID, 0)
	}
	s.finishRecording(ctx, r, db.RecordingFailed, why, s.now())
	go s.Rescan(ctx)
}

// files are a recording's file and the guide's details beside it, where Delete removes them.
func (s *Service) files(r db.Recording) ([]string, error) {
	dir, name := Layout(r)
	var paths []string
	if r.ItemID != 0 {
		var err error
		paths, err = s.db.RecordingFilePaths(context.Background(), r.ItemID, dir, name)
		if err != nil {
			return nil, err
		}
	}
	if len(paths) == 0 {
		s.mu.Lock()
		active := s.running[r.ID]
		s.mu.Unlock()
		if active != nil && active.folder != "" {
			paths = []string{filepath.Join(active.folder, filepath.FromSlash(dir), name)}
		} else {
			lib, err := s.Library(context.Background())
			if err != nil {
				return nil, err
			}
			// A finished recording may not have a title yet. Its exact booking-derived
			// name can still be found under the library's retained recording folders.
			for _, root := range lib.Paths {
				paths = append(paths, filepath.Join(root.Path, filepath.FromSlash(dir), name))
			}
		}
	}
	var files []string
	for _, path := range paths {
		files = append(files, path, strings.TrimSuffix(path, filepath.Ext(path))+".nfo")
	}
	return files, nil
}

// removeFilesIn removes a recording's files, and answers any that is still there.
func (s *Service) removeFilesIn(r db.Recording, activeFolder string) error {
	files, err := s.files(r)
	if err != nil {
		return err
	}
	if activeFolder != "" {
		dir, name := Layout(r)
		tsPath := filepath.Join(activeFolder, filepath.FromSlash(dir), name)
		for _, path := range []string{tsPath, strings.TrimSuffix(tsPath, filepath.Ext(tsPath)) + ".nfo"} {
			if !slices.Contains(files, path) {
				files = append(files, path)
			}
		}
	}
	var failed []error
	for _, path := range files {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			failed = append(failed, err)
		}
	}
	return errors.Join(failed...)
}

// Bytes is how much deleting a recording frees: its file and the guide's details beside it,
// as they are on disk now, so a recording still being made reads what it holds so far.
func (s *Service) Bytes(r db.Recording) int64 {
	var n int64
	files, err := s.files(r)
	if err != nil {
		s.log.Warn("the files of a recording could not be read", "error", err)
	}
	for _, path := range files {
		if info, err := os.Stat(path); err == nil {
			n += info.Size()
		}
	}
	return n
}

// Keep deletes what a keep choice no longer keeps: a series rule's own (its newest few, or its
// days), and for every other recording the owner's default (the newest few of each show, or
// so many days). Keep on a recording protects it; nothing is deleted to make room.
// Deletions coalesce into a single library rescan at the end. One that cannot be deleted does
// not hold up the others.
func (s *Service) Keep(ctx context.Context) error {
	deletedAny, failed := s.keepDefault(ctx)
	rules, err := s.db.Rules(ctx, 0)
	if err != nil {
		return errors.Join(failed, err)
	}
	for _, rule := range rules {
		if rule.KeepNewest == nil && rule.KeepDays == nil {
			continue
		}
		recorded, err := s.db.RuleRecordings(ctx, rule.ID)
		if err != nil {
			return errors.Join(failed, err)
		}
		for n, r := range recorded {
			old := rule.KeepNewest != nil && n >= *rule.KeepNewest ||
				rule.KeepDays != nil && r.StartsAt.Before(s.now().AddDate(0, 0, -*rule.KeepDays))
			if old {
				if err := s.deleteRecord(ctx, r, false); err != nil {
					failed = errors.Join(failed, err)
					continue
				}
				deletedAny = true
			}
		}
	}
	if deletedAny {
		go s.Rescan(context.WithoutCancel(ctx))
	}
	return failed
}

func (s *Service) keepDefault(ctx context.Context) (bool, error) {
	opts := s.options()
	if opts.KeepDays == 0 && opts.KeepNewest == 0 {
		return false, nil // until deleted
	}
	recorded, err := s.db.KeepCandidates(ctx)
	if err != nil {
		return false, err
	}
	deletedAny := false
	var failed error
	show, n := "", 0
	for _, r := range recorded {
		key := r.SeriesKey
		if key == "" {
			key = r.Title
		}
		if key != show {
			show, n = key, 0
		}
		n++
		old := opts.KeepNewest > 0 && n > opts.KeepNewest || opts.KeepDays > 0 && r.StartsAt.Before(s.now().AddDate(0, 0, -opts.KeepDays))
		if old {
			if err := s.deleteRecord(ctx, r, false); err != nil {
				failed = errors.Join(failed, err)
				continue
			}
			deletedAny = true
		}
	}
	return deletedAny, failed
}
