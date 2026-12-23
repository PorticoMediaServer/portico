package metadata

import (
	"context"
	"errors"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

// ownID is the title's id at the provider, or "" when it was never matched to it.
func ownID(p Provider, ids []db.ExternalID) string {
	for _, id := range ids {
		if id.Provider == p.Name() {
			return id.ID
		}
	}
	return ""
}

// refresh asks the provider about one matched title again and stores the answer. What a
// person locked and what the title's files gave stay as they are, and a field the provider
// no longer gives keeps its value: the database write decides that, not this code. A provider
// that cannot be asked changes nothing, and the title stays due.
func (s *Service) refresh(ctx context.Context, p Provider, locale Locale, item db.RefreshItem, priority db.Priority) error {
	return s.refreshJob(ctx, p, locale, item, priority, 0)
}

func (s *Service) refreshJob(ctx context.Context, p Provider, locale Locale, item db.RefreshItem, priority db.Priority, jobID int64) error {
	locale = locale.For(item.Language)
	ref := Ref{Provider: p.Name(), Kind: providerKinds[item.Kind], ID: ownID(p, item.ExternalIDs)}
	if ref.ID == "" || ref.Kind == "" {
		if jobID != 0 {
			return s.DB.MarkJobRefreshed(ctx, jobID, item.ID)
		}
		return s.DB.MarkRefreshed(ctx, priority, item.ID)
	}
	record, err := p.Details(ctx, ref, locale)
	if errors.Is(err, ErrNotFound) {
		// The provider dropped the title: what it has stays, and it is not asked about daily.
		if jobID != 0 {
			return s.DB.MarkJobRefreshed(ctx, jobID, item.ID)
		}
		return s.DB.MarkRefreshed(ctx, priority, item.ID)
	}
	if err != nil {
		return providerError{err}
	}
	stored := details(record, db.MatchNone)
	stored.JobID = jobID
	stored.Continuing = &record.Continuing
	stored.Basis, stored.Unfinished = basisOf(p, item.ID, item.Match, item.ExternalIDs), true
	if err := s.DB.ApplyDetails(ctx, priority, item.ID, stored); err != nil {
		return err
	}
	return s.completeTitle(ctx, p, locale, stored.Basis, record, ref, priority)
}

// Refresh reads one title's metadata again because a person chose Refresh metadata.
// File-only titles are reread locally; unmatched provider titles are looked up again.
// The result says whether the title has an online match.
func (s *Service) Refresh(ctx context.Context, itemID string) (bool, error) {
	item, libraryID, err := s.DB.RefreshTarget(ctx, itemID)
	if err != nil {
		return false, err
	}
	src, err := s.DB.LibrarySource(ctx, libraryID)
	if err != nil {
		return false, err
	}
	if localReading(item.Kind, src) {
		return false, s.refreshLocal(ctx, itemID, item.ID, db.User, 0)
	}
	p := s.provider(src)
	if p == nil || ownID(p, item.ExternalIDs) == "" || providerKinds[item.Kind] == "" {
		return s.Rematch(ctx, itemID)
	}
	err = s.refresh(ctx, p, Locale{Language: src.Language, Region: src.Region}, item, db.User)
	if errors.Is(err, db.ErrMatchChanged) {
		err = nil // the match chosen meanwhile brings its own details
	}
	return true, err
}

// RefreshLibrary refreshes the library's matched titles that are due at now: each is due a
// set time after it was last refreshed (see db.DueForRefresh), and a show a scan just gave a new
// episode is due at once. Finding them reads only the titles that are due, in the order they
// fell due, so it costs what is due and not the size of the library. It is safe to call as
// often as wanted, and is called after every scan and every hour.
//
// It refreshes at most limit titles and says how many it did. It is background work: each title
// is asked about outside any transaction and stored in its own small one at Background
// priority. A title the provider fails on is passed over and waits before it is due again (see
// failures); a provider that is down stops the run, and the titles not reached stay due.
func (s *Service) RefreshLibrary(ctx context.Context, libraryID int64, now time.Time, limit int) (int, error) {
	return s.refreshLibrary(ctx, libraryID, now, limit, &failures{s: s})
}

func (s *Service) refreshLibrary(ctx context.Context, libraryID int64, now time.Time, limit int, f *failures) (int, error) {
	src, err := s.DB.LibrarySource(ctx, libraryID)
	if err != nil {
		return 0, err
	}
	p := s.provider(src)
	if p == nil {
		return 0, nil
	}
	// A title matched before due times were kept has none: it is due at once.
	if err := s.DB.ScheduleUnscheduled(ctx, libraryID); err != nil {
		return 0, err
	}
	locale := Locale{Language: src.Language, Region: src.Region}
	done := 0
	// A title refreshed in this run falls due later and may come round again in the read: it is
	// passed over.
	refreshed := map[int64]bool{}
	var after *db.RefreshItem
	for done < limit {
		page, err := s.DB.DueForRefresh(ctx, libraryID, now.UnixMilli(), after, min(200, limit-done+downAfter))
		if err != nil {
			return done, err
		}
		if len(page) == 0 {
			break
		}
		for i := range page {
			after = &page[i]
			if done >= limit {
				break
			}
			if refreshed[page[i].ID] {
				continue
			}
			refreshed[page[i].ID] = true
			if page[i].ExternalIDs, err = s.DB.ExternalIDs(ctx, page[i].ID); err != nil {
				return done, err
			}
			err := s.refresh(ctx, p, locale, page[i], db.Background)
			if ctx.Err() != nil {
				return done, ctx.Err()
			}
			handled, stop := f.took(ctx, page[i].ID, err)
			if stop != nil {
				return done, stop
			}
			if !handled {
				done++
			}
		}
	}
	return done, f.end(ctx)
}

func localReading(kind db.ItemKind, source db.LibrarySource) bool {
	return source.ProviderName() == db.ProviderLocal && (kind.Reading() || kind == db.KindAudiobook)
}

func (s *Service) refreshLocal(ctx context.Context, publicID string, id int64, priority db.Priority, jobID int64) error {
	if s.Scans == nil {
		return scan.ErrMetadataUnreadable
	}
	if err := s.Scans.RefreshMetadata(ctx, publicID); err != nil {
		return err
	}
	if jobID != 0 {
		return s.DB.MarkJobRefreshed(ctx, jobID, id)
	}
	return s.DB.MarkRefreshed(ctx, priority, id)
}
