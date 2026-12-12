// Package live brings in Live TV: the sources the owner adds (a playlist, an Xtream sign-in,
// an HDHomeRun tuner, or a guide alone), their channels, and their listings into guide.db.
// Only internal/db runs SQL; this package reads what sources send and decides what comes in.
package live

import (
	"bufio"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/contentrating"
)

// What one source may bring in. What is beyond is left out and the source's report says so.
const (
	MaxChannels   = 50_000
	MaxProgrammes = 5_000_000
)

// LiveSourceReport is what a refresh or a preview brought in and left out, with a few examples why.
type LiveSourceReport struct {
	Channels          int      `json:"channels"`
	SkippedChannels   int      `json:"skippedChannels"`
	Programmes        int      `json:"programmes"`
	SkippedProgrammes int      `json:"skippedProgrammes"`
	Groups            []string `json:"groups,omitempty"`
	Examples          []string `json:"examples,omitempty"`
	ChannelsWithGuide int      `json:"channelsWithGuide"`
	// GuideThrough is when the last programme the guide brought in ends: how far the guide
	// reaches. A refresh that fails keeps the report, and so the reach, of the last good one.
	GuideThrough *time.Time `json:"guideThrough,omitempty"`
	groupsSeen   map[string]bool
	examplesSeen map[string]bool
}

func (r *LiveSourceReport) note(reason string) {
	if r.examplesSeen == nil {
		r.examplesSeen = map[string]bool{}
	}
	if len(r.Examples) < 10 && !r.examplesSeen[reason] {
		r.examplesSeen[reason] = true
		r.Examples = append(r.Examples, reason)
	}
}

func (r *LiveSourceReport) group(name string) {
	if name == "" {
		return
	}
	if r.groupsSeen == nil {
		r.groupsSeen = map[string]bool{}
	}
	if !r.groupsSeen[name] && len(r.Groups) < 500 {
		r.groupsSeen[name] = true
		r.Groups = append(r.Groups, name)
	}
}

// LiveSentChannel is one channel a source sends. (LiveChannel, in the contract, is a channel of the
// guide.)
type LiveSentChannel struct {
	Key      string // the source's own name for it, stable across refreshes
	Name     string
	Number   string // as sent, "5.1" or "" for none
	Group    string
	GuideKey string // the guide's channel id, "" for none
	Locator  string // the stream's address; it never reaches an app
	Logo     string
}

// Programme is one programme of a guide.
type Programme struct {
	GuideKey     string
	StartsAt     time.Time
	EndsAt       time.Time
	Key          string // the guide's own programme id, or channel and start
	SeriesKey    string
	Title        string
	EpisodeTitle string
	Season       *int
	Episode      *int
	Summary      string
	Rating       string
	RatingAge    *int
	Flags        int
	Image        string
}

// Programme flags, as the guide marks them.
const (
	FlagNew      = 1
	FlagLive     = 2
	FlagPremiere = 4
	FlagRepeat   = 8
)

func validText(v string, max int) bool {
	return v != "" && len(v) <= max && utf8.ValidString(v) && !strings.ContainsFunc(v, unicode.IsControl)
}

// cleanText strips ASCII/Unicode control characters (replacing tabs/newlines with spaces)
// so real-world ugly IPTV/XMLTV text isn't dropped because of a stray control byte.
func cleanText(v string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' {
			return ' '
		}
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, v))
}

// validLocator accepts an http or https address with a host and no embedded credentials.
func validLocator(v string) bool {
	if !validText(v, 8192) {
		return false
	}
	u, err := url.Parse(v)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.User == nil && u.Fragment == ""
}

// validStreamLocator accepts an http or https stream address, including playlists that
// embed user:pass@host credentials in stream URLs.
func validStreamLocator(v string) bool {
	base, _ := DecodeLocatorHeaders(v)
	if !validText(base, 8192) {
		return false
	}
	u, err := url.Parse(base)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.Fragment == ""
}

