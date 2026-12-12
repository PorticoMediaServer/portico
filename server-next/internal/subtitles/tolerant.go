package subtitles

import (
	"encoding/json"
	"html"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Real subtitle files are not tidy. An SRT from the wild has <i> around a line,
// {\an8} in front of a sign, a Windows-1252 é, a lone carriage return, a cue that
// starts before the one above it, hours written with one digit. The first parser
// here admitted only the immaculate subset and sent everything else to the
// burn-in renderer, which meant that turning on perfectly ordinary English
// subtitles re-encoded the whole film. Text that every player can draw must
// reach the player as text.
//
// This parser reads what is there and keeps what a player can show: the words,
// their timing, whether the whole cue is italic, and whether it was placed at the
// top of the picture. Everything else about styling is dropped, not refused.

// StyledCue is a text cue with the two presentation facts every player can honour.
type StyledCue struct {
	StartMS, EndMS int64
	Text           string
	Italic         bool
	// Top is true for a cue authored at the top of the picture ({\an7-9}, or a
	// WebVTT line setting in the upper half): a sign or a translation that must
	// not cover the speaker's own subtitle.
	Top bool
}

var (
	tolerantTiming = regexp.MustCompile(`^\s*((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,:]\d{1,6})?)\s*-->\s*((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,:]\d{1,6})?)(.*)$`)
	tolerantStamp  = regexp.MustCompile(`^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,:](\d{1,6}))?$`)
	markupTag      = regexp.MustCompile(`</?[A-Za-z][^<>]{0,255}>`)
	assOverride    = regexp.MustCompile(`\{\\[^{}]{0,512}\}`)
	assAlignment   = regexp.MustCompile(`\\a(n?)([0-9]{1,2})`)
	assDrawing     = regexp.MustCompile(`\\p[1-9]`)
	vttLine        = regexp.MustCompile(`(?:^|\s)line:(-?\d+(?:\.\d+)?)(%?)`)
	italicOpen     = regexp.MustCompile(`(?i)^<i>`)
	italicClose    = regexp.MustCompile(`(?i)</i>$`)
)

func decodeLoosely(raw []byte) ([]byte, error) { return DecodeSubtitleText(raw, "") }

func isItalicWrapped(body string) bool {
	trimmed := strings.TrimSpace(body)
	open := italicOpen.FindStringIndex(trimmed)
	close := italicClose.FindStringIndex(trimmed)
	if open == nil || close == nil || close[0] < open[1] {
		return false
	}
	inner := strings.ToLower(trimmed[open[1]:close[0]])
	return !strings.Contains(inner, "</i>")
}

func tolerantStampMS(s string) (int64, bool) {
	m := tolerantStamp.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return 0, false
	}
	var h int64
	if m[1] != "" {
		h, _ = strconv.ParseInt(m[1], 10, 64)
	}
	minutes, _ := strconv.ParseInt(m[2], 10, 64)
	seconds, _ := strconv.ParseInt(m[3], 10, 64)
	var ms int64
	if fraction := m[4]; fraction != "" {
		if len(fraction) > 3 {
			fraction = fraction[:3]
		}
		for len(fraction) < 3 {
			fraction += "0"
		}
		ms, _ = strconv.ParseInt(fraction, 10, 64)
	}
	if minutes >= 60 || seconds >= 60 {
		return 0, false
	}
	value := ((h*60+minutes)*60+seconds)*1000 + ms
	if value > MaxDurationMS {
		return 0, false
	}
	return value, true
}

// plainCueText reduces one cue body to the words a player draws.
func plainCueText(body string) (text string, italic, top bool) {
	for _, block := range assOverride.FindAllString(body, -1) {
		if m := assAlignment.FindStringSubmatch(block); m != nil {
			n, _ := strconv.Atoi(m[2])
			// ASS numpad alignment (\an7..\an9) vs legacy SSA alignment (\a5..\a7).
			if m[1] == "n" && n >= 7 && n <= 9 || m[1] == "" && n >= 5 && n <= 7 {
				top = true
			}
		}
		if strings.Contains(block, `\i1`) && strings.HasPrefix(strings.TrimSpace(body), block) {
			italic = true
		}
	}
	body = assOverride.ReplaceAllString(body, "")
	italic = italic || isItalicWrapped(body)
	body = markupTag.ReplaceAllString(body, "")
	body = strings.NewReplacer(`\N`, "\n", `\n`, "\n", `\h`, " ").Replace(body)
	body = html.UnescapeString(body)
	body = strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\t':
			return r
		case r == '\u00a0':
			return ' '
		case unicode.IsControl(r), unicode.Is(unicode.Cf, r) && r != '\u200d' && r != '\u200c':
			return -1
		}
		return r
	}, body)
	lines := strings.Split(body, "\n")
	kept := lines[:0]
	for _, line := range lines {
		if line = strings.TrimSpace(line); line != "" {
			kept = append(kept, line)
		}
	}
	text = strings.Join(kept, "\n")
	// A cue this long is a broken file, not a subtitle; keep the part that fits
	// rather than losing the whole track.
	for len(text) > MaxCueBytes {
		_, size := utf8.DecodeLastRuneInString(text)
		text = text[:len(text)-size]
	}
	return text, italic, top
}

