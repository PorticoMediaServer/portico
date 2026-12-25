package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/searchtext"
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

// guideKeys is every source channel the guide holds, as a JSON list of [source, key] in key
// order. Only a guide write changes it, so it outlives the snapshots a passing clock ends.
type guideKeys struct {
	gen  int64
	json string
}

type nowNextCache struct {
	mu   sync.Mutex
	snap atomic.Pointer[nowNextSnapshot]
	keys guideKeys // guarded by mu
}

// guideKeysQuery steps from one source to the next and, within each, from one channel to the
// next, so it costs one primary key seek a channel however many programmes each one has. A
// DISTINCT would read every programme, and so would stepping by (source_id, guide_key) > (?, ?):
// SQLite seeks to the start of an equal pair there and reads past its rows one by one.
const guideKeysQuery = `WITH RECURSIVE source(id) AS (
		SELECT min(source_id) FROM programmes
		UNION ALL
		SELECT (SELECT min(source_id) FROM programmes WHERE source_id > source.id) FROM source WHERE source.id IS NOT NULL
	), channel(source, key) AS (
		SELECT id, (SELECT guide_key FROM programmes WHERE source_id = source.id ORDER BY guide_key, starts_at LIMIT 1)
		FROM source WHERE id <> ?
		UNION ALL
		SELECT source, (SELECT guide_key FROM programmes WHERE source_id = channel.source AND guide_key > channel.key
			ORDER BY guide_key, starts_at LIMIT 1)
		FROM channel WHERE channel.key IS NOT NULL
	)
	SELECT source, key FROM channel WHERE key IS NOT NULL ORDER BY source, key`

// nowNextQuery reads the first two programmes that have not ended for each wanted channel,
// from that channel's own range of the primary key. A channel's rows must arrive together
// and in time order: the snapshot groups neighbouring rows.
const nowNextQuery = `WITH wanted(n, source, key) AS (
		SELECT j.key, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]') FROM json_each(@wanted) j
	)
	SELECT p.source_id, p.guide_key, p.starts_at, p.ends_at, p.programme_key, ifnull(p.series_key, ''),
	p.title, ifnull(p.episode_title, ''), p.season_number, p.episode_number, ifnull(p.summary, ''), ifnull(p.rating, ''),
	p.rating_age, ifnull(p.flags, 0), ifnull(p.image_url, '')
	FROM wanted w CROSS JOIN programmes p ON p.source_id = w.source AND p.guide_key = w.key
	AND p.starts_at IN (SELECT starts_at FROM programmes pick WHERE pick.source_id = w.source AND pick.guide_key = w.key
		AND pick.starts_at > @earliest AND pick.ends_at > @now ORDER BY pick.starts_at LIMIT 2)
	ORDER BY w.n, p.starts_at`

// keysAt lists the guide's source channels as of gen. The caller holds nowNext.mu.
func (g *guideDB) keysAt(ctx context.Context, gen int64) (string, error) {
	if k := g.nowNext.keys; k.json != "" && k.gen == gen {
		return k.json, nil
	}
	rows, err := g.read.QueryContext(ctx, guideKeysQuery, LibraryGuideSource)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	keys := [][2]any{}
	for rows.Next() {
		var key GuideKey
		if err := rows.Scan(&key.SourceID, &key.GuideKey); err != nil {
			return "", err
		}
		keys = append(keys, [2]any{key.SourceID, key.GuideKey})
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	raw, err := json.Marshal(keys)
	if err != nil {
		return "", err
	}
	// Only keep the list if no guide write started while it was read.
	if g.gen.Load() == gen {
		g.nowNext.keys = guideKeys{gen: gen, json: string(raw)}
	}
	return string(raw), nil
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
	wanted, err := g.keysAt(ctx, gen)
	if err != nil {
		return nil, err
	}
	rows, err := g.read.QueryContext(ctx, nowNextQuery,
		sql.Named("wanted", wanted), sql.Named("earliest", earliestMs), sql.Named("now", nowMs))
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