// PlaylistMeta holds optional playlist-level directives from the #EXTM3U header line.
type PlaylistMeta struct {
	GuideURL string
	TvgShift time.Duration
}

var attribute = regexp.MustCompile(`([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))`)

// playlistSeparator is the comma that ends #EXTINF's attributes, outside quotes.
func playlistSeparator(line string) int {
	var quote rune
	for i, r := range line {
		if r == '"' || r == '\'' {
			if quote == 0 {
				quote = r
			} else if quote == r {
				quote = 0
			}
		}
		if r == ',' && quote == 0 {
			return i
		}
	}
	return -1
}

// ParsePlaylist reads an M3U playlist and calls fn with each usable channel. A line it cannot
// use is counted in the report and never loses the rest; a document that is not a playlist
// at all is an error.
func ParsePlaylist(r io.Reader, report *LiveSourceReport, fn func(LiveSentChannel) error) error {
	_, err := ParsePlaylistWithOptions(r, report, nil, fn)
	return err
}

// ParsePlaylistWithOptions reads an M3U playlist with optional channel filtering applied
// before the MaxChannels cap, returning playlist-level metadata (x-tvg-url, tvg-shift).
func ParsePlaylistWithOptions(r io.Reader, report *LiveSourceReport, include func(LiveSentChannel) bool, fn func(LiveSentChannel) error) (PlaylistMeta, error) {
	in := bufio.NewReaderSize(r, 64<<10)
	first, pending := true, false
	var meta PlaylistMeta
	var ch LiveSentChannel
	var vlcHeaders StreamHeaders
	seen := map[string]string{} // channel key -> base stream URL
	kept := 0
	skip := func(reason string) { report.SkippedChannels++; report.note(reason) }
	for {
		raw, long, err := line(in)
		if !long && !utf8.ValidString(raw) {
			raw = decodeCP1252(raw)
		}
		text := cleanText(strings.TrimPrefix(raw, "\ufeff"))
		switch {
		case long:
			skip("A channel's line is too long.")
			pending = false
		case text == "":
		case first:
			first = false
			if text != "#EXTM3U" && !strings.HasPrefix(text, "#EXTM3U ") && !strings.HasPrefix(text, "#EXTM3U\t") {
				return meta, fmt.Errorf("this is not an M3U playlist")
			}
			for _, m := range attribute.FindAllStringSubmatch(text, -1) {
				value := cleanText(m[2] + m[3] + m[4])
				switch strings.ToLower(m[1]) {
				case "x-tvg-url", "url-tvg":
					// Some playlists list comma-separated guide URLs; take the first valid one.
					for _, candidate := range strings.Split(value, ",") {
						candidate = strings.TrimSpace(candidate)
						if meta.GuideURL == "" && validLocator(candidate) {
							meta.GuideURL = candidate
							break
						}
					}
				case "tvg-shift":
					if hours, err := strconv.ParseFloat(value, 64); err == nil && hours >= -24 && hours <= 24 {
						meta.TvgShift = time.Duration(hours * float64(time.Hour))
					}
				}
			}
		case strings.HasPrefix(text, "#EXTINF:"):
			if pending {
				skip("A channel has no stream address.")
			}
			pending = false
			vlcHeaders = StreamHeaders{}
			comma := playlistSeparator(text)
			if comma < 0 {
				skip("A channel's description could not be read.")
				break
			}
			ch = LiveSentChannel{Name: cleanText(text[comma+1:])}
			for _, m := range attribute.FindAllStringSubmatch(text[:comma], -1) {
				value := cleanText(m[2] + m[3] + m[4])
				switch strings.ToLower(m[1]) {
				case "tvg-id":
					ch.Key, ch.GuideKey = value, value
				case "tvg-name":
					if ch.Name == "" {
						ch.Name = value
					}
				case "tvg-chno":
					ch.Number = value
				case "group-title":
					ch.Group = value
				case "tvg-logo":
					if validLocator(value) {
						ch.Logo = value
					}
				}
			}
			if !validText(ch.Name, 256) || ch.Key != "" && !validText(ch.Key, 256) || ch.Number != "" && !validText(ch.Number, 32) ||
				ch.Group != "" && !validText(ch.Group, 120) {
				skip("A channel's name, number or group could not be read.")
				break
			}
			pending = true
		case pending && strings.HasPrefix(text, "#EXTGRP:"):
			if ch.Group == "" {
				grp := cleanText(strings.TrimPrefix(text, "#EXTGRP:"))
				if validText(grp, 120) {
					ch.Group = grp
				}
			}
		case pending && strings.HasPrefix(text, "#EXTVLCOPT:"):
			opt := strings.TrimSpace(strings.TrimPrefix(text, "#EXTVLCOPT:"))
			k, v, hasEq := strings.Cut(opt, "=")
			if hasEq {
				v = cleanText(v)
				switch strings.ToLower(strings.TrimSpace(k)) {
				case "http-user-agent":
					if validText(v, 512) {
						vlcHeaders.UserAgent = v
					}
				case "http-referrer", "http-referer":
					if validText(v, 2048) {
						vlcHeaders.Referer = v
					}
				}
			}
		case strings.HasPrefix(text, "#"):
		case !pending || !validStreamLocator(text):
			skip("A channel's stream address is not an http or https address.")
			pending = false
		default:
			pending = false
			baseURL, inlineHeaders := DecodeLocatorHeaders(text)
			if inlineHeaders.UserAgent != "" {
				vlcHeaders.UserAgent = inlineHeaders.UserAgent
			}
			if inlineHeaders.Referer != "" {
				vlcHeaders.Referer = inlineHeaders.Referer
			}
			ch.Locator = EncodeLocatorHeaders(baseURL, vlcHeaders)
			// HD and SD feeds, or regional ones, often share a guide id: the name tells them apart.
			u, _ := url.Parse(baseURL)
			urlSig := ""
			if u != nil {
				urlSig = u.Hostname() + u.Path
			}
			if ch.Key == "" {
				// The name with the stream's host and path, never its query: many playlists add a
				// token there that changes at every download.
				ch.Key = streamKey(ch.Name + "@" + urlSig)
			} else {
				ch.Key += "|" + ch.Name
			}
			if prevURL, dup := seen[ch.Key]; dup {
				if prevURL == baseURL {
					skip("A channel appears twice.")
					break
				}
				// Distinct backup stream URL sharing the same tvg-id & name: disambiguate its key.
				ch.Key += "|" + streamKey(urlSig)
				if prev2, dup2 := seen[ch.Key]; dup2 && prev2 == baseURL {
					skip("A channel appears twice.")
					break
				}
				if _, dup2 := seen[ch.Key]; dup2 {
					ch.Key += "|" + streamKey(baseURL)
					if _, dup3 := seen[ch.Key]; dup3 {
						skip("A channel appears twice.")
						break
					}
				}
			}
			report.group(ch.Group)
			if include != nil && !include(ch) {
				seen[ch.Key] = baseURL
				break
			}
			if kept >= MaxChannels {
				skip(fmt.Sprintf("Only %d channels come in from one source.", MaxChannels))
				break
			}
			seen[ch.Key] = baseURL
			kept++
			if err := fn(ch); err != nil {
				return meta, err
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return meta, err
		}
	}
	if first {
		return meta, fmt.Errorf("the playlist is empty")
	}
	if pending {
		skip("A channel has no stream address.")
	}
	return meta, nil
}

// line reads one line, dropping a hostile long one in pieces so the next can be read.
func line(r *bufio.Reader) (string, bool, error) {
	var out []byte
	long := false
	for {
		part, err := r.ReadSlice('\n')
		if !long {
			if len(out)+len(part) > 16384 {
				long, out = true, nil
			} else {
				out = append(out, part...)
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		return string(out), long, err
	}
}

// ChannelNumber reads "5", "5.1" or "5-1" as major * 1000 + minor, the stored number.
func ChannelNumber(text string) (int, bool) {
	major, minor, dotted := strings.Cut(strings.ReplaceAll(text, "-", "."), ".")
	m, err := strconv.Atoi(major)
	if err != nil || m < 0 || m > 99_999 {
		return 0, false
	}
	n := 0
	if dotted {
		if n, err = strconv.Atoi(minor); err != nil || n < 0 || n > 999 {
			return 0, false
		}
	}
	return m*1000 + n, true
}

var xmltvZoneOffsets = map[string]string{
	"Z":    "+0000",
	"UTC":  "+0000",
	"GMT":  "+0000",
	"WET":  "+0000",
	"WEST": "+0100",
	"BST":  "+0100",
	"CET":  "+0100",
	"CEST": "+0200",
	"EET":  "+0200",
	"EEST": "+0300",
	"IST":  "+0530",
	"JST":  "+0900",
	"AEST": "+1000",
	"AEDT": "+1100",
	"NZST": "+1200",
	"NZDT": "+1300",
	"EST":  "-0500",
	"EDT":  "-0400",
	"CST":  "-0600",
	"CDT":  "-0500",
	"MST":  "-0700",
	"MDT":  "-0600",
	"PST":  "-0800",
	"PDT":  "-0700",
	"AST":  "-0400",
	"ADT":  "-0300",
}

// parseXMLTVTime reads the precision XMLTV allows, accepting omitted zones (as UTC),
// named zones (UTC, GMT, EST, Z, ...), colon offsets (+00:00), and compact offsets
// (20261202200000+0000 or 20261202200000Z).
func parseXMLTVTime(raw string) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, fmt.Errorf("bad time")
	}
	var stamp, zone string
	parts := strings.Fields(raw)
	switch len(parts) {
	case 1:
		s := parts[0]
		idx := strings.IndexFunc(s, func(r rune) bool { return r < '0' || r > '9' })
		if idx < 0 {
			stamp, zone = s, "+0000"
		} else {
			stamp, zone = s[:idx], s[idx:]
		}
	case 2:
		stamp, zone = parts[0], parts[1]
	default:
		return time.Time{}, fmt.Errorf("bad time")
	}
	if len(stamp) < 4 || len(stamp) > 14 || len(stamp)%2 != 0 || strings.ContainsFunc(stamp, func(r rune) bool { return r < '0' || r > '9' }) {
		return time.Time{}, fmt.Errorf("bad time")
	}
	stamp += "00000101000000"[len(stamp):]
	zone = strings.TrimSpace(zone)
	if mapped, ok := xmltvZoneOffsets[strings.ToUpper(zone)]; ok {
		zone = mapped
	} else if len(zone) == 6 && (zone[0] == '+' || zone[0] == '-') && zone[3] == ':' {
		zone = zone[:3] + zone[4:]
	} else if len(zone) == 3 && (zone[0] == '+' || zone[0] == '-') {
		zone += "00"
	}
	return time.Parse("20060102150405 -0700", stamp+" "+zone)
}

var xmltvEntities = func() map[string]string {
	m := make(map[string]string, len(xml.HTMLEntity)+1)
	for k, v := range xml.HTMLEntity {
		m[k] = v
	}
	m["apos"] = "'"
	return m
}()

const defaultMissingStopDuration = 30 * time.Minute

// GuideChannel is a guide's channel entry: its id and the names it goes by.
type GuideChannel struct {
	Key   string
	Names []string
	Icon  string
}

// ParseGuide reads an XMLTV guide and calls channel and programme with what it finds, one at
// a time, never holding the whole guide. Common HTML entities and bare '&' are tolerated
// without allowing DOCTYPE entity declarations; malformed individual <programme> elements
// are skipped cleanly instead of aborting the whole guide.
func ParseGuide(r io.Reader, report *LiveSourceReport, channel func(GuideChannel) error, programme func(Programme) error) error {
	budget := &elementBudget{r: &xmlSafeReader{r: r}}
	dec := xml.NewDecoder(budget)
	dec.Strict = false
	dec.Entity = xmltvEntities
	dec.CharsetReader = charset
	depth, root := 0, false
	count := 0
	// Programmes whose optional stop attribute was omitted wait until the next programme
	// on the same channel (or EOF) so their end time can be inferred.
	pending := map[string]Programme{}
	emit := func(p Programme) error {
		if count >= MaxProgrammes {
			report.SkippedProgrammes++
			report.note(fmt.Sprintf("Only %d programmes come in from one guide.", MaxProgrammes))
			return nil
		}
		count++
		return programme(p)
	}
	flushPending := func(guideKey string, nextStart time.Time) error {
		prev, ok := pending[guideKey]
		if !ok {
			return nil
		}
		delete(pending, guideKey)
		if !nextStart.IsZero() && nextStart.After(prev.StartsAt) && nextStart.Sub(prev.StartsAt) <= 24*time.Hour {
			prev.EndsAt = nextStart.UTC()
		} else {
			prev.EndsAt = prev.StartsAt.Add(defaultMissingStopDuration).UTC()
		}
		return emit(prev)
	}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if errors.Is(err, errElementTooLarge) {
			return err
		}
		if err != nil {
			if !root {
				return fmt.Errorf("the guide could not be read: %w", err)
			}
			// After <tv> has been opened, tolerate a stray XML syntax error rather than
			// throwing away millions of already-parsed programmes.
			report.SkippedProgrammes++
			report.note("A malformed section of the guide was skipped.")
			break
		}
		switch t := tok.(type) {
		case xml.Directive:
			if root || !harmlessDoctype(t) {
				return fmt.Errorf("the guide declares something it may not")
			}
		case xml.StartElement:
			depth++
			if depth == 1 {
				if t.Name.Local != "tv" {
					return fmt.Errorf("this is not an XMLTV guide")
				}
				root = true
				continue
			}
			budget.left = maxElement // each channel and programme is read within its own budget
			switch t.Name.Local {
			case "channel":
				var row struct {
					ID    string   `xml:"id,attr"`
					Names []string `xml:"display-name"`
					Icons []struct {
						Src string `xml:"src,attr"`
					} `xml:"icon"`
				}
				if err := dec.DecodeElement(&row, &t); err != nil {
					if errors.Is(err, errElementTooLarge) {
						return err
					}
					depth--
					report.SkippedChannels++
					report.note("A channel entry in the guide could not be read.")
					continue
				}
				depth--
				row.ID = cleanText(row.ID)
				if !validText(row.ID, 256) {
					continue
				}
				names := make([]string, 0, len(row.Names))
				for _, n := range row.Names {
					if cn := cleanText(n); cn != "" {
						names = append(names, cn)
					}
				}
				gc := GuideChannel{Key: row.ID, Names: names}
				for _, icon := range row.Icons {
					if validLocator(cleanText(icon.Src)) {
						gc.Icon = cleanText(icon.Src)
						break
					}
				}
				if err := channel(gc); err != nil {
					return err
				}
			case "programme":
				p, missingStop, ok, err := decodeProgramme(dec, &t)
				depth--
				if err != nil {
					if errors.Is(err, errElementTooLarge) {
						return err
					}
					report.SkippedProgrammes++
					report.note("A malformed programme in the guide was skipped.")
					continue
				}
				if !ok {
					report.SkippedProgrammes++
					report.note("A programme's times or title could not be read.")
					continue
				}
				if err := flushPending(p.GuideKey, p.StartsAt); err != nil {
					return err
				}
				if missingStop {
					if len(pending) < MaxChannels {
						pending[p.GuideKey] = p
					} else {
						p.EndsAt = p.StartsAt.Add(defaultMissingStopDuration).UTC()
						if err := emit(p); err != nil {
							return err
						}
					}
					continue
				}
				if err := emit(p); err != nil {
					return err
				}
			default:
				if err := dec.Skip(); err != nil {
					if errors.Is(err, errElementTooLarge) {
						return err
					}
					depth--
					continue
				}
				depth--
			}
		case xml.EndElement:
			depth--
		}
	}
	if !root {
		return fmt.Errorf("this is not an XMLTV guide")
	}
	for guideKey := range pending {
		if err := flushPending(guideKey, time.Time{}); err != nil {
			return err
		}
	}
	return nil
}