// ParseTolerant reads SRT or WebVTT as it is actually written. It returns cues in
// presentation order. It fails only when the file holds no readable cue at all or
// exceeds the capacity every subtitle is held to.
func ParseTolerant(raw []byte, format string, durationUS int64) ([]StyledCue, error) {
	return ParseTolerantWithLanguage(raw, format, durationUS, "")
}

// ParseTolerantWithLanguage parses SRT, WebVTT, SAMI, or TTML using the track's
// language as a charset prior for non-UTF-8 files.
func ParseTolerantWithLanguage(raw []byte, format string, durationUS int64, language string) ([]StyledCue, error) {
	if format == "smi" || format == "sami" {
		return parseSAMI(raw, durationUS, language)
	}
	if format == "ttml" || format == "dfxp" {
		return parseTTML(raw, durationUS, language)
	}
	if format != "srt" && format != "vtt" {
		return nil, ErrText
	}
	decoded, err := DecodeSubtitleText(raw, language)
	if err != nil {
		return nil, err
	}
	text := strings.TrimPrefix(string(decoded), "\ufeff")
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	limitMS := int64(0)
	if durationUS > 0 {
		limitMS = durationUS/1000 + 2000
	}

	var cues []StyledCue
	lines := strings.Split(text, "\n")
	for i := 0; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		isVTTBlock := format == "vtt" && (trimmed == "NOTE" || strings.HasPrefix(trimmed, "NOTE ") || strings.HasPrefix(trimmed, "NOTE\t") ||
			trimmed == "STYLE" || trimmed == "REGION")
		if isVTTBlock {
			for i+1 < len(lines) && strings.TrimSpace(lines[i+1]) != "" {
				i++
			}
			continue
		}
		m := tolerantTiming.FindStringSubmatch(lines[i])
		if m == nil {
			continue
		}
		start, ok1 := tolerantStampMS(m[1])
		end, ok2 := tolerantStampMS(m[2])
		if !ok1 || !ok2 || end <= start {
			continue
		}
		if limitMS > 0 {
			if start >= limitMS {
				continue
			}
			end = min(end, limitMS)
		}
		endLine := i + 1
		for endLine < len(lines) && strings.TrimSpace(lines[endLine]) != "" && !strings.Contains(lines[endLine], "-->") {
			endLine++
		}
		bodyLines := lines[i+1 : endLine]
		// Without a separator an SRT counter belongs to the next timing line.
		if endLine < len(lines) && strings.Contains(lines[endLine], "-->") && len(bodyLines) > 1 {
			if _, e := strconv.Atoi(strings.TrimSpace(bodyLines[len(bodyLines)-1])); e == nil {
				bodyLines = bodyLines[:len(bodyLines)-1]
			}
		}
		body, italic, top := plainCueText(strings.Join(bodyLines, "\n"))
		if body == "" {
			continue
		}
		if l := vttLine.FindStringSubmatch(m[3]); l != nil {
			if v, e := strconv.ParseFloat(l[1], 64); e == nil && (l[2] == "%" && v < 50 || l[2] == "" && v >= 0 && v < 8) {
				top = true
			}
		}
		cues = append(cues, StyledCue{StartMS: start, EndMS: end, Text: body, Italic: italic, Top: top})
		if len(cues) > MaxCues {
			return nil, ErrCapacity
		}
		i = endLine - 1
	}
	if len(cues) == 0 {
		return nil, ErrText
	}
	sort.SliceStable(cues, func(i, j int) bool { return cues[i].StartMS < cues[j].StartMS })
	return cues, nil
}

// ParseASSAsText reads an ASS or SSA script for a player that draws plain text.
// Override tags are removed, vector drawings are skipped, and the lines that
// typesetters stack at one instant for a layered effect collapse into one.
func ParseASSAsText(raw []byte, durationUS int64) ([]StyledCue, error) {
	return ParseASSAsTextWithLanguage(raw, durationUS, "")
}

