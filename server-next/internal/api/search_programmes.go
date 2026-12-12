package api

import (
	"cmp"
	"net/http"
	"slices"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func sourceProgrammeOut(channelPublicID string, p db.GuideProgramme) LiveProgramme {
	return LiveProgramme{
		ID:           programmeRef(channelPublicID, p.StartsAt),
		StartsAt:     p.StartsAt.UTC(),
		EndsAt:       p.EndsAt.UTC(),
		Title:        p.Title,
		EpisodeTitle: p.EpisodeTitle,
		Season:       p.Season,
		Episode:      p.Episode,
		Summary:      p.Summary,
		Rating:       p.Rating,
	}
}

func (s *Server) searchChannelProgrammes(r *http.Request, lv db.LiveViewer, text string, matches []db.LiveChannelMatch) (
	[]db.LiveChannelMatch, map[int64]*LiveProgramme, bool, error) {
	ctx := r.Context()
	v := viewer(r)
	now := s.now()
	matched := map[int64]*LiveProgramme{}
	known := map[int64]bool{}
	for _, m := range matches {
		known[m.ID] = true
	}

	// Source channels: match against cached now/next source programmes in memory, then fetch
	// only the channels bound to matching guide keys instead of scanning every channel's guide.
	sourceHits, err := s.db.MatchSourceProgrammes(ctx, now, text, lv.MaxAge)
	if err != nil {
		return nil, nil, false, searchRefusal(err)
	}
	type channelHit struct {
		channel db.LiveChannel
		prog    LiveProgramme
	}
	var hits []channelHit
	if len(sourceHits) > 0 {
		for _, m := range matches {
			if m.Kind == db.ChannelFromSource {
				if p, ok := sourceHits[db.GuideKey{SourceID: m.GuideSource, GuideKey: m.GuideKey}]; ok {
					out := sourceProgrammeOut(m.PublicID, p)
					matched[m.ID] = &out
				}
			}
		}
		keys := make([]db.GuideKey, 0, len(sourceHits))
		for k := range sourceHits {
			keys = append(keys, k)
		}
		channels, err := s.db.LiveChannelsByGuideKeys(ctx, v, lv.Owner, keys, liveSearchMost+1+len(matches))
		if err != nil {
			return nil, nil, false, err
		}
		for _, ch := range channels {
			if !mayWatch(lv, ch) {
				continue
			}
			if p, ok := sourceHits[db.GuideKey{SourceID: ch.GuideSource, GuideKey: ch.GuideKey}]; ok {
				hits = append(hits, channelHit{channel: ch, prog: sourceProgrammeOut(ch.PublicID, p)})
			}
		}
	}

	// Library Channels are few and their titles live in main.db, so read them through the
	// standard per-viewer visibility path.
	at := liveCursor{}
	for {
		channels, next, err := s.visibleChannels(ctx, v, lv, db.LiveChannelQuery{LibraryOnly: true}, at, 100)
		if err != nil {
			return nil, nil, false, err
		}
		if len(channels) > 0 {
			programmes, err := s.programmes(ctx, v, lv, channels, now, time.UnixMilli(1<<63-1), 2)
			if err != nil {
				return nil, nil, false, err
			}
			var titles []string
			for _, rows := range programmes {
				future := false
				for _, p := range rows {
					name := p.Title + " " + p.EpisodeTitle
					if p.NotAvailable || p.Slate || p.StartsAt.After(now) && future {
						name = ""
					}
					future = future || p.StartsAt.After(now)
					titles = append(titles, name)
				}
			}
			found, err := db.MatchingLiveTitles(text, titles)
			if err != nil {
				return nil, nil, false, searchRefusal(err)
			}
			place := 0
			for n, rows := range programmes {
				ch := channels[n]
				picked := false
				for k := range rows {
					ok := found[place]
					place++
					if !ok || picked {
						continue
					}
					picked = true
					hits = append(hits, channelHit{channel: ch, prog: rows[k]})
				}
			}
		}
		if next == nil {
			break
		}
		at = *next
	}

	// Merge source and Library Channel matches in channel-number order before applying the cap.
	slices.SortFunc(hits, func(a, b channelHit) int {
		return cmp.Or(cmp.Compare(a.channel.Number, b.channel.Number), cmp.Compare(a.channel.ID, b.channel.ID))
	})
	for n := range hits {
		ch := hits[n].channel
		if matched[ch.ID] == nil {
			p := hits[n].prog
			matched[ch.ID] = &p
		}
		if !known[ch.ID] {
			matches = append(matches, db.LiveChannelMatch{LiveChannel: ch, Tier: 3})
			known[ch.ID] = true
			if len(matches) > liveSearchMost {
				return matches[:liveSearchMost], matched, true, nil
			}
		}
	}
	return matches, matched, false, nil
}