// maxElement is the most one channel or programme of a guide may take. A real one is a few
// kilobytes; the decoder holds what it reads of an element, so this bounds its memory too.
const maxElement = 1 << 20

var errElementTooLarge = errors.New("a programme or channel in the guide is larger than 1 MB")

// elementBudget fails a read once the element being read has taken more than its budget.
// Between elements, before the first one, the budget is the whole guide's.
type elementBudget struct {
	r    io.Reader
	left int64
	open bool
}

func (b *elementBudget) Read(p []byte) (int, error) {
	if !b.open {
		b.open, b.left = true, maxElement
	}
	if b.left <= 0 {
		return 0, errElementTooLarge
	}
	n, err := b.r.Read(p[:min(int64(len(p)), b.left)])
	b.left -= int64(n)
	return n, err
}

// xmlSafeReader strips illegal XML 1.0 control bytes (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, 0x7F)
// in-place so a stray control byte in a 400 MB feed never aborts parsing.
type xmlSafeReader struct {
	r io.Reader
}

func (x *xmlSafeReader) Read(p []byte) (int, error) {
	for {
		n, err := x.r.Read(p)
		if n > 0 {
			j := 0
			for i := 0; i < n; i++ {
				b := p[i]
				if b < 0x20 && b != '\t' && b != '\n' && b != '\r' || b == 0x7F {
					continue
				}
				p[j] = b
				j++
			}
			if j > 0 || err != nil {
				return j, err
			}
			continue
		}
		return 0, err
	}
}