// ParseASSAsTextWithLanguage reads an ASS or SSA script as plain text using the
// track language as a charset prior for legacy encodings.
func ParseASSAsTextWithLanguage(raw []byte, durationUS int64, language string) ([]StyledCue, error) {
	decoded, err := DecodeSubtitleText(raw, language)
	if err != nil {
		return nil, err
	}
	text := strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(string(decoded), "\ufeff"), "\r\n", "\n"), "\r", "\n")
	limitMS := int64(0)
	if durationUS > 0 {
		limitMS = durationUS/1000 + 2000
	}
	startColumn, endColumn, textColumn, columns := 1, 2, 9, 10
	inEvents := false
	seen := map[string]bool{}
	var cues []StyledCue
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if len(line) > MaxCueBytes*4 {
			continue
		}
		if strings.HasPrefix(line, "[") {
			inEvents = strings.EqualFold(line, "[Events]")
			continue
		}
		if !inEvents {
			continue
		}
		if rest, ok := cutPrefixFold(line, "Format:"); ok {
			fields := strings.Split(rest, ",")
			if len(fields) < 3 || len(fields) > 32 {
				columns = 0
				continue
			}
			startColumn, endColumn, textColumn = -1, -1, -1
			columns = len(fields)
			for i, f := range fields {
				switch strings.ToLower(strings.TrimSpace(f)) {
				case "start":
					startColumn = i
				case "end":
					endColumn = i
				case "text":
					textColumn = i
				}
			}
			continue
		}
		rest, ok := cutPrefixFold(line, "Dialogue:")
		if !ok || columns < 3 || startColumn < 0 || endColumn < 0 || textColumn != columns-1 {
			continue
		}
		fields := strings.SplitN(rest, ",", columns)
		if len(fields) != columns || startColumn >= columns || endColumn >= columns || textColumn >= columns {
			continue
		}
		start, e1 := assTimestamp(strings.TrimSpace(fields[startColumn]))
		end, e2 := assTimestamp(strings.TrimSpace(fields[endColumn]))
		if e1 != nil || e2 != nil || end <= start || end > MaxDurationMS || start > MaxDurationMS {
			continue
		}
		if limitMS > 0 {
			if start >= limitMS {
				continue
			}
			if end > limitMS {
				end = limitMS
			}
		}
		body := fields[textColumn]
		// \p1 and above inside an override block switch the line to vector drawing; its "text" is a path.
		isDrawing := false
		for _, block := range assOverride.FindAllString(body, -1) {
			if assDrawing.MatchString(block) {
				isDrawing = true
				break
			}
		}
		if isDrawing {
			continue
		}
		plain, italic, top := plainCueText(body)
		if plain == "" {
			continue
		}
		key := strconv.FormatInt(start, 10) + "|" + strconv.FormatInt(end, 10) + "|" + plain
		if seen[key] {
			continue
		}
		seen[key] = true
		cues = append(cues, StyledCue{StartMS: start, EndMS: end, Text: plain, Italic: italic, Top: top})
		if len(cues) > MaxCues {
			return nil, ErrCapacity
		}
	}
	if len(cues) == 0 {
		return nil, ErrText
	}
	sort.SliceStable(cues, func(i, j int) bool { return cues[i].StartMS < cues[j].StartMS })
	return cues, nil
}

func cutPrefixFold(s, prefix string) (string, bool) {
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return "", false
	}
	return s[len(prefix):], true
}

func validRender(v string) bool { return v == "" || v == "text" || v == "styled" }

// renderChoice applies the text-or-styled choice to a canonical subtitle. Only a
// styled text script has a choice to make: a plain document is already text, and
// a bitmap track has no text to keep. A script that cannot be read as text stays
// styled rather than being lost.
func renderChoice(canonical []byte, render string, durationUS int64) []byte {
	var asset RenderAsset
	if json.Unmarshal(canonical, &asset) != nil || asset.Version != 2 || (asset.Format != "ass" && asset.Format != "ssa") {
		return canonical
	}
	if !asset.TextOnly {
		if render == "styled" {
			return canonical
		}
		var err error
		asset, err = DecodeRenderAsset(canonical)
		if err != nil {
			return canonical
		}
	}
	cues, err := ParseASSAsText(asset.Data, durationUS)
	if err != nil {
		return canonical
	}
	document, err := textDocument(cues)
	if err != nil {
		return canonical
	}
	var d Document
	_ = json.Unmarshal(document, &d)
	d.SkippedCues = max(0, strings.Count(strings.ToLower(string(asset.Data)), "dialogue:")-len(cues))
	document, _ = json.Marshal(d)
	return document
}
