package db

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/searchtext"
)

// GuideKey identifies one channel's listings inside guide.db.
type GuideKey struct {
	SourceID int64
	GuideKey string
}

type cachedProgramme struct {
	prog   GuideProgramme
	split  []string
	joined []string
}

type nowNextEntry struct {
	key        GuideKey
	programmes []cachedProgramme
}

// nowNextSnapshot holds every source guide key's current and next programme with pre-folded
// title words. It remains exact while guide.gen is unchanged and now stays inside [validFrom, validUntil).
type nowNextSnapshot struct {
	gen        int64
	validFrom  int64
	validUntil int64
	entries    []nowNextEntry
}

type nowNextCache struct {
	mu   sync.Mutex
	snap atomic.Pointer[nowNextSnapshot]
}

func (g *guideDB) nowNextAt(ctx context.Context, now time.Time) (*nowNextSnapshot, error) {
	nowMs := now.UnixMilli()
	gen := g.gen.Load()
	if s := g.nowNext.snap.Load(); s != nil && s.gen == gen && nowMs >= s.validFrom && nowMs < s.validUntil {
		return s, nil
	}
	g.nowNext.mu.Lock()
	defer g.nowNext.mu.Unlock()
	gen = g.gen.Load()
	if s := g.nowNext.snap.Load(); s != nil && s.gen == gen && nowMs >= s.validFrom && nowMs < s.validUntil {
		return s, nil
	}
	earliestMs := now.Add(-48 * time.Hour).UnixMilli()
	const windowMs = int64(48 * time.Hour / time.Millisecond)
	validUntil := now.Add(24 * time.Hour).UnixMilli()
	rows, err := g.read.QueryContext(ctx, `SELECT source_id, guide_key, starts_at, ends_at, programme_key, ifnull(series_key, ''),
		title, ifnull(episode_title, ''), season_number, episode_number, ifnull(summary, ''), ifnull(rating, ''),
		rating_age, ifnull(flags, 0), ifnull(image_url, '')
		FROM (
			SELECT source_id, guide_key, starts_at, ends_at, programme_key, series_key, title, episode_title,
				season_number, episode_number, summary, rating, rating_age, flags, image_url,
				row_number() OVER (PARTITION BY source_id, guide_key ORDER BY starts_at) AS rn
			FROM programmes
			WHERE source_id <> ? AND starts_at > ? AND ends_at > ?
		) WHERE rn <= 2`,
		LibraryGuideSource, earliestMs, nowMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []nowNextEntry
	for rows.Next() {
		var p GuideProgramme
		var startsMs, endsMs int64
		if err := rows.Scan(&p.SourceID, &p.GuideKey, &startsMs, &endsMs, &p.ProgrammeKey, &p.SeriesKey,
			&p.Title, &p.EpisodeTitle, &p.Season, &p.Episode, &p.Summary, &p.Rating,
			&p.RatingAge, &p.Flags, &p.ImageURL); err != nil {
			return nil, err
		}
		p.StartsAt, p.EndsAt = time.UnixMilli(startsMs), time.UnixMilli(endsMs)
		if endsMs < validUntil {
			validUntil = endsMs
		}
		if startsMs > nowMs && startsMs < validUntil {
			validUntil = startsMs
		}
		if expire := startsMs + windowMs; expire < validUntil {
			validUntil = expire
		}
		name := p.Title
		if p.EpisodeTitle != "" {
			name = p.Title + " " + p.EpisodeTitle
		}
		split, joined := searchtext.Words(name)
		cp := cachedProgramme{prog: p, split: split, joined: joined}
		key := GuideKey{SourceID: p.SourceID, GuideKey: p.GuideKey}
		if n := len(entries); n > 0 && entries[n-1].key == key {
			entries[n-1].programmes = append(entries[n-1].programmes, cp)
		} else {
			entries = append(entries, nowNextEntry{key: key, programmes: []cachedProgramme{cp}})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	snap := &nowNextSnapshot{gen: gen, validFrom: nowMs, validUntil: validUntil, entries: entries}
	// Only publish if no guide write started while we were scanning.
	if g.gen.Load() == gen {
		g.nowNext.snap.Store(snap)
	}
	return snap, nil
}

// MatchSourceProgrammes searches cached now/next source programmes for text, keeping only
// programmes within maxAge (nil means no rating limit) and applying the channel search
// rule of at most one future programme when off air. It returns the first matching programme
// for each matching guide key.
func (d *DB) MatchSourceProgrammes(ctx context.Context, now time.Time, text string, maxAge *int) (map[GuideKey]GuideProgramme, error) {
	terms, err := parseSearch(text)
	if err != nil {
		return nil, err
	}
	snap, err := d.guide.nowNextAt(ctx, now)
	if err != nil {
		return nil, err
	}
	out := map[GuideKey]GuideProgramme{}
	for _, entry := range snap.entries {
		future := false
		for _, cp := range entry.programmes {
			isFuture := cp.prog.StartsAt.After(now)
			eligible := !(isFuture && future) && (maxAge == nil || cp.prog.RatingAge == nil || *cp.prog.RatingAge <= *maxAge)
			future = future || isFuture
			if !eligible {
				continue
			}
			if cachedProgrammeMatches(terms, cp) {
				out[entry.key] = cp.prog
				break
			}
		}
	}
	return out, nil
}

func cachedProgrammeMatches(terms searchTerms, cp cachedProgramme) bool {
	if wordsPrefixMatch(terms.split, cp.split) {
		return true
	}
	if cp.joined != nil && wordsPrefixMatch(terms.split, cp.joined) {
		return true
	}
	if terms.joined != nil {
		if wordsPrefixMatch(terms.joined, cp.split) {
			return true
		}
		if cp.joined != nil && wordsPrefixMatch(terms.joined, cp.joined) {
			return true
		}
	}
	return false
}

func wordsPrefixMatch(typed, words []string) bool {
	if len(typed) == 0 || len(words) == 0 {
		return false
	}
	for _, t := range typed {
		ok := false
		for _, w := range words {
			if strings.HasPrefix(w, t) {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	return true
}