var (
	epSxxExx     = regexp.MustCompile(`(?i)\bS\s*(\d{1,4})\s*E\s*(\d{1,4})\b`)
	epNxM        = regexp.MustCompile(`\b(\d{1,4})\s*[xX]\s*(\d{1,4})\b`)
	epSeasonWord = regexp.MustCompile(`(?i)\bseason\s+(\d{1,4})\b.*?\b(?:episode|ep\.?)\s+(\d{1,4})\b`)
	epOnly       = regexp.MustCompile(`(?i)\b(?:ep\.?|episode|E)\s*(\d{1,4})\b`)
	tvdbSeriesRe = regexp.MustCompile(`(?i)(?:series|show)[/:](\d+)`)
)

func parseOnscreenEpisode(value string) (season, episode *int) {
	if m := epSxxExx.FindStringSubmatch(value); len(m) == 3 {
		if s, err := strconv.Atoi(m[1]); err == nil && s >= 0 {
			season = &s
		}
		if e, err := strconv.Atoi(m[2]); err == nil && e > 0 {
			episode = &e
		}
		return season, episode
	}
	if m := epNxM.FindStringSubmatch(value); len(m) == 3 {
		if s, err := strconv.Atoi(m[1]); err == nil && s >= 0 {
			season = &s
		}
		if e, err := strconv.Atoi(m[2]); err == nil && e > 0 {
			episode = &e
		}
		return season, episode
	}
	if m := epSeasonWord.FindStringSubmatch(value); len(m) == 3 {
		if s, err := strconv.Atoi(m[1]); err == nil && s >= 0 {
			season = &s
		}
		if e, err := strconv.Atoi(m[2]); err == nil && e > 0 {
			episode = &e
		}
		return season, episode
	}
	if m := epOnly.FindStringSubmatch(value); len(m) == 2 {
		if e, err := strconv.Atoi(m[1]); err == nil && e > 0 {
			episode = &e
		}
	}
	return season, episode
}

