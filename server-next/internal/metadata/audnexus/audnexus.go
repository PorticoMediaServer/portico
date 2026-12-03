// Package audnexus reads audiobook metadata from Audnexus (api.audnex.us) and discovers
// ASINs by title and author through Audible's open catalog search endpoint.
package audnexus

import (
	"context"
	"encoding/json"
	"html"
	"math"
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
	Origin       = "https://api.audnex.us"
	SearchOrigin = "https://api.audible.com"
	Every        = 500 * time.Millisecond
)

// Client talks to Audnexus for audiobook details by ASIN and Audible catalog search for
// title/author discovery.
type Client struct {
	origin       string
	searchOrigin string
	http         *fetch.Client
}

// New creates an Audnexus client paced at every.
func New(origin, searchOrigin string, every time.Duration) *Client {
	return &Client{
		origin:       strings.TrimRight(origin, "/"),
		searchOrigin: strings.TrimRight(searchOrigin, "/"),
		http:         fetch.New("audnexus", every, 30*time.Second),
	}
}

func (*Client) Name() string { return "audnexus" }

var (
	asinRe  = regexp.MustCompile(`^[A-Z0-9]{10}$`)
	stripRe = regexp.MustCompile(`(?s)<[^>]*>`)
)

func (c *Client) get(ctx context.Context, base, path string, query url.Values, out any) error {
	addr := base + path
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

type audnexusBook struct {
	ASIN          string `json:"asin"`
	Title         string `json:"title"`
	Subtitle      string `json:"subtitle"`
	Description   string `json:"description"`
	Summary       string `json:"summary"`
	ReleaseDate   string `json:"releaseDate"`
	PublisherName string `json:"publisherName"`
	Language      string `json:"language"`
	Rating        string `json:"rating"`
	ISBN          string `json:"isbn"`
	Image         string `json:"image"`
	Authors       []struct {
		ASIN string `json:"asin"`
		Name string `json:"name"`
	} `json:"authors"`
	Narrators []struct {
		Name string `json:"name"`
	} `json:"narrators"`
	Genres []struct {
		Name string `json:"name"`
		Type string `json:"type"`
	} `json:"genres"`
	SeriesPrimary *struct {
		Name     string `json:"name"`
		Position string `json:"position"`
	} `json:"seriesPrimary"`
}

type catalogResponse struct {
	Products []struct {
		ASIN          string            `json:"asin"`
		Title         string            `json:"title"`
		ReleaseDate   string            `json:"release_date"`
		PublisherSum  string            `json:"publisher_summary"`
		ProductImages map[string]string `json:"product_images"`
	} `json:"products"`
}

func (c *Client) Search(ctx context.Context, q metadata.Query) ([]metadata.Candidate, error) {
	if q.Kind != "audiobook" {
		return nil, nil
	}
	for _, id := range q.IDs {
		if id.Provider != "asin" && id.Provider != "audible" {
			continue
		}
		asin := strings.ToUpper(strings.TrimSpace(id.ID))
		if !asinRe.MatchString(asin) {
			continue
		}
		var b audnexusBook
		if err := c.get(ctx, c.origin, "/books/"+asin, regionQuery(q.Locale), &b); err != nil {
			if err == metadata.ErrNotFound {
				continue
			}
			return nil, err
		}
		if strings.TrimSpace(b.Title) != "" {
			return []metadata.Candidate{{
				Ref:       metadata.Ref{Provider: "audnexus", Kind: "audiobook", ID: asin},
				Title:     strings.TrimSpace(b.Title),
				Year:      parseDateYear(b.ReleaseDate),
				Overview:  cleanHTML(firstText(b.Summary, b.Description)),
				PosterURL: c.picture(b.Image),
				Exact:     true,
			}}, nil
		}
	}
	title := strings.TrimSpace(q.Title)
	if title == "" {
		return nil, nil
	}
	params := url.Values{
		"title":           {title},
		"num_results":     {"10"},
		"response_groups": {"product_desc,product_attrs,contributors,media,series"},
	}
	if author := strings.TrimSpace(q.Creator); author != "" {
		params.Set("author", author)
	}
	var resp catalogResponse
	if err := c.get(ctx, c.searchOrigin, "/1.0/catalog/products", params, &resp); err != nil {
		return nil, err
	}
	var out []metadata.Candidate
	for _, p := range resp.Products[:min(len(resp.Products), 10)] {
		asin := strings.ToUpper(strings.TrimSpace(p.ASIN))
		if !asinRe.MatchString(asin) || strings.TrimSpace(p.Title) == "" {
			continue
		}
		out = append(out, metadata.Candidate{
			Ref:       metadata.Ref{Provider: "audnexus", Kind: "audiobook", ID: asin},
			Title:     strings.TrimSpace(p.Title),
			Year:      parseDateYear(p.ReleaseDate),
			Overview:  cleanHTML(p.PublisherSum),
			PosterURL: c.picture(bestProductImage(p.ProductImages)),
		})
	}
	return out, nil
}

func (c *Client) Details(ctx context.Context, ref metadata.Ref, locale metadata.Locale) (metadata.Record, error) {
	asin := strings.ToUpper(strings.TrimSpace(ref.ID))
	if ref.Kind != "audiobook" || !asinRe.MatchString(asin) {
		return metadata.Record{}, metadata.ErrNotFound
	}
	var b audnexusBook
	if err := c.get(ctx, c.origin, "/books/"+asin, regionQuery(locale), &b); err != nil {
		return metadata.Record{}, err
	}
	if strings.TrimSpace(b.Title) == "" {
		return metadata.Record{}, metadata.ErrNotFound
	}
	rec := metadata.Record{
		Ref:              metadata.Ref{Provider: "audnexus", Kind: "audiobook", ID: asin},
		Title:            strings.TrimSpace(b.Title),
		Tagline:          strings.TrimSpace(b.Subtitle),
		Overview:         cleanHTML(firstText(b.Summary, b.Description)),
		Year:             parseDateYear(b.ReleaseDate),
		ReleaseDate:      parseISODate(b.ReleaseDate),
		OriginalLanguage: strings.TrimSpace(b.Language),
		OtherIDs:         []metadata.Ref{{Provider: "asin", Kind: "audiobook", ID: asin}},
	}
	if pub := strings.TrimSpace(b.PublisherName); pub != "" {
		rec.Studios = []string{pub}
	}
	if isbn := strings.TrimSpace(b.ISBN); isbn != "" {
		rec.OtherIDs = append(rec.OtherIDs, metadata.Ref{Provider: "isbn", Kind: "audiobook", ID: isbn})
	}
	if rating, err := strconv.ParseFloat(strings.TrimSpace(b.Rating), 64); err == nil && rating > 0 && rating <= 5 {
		rec.Rating = math.Round(rating*20) / 10
	}
	for _, a := range b.Authors {
		if name := strings.TrimSpace(a.Name); name != "" {
			var person metadata.Ref
			if aid := strings.ToUpper(strings.TrimSpace(a.ASIN)); asinRe.MatchString(aid) {
				person = metadata.Ref{Provider: "audnexus", Kind: "person", ID: aid}
			}
			rec.Credits = append(rec.Credits, metadata.Credit{Person: person, Name: name, Role: "author"})
		}
	}
	for _, n := range b.Narrators {
		if name := strings.TrimSpace(n.Name); name != "" {
			rec.Credits = append(rec.Credits, metadata.Credit{Name: name, Role: "narrator"})
		}
	}
	seenGenres := map[string]bool{}
	for _, g := range b.Genres {
		name := strings.TrimSpace(g.Name)
		if name == "" || seenGenres[strings.ToLower(name)] {
			continue
		}
		seenGenres[strings.ToLower(name)] = true
		rec.Genres = append(rec.Genres, name)
	}
	if b.SeriesPrimary != nil && strings.TrimSpace(b.SeriesPrimary.Name) != "" {
		rec.SeriesName = strings.TrimSpace(b.SeriesPrimary.Name)
		if pos, err := strconv.ParseFloat(strings.TrimSpace(b.SeriesPrimary.Position), 64); err == nil && pos >= 1 {
			rec.SeriesPosition = int(pos)
		}
	}
	if img := c.picture(b.Image); img != "" {
		rec.Pictures = append(rec.Pictures, metadata.Picture{Role: "cover", URL: img})
	}
	return rec, nil
}

func (*Client) Children(_ context.Context, _ metadata.Ref, _ int, _ metadata.Locale) ([]metadata.Record, error) {
	return nil, metadata.ErrNotFound
}

func regionQuery(locale metadata.Locale) url.Values {
	region := strings.ToLower(strings.TrimSpace(locale.Region))
	switch region {
	case "us", "uk", "ca", "au", "de", "fr", "it", "es", "jp", "in":
		return url.Values{"region": {region}}
	default:
		return url.Values{"region": {"us"}}
	}
}

func (c *Client) picture(address string) string {
	address = strings.TrimSpace(address)
	if strings.HasPrefix(address, "https://m.media-amazon.com/") ||
		strings.HasPrefix(address, "https://images-na.ssl-images-amazon.com/") ||
		(c.origin != Origin && strings.HasPrefix(address, c.origin+"/")) ||
		(c.searchOrigin != SearchOrigin && strings.HasPrefix(address, c.searchOrigin+"/")) {
		return address
	}
	return ""
}

func bestProductImage(images map[string]string) string {
	bestKey, bestURL := 0, ""
	for k, u := range images {
		if n, err := strconv.Atoi(k); err == nil && n >= bestKey && u != "" {
			bestKey, bestURL = n, u
		}
	}
	return bestURL
}

func cleanHTML(s string) string {
	s = html.UnescapeString(stripRe.ReplaceAllString(s, " "))
	return strings.Join(strings.Fields(s), " ")
}

func firstText(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func parseISODate(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 10 {
		date := s[:10]
		if _, err := time.Parse("2006-01-02", date); err == nil {
			return date
		}
	}
	return ""
}

func parseDateYear(s string) int {
	if date := parseISODate(s); len(date) >= 4 {
		y, _ := strconv.Atoi(date[:4])
		return y
	}
	if len(s) >= 4 {
		if y, err := strconv.Atoi(s[:4]); err == nil && y >= 1000 && y <= 9999 {
			return y
		}
	}
	return 0
}
