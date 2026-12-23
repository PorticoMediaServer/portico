package live

import (
	"bufio"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// ParseGuide reads an XMLTV guide and calls channel and programme with what it finds, one at
// a time, never holding the whole guide. Common HTML entities and bare '&' are tolerated
// without allowing DOCTYPE entity declarations. A malformed section is skipped, and reading
// goes on from the next <channel> or <programme>. A guide which stops before its </tv> is an
// error: what is missing would otherwise look like programmes the source took out.
func ParseGuide(r io.Reader, report *LiveSourceReport, channel func(GuideChannel) error, programme func(Programme) error) error {
	src := &guideSource{r: bufio.NewReader(&xmlSafeReader{r: r}), left: maxElement}
	dec := src.decoder()
	depth, root, whole := 0, false, false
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
	// skipSection goes on after a syntax error, which a decoder answers for ever after: a new
	// one takes over at the next element.
	skipSection := func() error {
		report.SkippedProgrammes++
		report.note("A malformed section of the guide was skipped.")
		depth = 0
		err := src.nextElement()
		if err == io.EOF {
			return errGuideCut
		}
		dec = src.decoder()
		return err
	}
	for {
		src.within = false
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
			if whole {
				break // what follows the guide's end does not matter
			}
			if err := skipSection(); err != nil {
				return err
			}
			continue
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
				root, whole = true, false
				continue
			}
			src.left, src.within = maxElement, true // each channel and programme has its own budget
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
					if err := skipSection(); err != nil {
						return err
					}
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
				if err != nil {
					if errors.Is(err, errElementTooLarge) {
						return err
					}
					if err := skipSection(); err != nil {
						return err
					}
					continue
				}
				depth--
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
					if err := skipSection(); err != nil {
						return err
					}
					continue
				}
				depth--
			}
		case xml.EndElement:
			// The decoder also closes elements by itself after a mismatched tag.
			if depth--; depth == 0 && src.closes() {
				whole = true
			}
		}
	}
	if !root {
		return fmt.Errorf("this is not an XMLTV guide")
	}
	if !whole {
		return errGuideCut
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

var errGuideCut = errors.New("the guide stops before its end")

// errElementInside is a <programme> or <channel> beginning inside another, whose own end is
// therefore missing.
var errElementInside = errors.New("an element of the guide has no end")

// guideSource gives a decoder its guide one byte at a time. The decoder then never reads
// ahead, so after a syntax error a new one can go on from exactly there. It also fails a read
// once the element being read has taken more than its budget, and when another element begins
// inside it.
type guideSource struct {
	r       *bufio.Reader
	decoded bool   // the guide's own encoding is already taken care of
	again   []byte // read once more before r
	tag     []byte // the tag last read or being read, from its '<'
	left    int64
	within  bool // an element is being read
	inside  bool // the last read failed because another began inside it
}

// maxTag is how much of a tag matters: enough for the names looked for.
const maxTag = 32

func (s *guideSource) decoder() *xml.Decoder {
	dec := xml.NewDecoder(s)
	dec.Strict = false
	dec.Entity = xmltvEntities
	dec.CharsetReader = func(name string, _ io.Reader) (io.Reader, error) {
		if s.decoded {
			return s, nil
		}
		r, err := charset(name, s.r)
		if err != nil {
			return nil, err
		}
		s.r, s.decoded = bufio.NewReader(r), true
		return s, nil
	}
	return dec
}

func (s *guideSource) ReadByte() (byte, error) {
	if s.left <= 0 {
		return 0, errElementTooLarge
	}
	s.left--
	return s.next()
}

// Read is there for the decoder's sake, which only ever uses ReadByte.
func (s *guideSource) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	b, err := s.ReadByte()
	if err != nil {
		return 0, err
	}
	p[0] = b
	return 1, nil
}

func (s *guideSource) next() (byte, error) {
	if len(s.again) > 0 {
		b := s.again[0]
		s.again = s.again[1:]
		s.follow(b)
		return b, nil
	}
	b, err := s.r.ReadByte()
	if err != nil {
		return 0, err
	}
	s.follow(b)
	if s.within && s.starts() {
		s.inside = true
		return 0, errElementInside
	}
	return b, nil
}

func (s *guideSource) follow(b byte) {
	if b == '<' {
		s.tag = s.tag[:0]
	}
	if len(s.tag) < maxTag && (b == '<' || len(s.tag) > 0) {
		s.tag = append(s.tag, b)
	}
}

// starts says whether the byte just read is the one after the name of a new element.
func (s *guideSource) starts() bool {
	for _, name := range []string{"<programme", "<channel"} {
		if len(s.tag) == len(name)+1 && string(s.tag[:len(name)]) == name {
			return strings.IndexByte(" \t\r\n>/", s.tag[len(name)]) >= 0
		}
	}
	return false
}

// closes says whether the last tag read is the guide's own end.
func (s *guideSource) closes() bool {
	rest, ok := strings.CutPrefix(string(s.tag), "</tv")
	return ok && strings.TrimSpace(rest) == ">"
}

// nextElement passes over the guide up to the next element or its end, and puts that back
// to be read as if the guide began there.
func (s *guideSource) nextElement() error {
	found := s.inside
	s.within, s.inside = false, false
	for !found {
		if _, err := s.next(); err != nil {
			return err
		}
		found = s.starts() || s.closes()
	}
	s.again = append([]byte("<tv>"), s.tag...)
	s.tag, s.left = s.tag[:0], maxElement
	return nil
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

func charset(name string, r io.Reader) (io.Reader, error) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "utf-8", "utf8":
		return &xmlSafeReader{r: r}, nil
	case "iso-8859-1", "iso8859-1", "latin1", "latin-1", "windows-1252", "cp1252", "win-1252":
		return &cp1252Reader{r: bufio.NewReader(r)}, nil
	}
	return nil, fmt.Errorf("the guide's encoding %q is not one this server reads", name)
}