func decodeProgramme(dec *xml.Decoder, t *xml.StartElement) (Programme, bool, bool, error) {
	var row struct {
		Channel  string   `xml:"channel,attr"`
		Start    string   `xml:"start,attr"`
		Stop     string   `xml:"stop,attr"`
		ID       string   `xml:"id,attr"`
		Title    []string `xml:"title"`
		SubTitle []string `xml:"sub-title"`
		Desc     []string `xml:"desc"`
		Icons    []struct {
			Src string `xml:"src,attr"`
		} `xml:"icon"`
		Episodes []struct {
			System string `xml:"system,attr"`
			Value  string `xml:",chardata"`
		} `xml:"episode-num"`
		Series   string    `xml:"series-id"`
		New      *struct{} `xml:"new"`
		Repeat   *struct{} `xml:"previously-shown"`
		Live     *struct{} `xml:"live"`
		Premiere *struct{} `xml:"premiere"`
		Ratings  []struct {
			Value string `xml:"value"`
		} `xml:"rating"`
	}
	if err := dec.DecodeElement(&row, t); err != nil {
		if errors.Is(err, errElementTooLarge) {
			return Programme{}, false, false, err
		}
		return Programme{}, false, false, fmt.Errorf("the guide could not be read: %w", err)
	}
	row.Channel = cleanText(row.Channel)
	start, errStart := parseXMLTVTime(row.Start)
	if errStart != nil || len(row.Title) == 0 || !validText(row.Channel, 256) {
		return Programme{}, false, false, nil
	}
	missingStop := strings.TrimSpace(row.Stop) == ""
	var end time.Time
	if !missingStop {
		var errEnd error
		end, errEnd = parseXMLTVTime(row.Stop)
		if errEnd != nil || !end.After(start) || end.Sub(start) > 24*time.Hour {
			return Programme{}, false, false, nil
		}
	}
	title := strings.Join(strings.Fields(cleanText(row.Title[0])), " ")
	if !validText(title, 512) {
		return Programme{}, false, false, nil
	}
	p := Programme{GuideKey: row.Channel, StartsAt: start.UTC(), EndsAt: end.UTC(), Title: title}
	p.Key = row.Channel + "@" + strconv.FormatInt(start.Unix(), 10)
	if id := cleanText(row.ID); validText(id, 256) {
		p.Key = "id:" + id
	}
	if len(row.SubTitle) > 0 {
		if sub := strings.Join(strings.Fields(cleanText(row.SubTitle[0])), " "); validText(sub, 512) {
			p.EpisodeTitle = sub
		}
	}
	if len(row.Desc) > 0 {
		if d := strings.Join(strings.Fields(cleanText(row.Desc[0])), " "); validText(d, 4096) {
			p.Summary = d
		}
	}
	if ser := cleanText(row.Series); validText(ser, 256) {
		p.SeriesKey = ser
	}
	for _, e := range row.Episodes {
		value := cleanText(e.Value)
		if value == "" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(e.System)) {
		case "xmltv_ns": // "season.episode.part", counting from 0
			parts := strings.Split(value, ".")
			if len(parts) >= 2 {
				if s, err := strconv.Atoi(strings.TrimSpace(strings.Split(parts[0], "/")[0])); err == nil && s >= 0 {
					s++
					p.Season = &s
				}
				if n, err := strconv.Atoi(strings.TrimSpace(strings.Split(parts[1], "/")[0])); err == nil && n >= 0 {
					n++
					p.Episode = &n
				}
			}
		case "onscreen", "sxxexx", "common":
			if p.Season == nil && p.Episode == nil {
				p.Season, p.Episode = parseOnscreenEpisode(value)
			}
		case "thetvdb.com":
			if p.SeriesKey == "" {
				if m := tvdbSeriesRe.FindStringSubmatch(value); len(m) == 2 {
					p.SeriesKey = "tvdb:" + m[1]
				} else if _, err := strconv.Atoi(value); err == nil {
					p.SeriesKey = "tvdb:" + value
				}
			}
			if p.Season == nil && p.Episode == nil {
				p.Season, p.Episode = parseOnscreenEpisode(value)
			}
		case "dd_progid":
			if p.SeriesKey == "" && len(value) > 10 && strings.HasPrefix(value, "EP") {
				p.SeriesKey = value[:10]
			}
		}
	}
	for _, icon := range row.Icons {
		src := cleanText(icon.Src)
		if len(src) <= 2048 && validLocator(src) {
			p.Image = src
			break
		}
	}
	if len(row.Ratings) > 0 {
		p.Rating = cleanText(row.Ratings[0].Value)
		if age, ok := contentrating.Age(p.Rating); ok {
			p.RatingAge = &age
		}
	}
	switch {
	case row.New != nil && row.Repeat == nil:
		p.Flags |= FlagNew
	case row.Repeat != nil:
		p.Flags |= FlagRepeat
	}
	if row.Live != nil {
		p.Flags |= FlagLive
	}
	if row.Premiere != nil {
		p.Flags |= FlagPremiere
	}
	return p, missingStop, true, nil
}

