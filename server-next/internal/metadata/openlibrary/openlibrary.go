// Package openlibrary reads book metadata from Open Library's public REST and Covers APIs.
package openlibrary

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/fetch"
)

const (
	Origin       = "https://openlibrary.org"
	CoversOrigin = "https://covers.openlibrary.org"
	Every        = time.Second
)

// Client is shared by all Open Library book libraries so they share one 1 req/s pace.
type Client struct {
	origin string
	covers string
	http   *fetch.Client
}

// New creates an Open Library client paced at every.
func New(origin, covers string, every time.Duration) *Client {
	return &Client{
		origin: strings.TrimRight(origin, "/"),
		covers: strings.TrimRight(covers, "/"),
		http:   fetch.New("openlibrary", every, 30*time.Second),
	}
}

func (*Client) Name() string { return "openlibrary" }

var (
	workIDRe   = regexp.MustCompile(`^OL[0-9]{1,12}W$`)
	authorIDRe = regexp.MustCompile(`^OL[0-9]{1,12}A$`)
	isbnClean  = regexp.MustCompile(`[^0-9Xx]`)
	yearRe     = regexp.MustCompile(`\b(1[0-9]{3}|20[0-9]{2})\b`)
)

func (c *Client) get(ctx context.Context, path string, query url.Values, out any) error {
	addr := c.origin + path
	if len(query) > 0 {
		addr += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, addr, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	raw, err := c.http.Do(req)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

type searchResponse struct {
	Docs []searchDoc `json:"docs"`
}

type searchDoc struct {
	Key              string   `json:"key"`
	Title            string   `json:"title"`
	AuthorName       []string `json:"author_name"`
	FirstPublishYear int      `json:"first_publish_year"`
	CoverI           int      `json:"cover_i"`
	EditionCount     int      `json:"edition_count"`
	ISBN             []string `json:"isbn"`
}

func (c *Client) Search(ctx context.Context, q metadata.Query) ([]metadata.Candidate, error) {
	if q.Kind != "book" {
		return nil, nil
	}
	// Try ISBN lookup first when an ISBN external ID is supplied.
	for _, id := range q.IDs {
		if id.Provider != "isbn" {
			continue
		}
		isbn := isbnClean.ReplaceAllString(id.ID, "")
		if len(isbn) != 10 && len(isbn) != 13 {
			continue
		}
		params := url.Values{
			"isbn":   {isbn},
			"fields": {"key,title,author_name,first_publish_year,cover_i,edition_count"},
			"limit":  {"5"},
		}
		var resp searchResponse
		if err := c.get(ctx, "/search.json", params, &resp); err != nil {
			return nil, err
		}
		for _, doc := range resp.Docs {
			if wid := parseWorkID(doc.Key); wid != "" {
				return []metadata.Candidate{c.candidate(wid, doc, true)}, nil
			}
		}
	}
	title := strings.TrimSpace(q.Title)
	if title == "" {
		return nil, nil
	}
	params := url.Values{
		"title":  {title},
		"fields": {"key,title,author_name,first_publish_year,cover_i,edition_count"},
		"limit":  {"10"},
	}
	if author := strings.TrimSpace(q.Creator); author != "" {
		params.Set("author", author)
	}
	var resp searchResponse
	if err := c.get(ctx, "/search.json", params, &resp); err != nil {
		return nil, err
	}
	var out []metadata.Candidate
	for _, doc := range resp.Docs[:min(len(resp.Docs), 10)] {
		wid := parseWorkID(doc.Key)
		if wid == "" || strings.TrimSpace(doc.Title) == "" {
			continue
		}
		out = append(out, c.candidate(wid, doc, false))
	}
	return out, nil
}

func (c *Client) candidate(workID string, doc searchDoc, exact bool) metadata.Candidate {
	return metadata.Candidate{
		Ref:        metadata.Ref{Provider: "openlibrary", Kind: "book", ID: workID},
		Title:      strings.TrimSpace(doc.Title),
		Year:       doc.FirstPublishYear,
		PosterURL:  c.coverURL(doc.CoverI),
		Popularity: float64(doc.EditionCount),
		Exact:      exact,
	}
}

type olText string

func (t *olText) UnmarshalJSON(b []byte) error {
	var s string
	if json.Unmarshal(b, &s) == nil {
		*t = olText(strings.TrimSpace(s))
		return nil
	}
	var obj struct {
		Value string `json:"value"`
	}
	if json.Unmarshal(b, &obj) == nil {
		*t = olText(strings.TrimSpace(obj.Value))
		return nil
	}
	return nil
}

type workResponse struct {
	Key              string `json:"key"`
	Title            string `json:"title"`
	Description      olText `json:"description"`
	FirstPublishDate string `json:"first_publish_date"`
	Covers           []int  `json:"covers"`
	Subjects         []string `json:"subjects"`
	Authors          []struct {
		Author struct {
			Key string `json:"key"`
		} `json:"author"`
	} `json:"authors"`
}

type editionsResponse struct {
	Entries []struct {
		Publishers  []string `json:"publishers"`
		PublishDate string   `json:"publish_date"`
		ISBN13      []string `json:"isbn_13"`
		ISBN10      []string `json:"isbn_10"`
		Covers      []int    `json:"covers"`
		Languages   []struct {
			Key string `json:"key"`
		} `json:"languages"`
	} `json:"entries"`
}

type authorResponse struct {
	Name string `json:"name"`
}

func (c *Client) Details(ctx context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
	if ref.Kind != "book" || !workIDRe.MatchString(ref.ID) {
		return metadata.Record{}, metadata.ErrNotFound
	}
	var w workResponse
	if err := c.get(ctx, "/works/"+ref.ID+".json", nil, &w); err != nil {
		return metadata.Record{}, err
	}
	if strings.TrimSpace(w.Title) == "" {
		return metadata.Record{}, metadata.ErrNotFound
	}
	rec := metadata.Record{
		Ref:      metadata.Ref{Provider: "openlibrary", Kind: "book", ID: ref.ID},
		Title:    strings.TrimSpace(w.Title),
		Overview: string(w.Description),
		Year:     parseYear(w.FirstPublishDate),
	}
	seenGenres := map[string]bool{}
	for _, s := range w.Subjects {
		s = strings.TrimSpace(s)
		if s == "" || len(s) > 64 || seenGenres[strings.ToLower(s)] {
			continue
		}
		seenGenres[strings.ToLower(s)] = true
		rec.Genres = append(rec.Genres, s)
		if len(rec.Genres) >= 8 {
			break
		}
	}
	for _, a := range w.Authors[:min(len(w.Authors), 5)] {
		aid := strings.TrimPrefix(a.Author.Key, "/authors/")
		if !authorIDRe.MatchString(aid) {
			continue
		}
		var ar authorResponse
		if err := c.get(ctx, "/authors/"+aid+".json", nil, &ar); err == nil && strings.TrimSpace(ar.Name) != "" {
			rec.Credits = append(rec.Credits, metadata.Credit{
				Person: metadata.Ref{Provider: "openlibrary", Kind: "person", ID: aid},
				Name:   strings.TrimSpace(ar.Name),
				Role:   "author",
			})
		}
	}
	// Enrich with publisher, ISBN and fallback cover/year from the work's editions.
	var ed editionsResponse
	if err := c.get(ctx, "/works/"+ref.ID+"/editions.json", url.Values{"limit": {"5"}}, &ed); err == nil {
		for _, e := range ed.Entries {
			if len(rec.Studios) == 0 && len(e.Publishers) > 0 && strings.TrimSpace(e.Publishers[0]) != "" {
				rec.Studios = []string{strings.TrimSpace(e.Publishers[0])}
			}
			if rec.Year == 0 {
				rec.Year = parseYear(e.PublishDate)
			}
			if len(rec.OtherIDs) == 0 {
				if len(e.ISBN13) > 0 {
					rec.OtherIDs = append(rec.OtherIDs, metadata.Ref{Provider: "isbn", Kind: "book", ID: strings.TrimSpace(e.ISBN13[0])})
				} else if len(e.ISBN10) > 0 {
					rec.OtherIDs = append(rec.OtherIDs, metadata.Ref{Provider: "isbn", Kind: "book", ID: strings.TrimSpace(e.ISBN10[0])})
				}
			}
			if len(w.Covers) == 0 && len(e.Covers) > 0 {
				w.Covers = e.Covers
			}
		}
	}
	for _, cid := range w.Covers {
		if u := c.coverURL(cid); u != "" {
			rec.Pictures = append(rec.Pictures, metadata.Picture{Role: "cover", URL: u})
			break
		}
	}
	return rec, nil
}

func (*Client) Children(_ context.Context, _ metadata.Ref, _ int, _ metadata.Locale) ([]metadata.Record, error) {
	return nil, metadata.ErrNotFound
}

func (c *Client) coverURL(coverID int) string {
	if coverID <= 0 || c.covers == "" {
		return ""
	}
	return fmt.Sprintf("%s/b/id/%d-L.jpg", c.covers, coverID)
}

func parseWorkID(key string) string {
	id := strings.TrimPrefix(strings.TrimSpace(key), "/works/")
	if workIDRe.MatchString(id) {
		return id
	}
	return ""
}

func parseYear(s string) int {
	if m := yearRe.FindString(s); m != "" {
		y, _ := strconv.Atoi(m)
		return y
	}
	return 0
}