// harmlessDoctype accepts only "DOCTYPE tv" with an optional SYSTEM or PUBLIC literal, so no
// entity can be declared.
func harmlessDoctype(d xml.Directive) bool {
	text := strings.Join(strings.Fields(string(d)), " ")
	if len(text) > 512 || strings.ContainsAny(text, "<>[]%&") {
		return false
	}
	rest, ok := strings.CutPrefix(text, "DOCTYPE tv")
	if !ok {
		return false
	}
	rest = strings.TrimSpace(rest)
	return rest == "" || strings.HasPrefix(rest, "SYSTEM ") || strings.HasPrefix(rest, "PUBLIC ")
}

// cp1252Table maps Windows-1252 bytes 0x80..0x9F to their Unicode code points.
// Undefined slots (0x81, 0x8D, 0x8F, 0x90, 0x9D) map to 0 and are dropped so C1 control
// characters never leak into parsed text.
var cp1252Table = [32]rune{
	0x20AC, 0x0000, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
	0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x0000, 0x017D, 0x0000,
	0x0000, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
	0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x0000, 0x017E, 0x0178,
}

func cp1252Rune(b byte) rune {
	if b >= 0x80 && b <= 0x9F {
		return cp1252Table[b-0x80]
	}
	return rune(b)
}

func decodeCP1252(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		if r := cp1252Rune(raw[i]); r != 0 {
			b.WriteRune(r)
		}
	}
	return b.String()
}

type cp1252Reader struct {
	r       *bufio.Reader
	pending []byte
}

func (l *cp1252Reader) Read(p []byte) (int, error) {
	n := 0
	for n < len(p) {
		if len(l.pending) > 0 {
			k := copy(p[n:], l.pending)
			n += k
			l.pending = l.pending[k:]
			continue
		}
		b, err := l.r.ReadByte()
		if err != nil {
			if n > 0 {
				return n, nil
			}
			return 0, err
		}
		r := cp1252Rune(b)
		if r == 0 || (r < 0x20 && r != '\t' && r != '\n' && r != '\r') || r == 0x7F {
			continue
		}
		var buf [utf8.UTFMax]byte
		l.pending = buf[:utf8.EncodeRune(buf[:], r)]
	}
	return n, nil
}

func charset(name string, r io.Reader) (io.Reader, error) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "utf-8", "utf8":
		return &xmlSafeReader{r: r}, nil
	case "iso-8859-1", "iso8859-1", "latin1", "latin-1", "windows-1252", "cp1252", "win-1252":
		return &cp1252Reader{r: bufio.NewReader(r)}, nil
	}
	return nil, fmt.Errorf("the guide's encoding %q is not one this server reads", name)
}
