// Package comicvine reads comic volume and issue metadata from ComicVine's REST API
// using the owner's free API key.
package comicvine

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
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
	Origin = "https://comicvine.gamespot.com/api"
	// ComicVine allows ~200 requests per hour per resource.
	Every = 18 * time.Second
)

// Client talks to ComicVine's API with the owner's API key and rate limit.
type Client struct {
	apiKey string
	origin string
	http   *fetch.Client
}

// New creates a ComicVine client authenticated with apiKey and paced at every.
func New(apiKey, origin string, every time.Duration) *Client {
	return &Client{
		apiKey: strings.TrimSpace(apiKey),
		origin: strings.TrimRight(origin, "/"),
		http:   fetch.New("comicvine", every, 30*time.Second),
	}
}

func (*Client) Name() string { return "comicvine" }

var (
	stripRe    = regexp.MustCompile(`(?s)<[^>]*>`)
	numericRe  = regexp.MustCompile(`^[0-9]{1,12}$`)
	prefixedRe = regexp.MustCompile(`^(4000|4050)-([0-9]{1,12})$`)
)

func (c *Client) get(ctx context.Context, path string, query url.Values, out any) error {
	if query == nil {
		query = url.Values{}
	}
	query.Set("api_key", c.apiKey)
	query.Set("format", "json")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.origin+path+"?"+query.Encode(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	raw, err := c.http.Do(req)
	if err != nil {
		return err
	}
	var env struct {
		StatusCode int             `json:"status_code"`
		Error      string          `json:"error"`
		Results    json.RawMessage `json:"results"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return err
	}
	switch env.StatusCode {
	case 1:
		if len(env.Results) == 0 || string(env.Results) == "null" {
			return metadata.ErrNotFound
		}
		return json.Unmarshal(env.Results, out)
	case 100:
		return metadata.StatusError{Provider: "comicvine", Status: http.StatusUnauthorized, Path: path}
	case 101:
		return metadata.ErrNotFound
	case 107:
		return metadata.StatusError{Provider: "comicvine", Status: http.StatusTooManyRequests, Path: path}
	default:
		return metadata.StatusError{Provider: "comicvine", Status: http.StatusBadGateway, Path: path}
	}
}

type cvImage struct {
	SuperURL    string `json:"super_url"`
	OriginalURL string `json:"original_url"`
	MediumURL   string `json:"medium_url"`
}

func (img cvImage) best() string {
	for _, u := range []string{img.SuperURL, img.OriginalURL, img.MediumURL} {
		if strings.TrimSpace(u) != "" {
			return strings.TrimSpace(u)
		}
	}
	return ""
}

type searchEntry struct {
	ID           int     `json:"id"`
	ResourceType string  `json:"resource_type"`
	Name         string  `json:"name"`
	IssueNumber  string  `json:"issue_number"`
	StartYear    string  `json:"start_year"`
	CoverDate    string  `json:"cover_date"`
	Deck         string  `json:"deck"`
	Description  string  `json:"description"`
	CountIssues  int     `json:"count_of_issues"`
	Image        cvImage `json:"image"`
	Volume       *struct {
		Name string `json:"name"`
	} `json:"volume"`
}

func (c *Client) Search(ctx context.Context, q metadata.Query) ([]metadata.Candidate, error) {
	if q.Kind != "comic_series" && q.Kind != "comic" {
		return nil, nil
	}
	title := strings.TrimSpace(q.Title)
	if title == "" {
		return nil, nil
	}
	resources := "volume"
	if q.Kind == "comic" {
		resources = "issue,volume"
	}
	params := url.Values{
		"resources": {resources},
		"query":     {title},
		"limit":     {"10"},
	}
	var results []searchEntry
	if err := c.get(ctx, "/search/", params, &results); err != nil {
		return nil, err
	}
	var out []metadata.Candidate
	for _, entry := range results[:min(len(results), 10)] {
		if entry.ID <= 0 {
			continue
		}
		prefix := "4050-"
		if entry.ResourceType == "issue" {
			prefix = "4000-"
		}
		name := strings.TrimSpace(entry.Name)
		if name == "" && entry.Volume != nil && strings.TrimSpace(entry.Volume.Name) != "" {
			name = strings.TrimSpace(entry.Volume.Name)
			if num := strings.TrimSpace(entry.IssueNumber); num != "" {
				name += " #" + num
			}
		}
		if name == "" {
			continue
		}
		year := parseYear(entry.StartYear)
		if year == 0 {
			year = parseYear(entry.CoverDate)
		}
		out = append(out, metadata.Candidate{
			Ref:        metadata.Ref{Provider: "comicvine", Kind: q.Kind, ID: prefix + strconv.Itoa(entry.ID)},
			Title:      name,
			Year:       year,
			Overview:   cleanHTML(firstText(entry.Deck, entry.Description)),
			PosterURL:  c.picture(entry.Image.best()),
			Popularity: float64(entry.CountIssues),
		})
	}
	return out, nil
}

type volumeDetail struct {
	ID          int     `json:"id"`
	Name        string  `json:"name"`
	StartYear   string  `json:"start_year"`
	Deck        string  `json:"deck"`
	Description string  `json:"description"`
	Image       cvImage `json:"image"`
	Publisher   *struct {
		Name string `json:"name"`
	} `json:"publisher"`
	People []struct {
		ID   int    `json:"id"`
		Name string `json:"name"`
	} `json:"people"`
}

type issueDetail struct {
	ID          int     `json:"id"`
	Name        string  `json:"name"`
	IssueNumber string  `json:"issue_number"`
	CoverDate   string  `json:"cover_date"`
	Deck        string  `json:"deck"`
	Description string  `json:"description"`
	Image       cvImage `json:"image"`
	Volume      *struct {
		Name string `json:"name"`
	} `json:"volume"`
	PersonCredits []struct {
		ID   int    `json:"id"`
		Name string `json:"name"`
		Role string `json:"role"`
	} `json:"person_credits"`
}

func (c *Client) Details(ctx context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
	if ref.Kind != "comic_series" && ref.Kind != "comic" {
		return metadata.Record{}, metadata.ErrNotFound
	}
	resource, num, ok := parseComicVineID(ref.ID, ref.Kind)
	if !ok {
		return metadata.Record{}, metadata.ErrNotFound
	}
	if resource == "4000" {
		var iss issueDetail
		if err := c.get(ctx, "/issue/4000-"+num+"/", nil, &iss); err != nil {
			return metadata.Record{}, err
		}
		if iss.ID <= 0 {
			return metadata.Record{}, metadata.ErrNotFound
		}
		title := strings.TrimSpace(iss.Name)
		if title == "" && iss.Volume != nil {
			title = strings.TrimSpace(iss.Volume.Name)
			if n := strings.TrimSpace(iss.IssueNumber); n != "" {
				title += " #" + n
			}
		}
		rec := metadata.Record{
			Ref:         metadata.Ref{Provider: "comicvine", Kind: ref.Kind, ID: "4000-" + strconv.Itoa(iss.ID)},
			Title:       title,
			Overview:    cleanHTML(firstText(iss.Deck, iss.Description)),
			Year:        parseYear(iss.CoverDate),
			ReleaseDate: parseDate(iss.CoverDate),
		}
		for _, cr := range iss.PersonCredits {
			name := strings.TrimSpace(cr.Name)
			if name == "" {
				continue
			}
			role := mapCreditRole(cr.Role)
			if role == "" {
				continue
			}
			rec.Credits = append(rec.Credits, metadata.Credit{
				Person: metadata.Ref{Provider: "comicvine", Kind: "person", ID: strconv.Itoa(cr.ID)},
				Name:   name,
				Role:   role,
			})
		}
		if img := c.picture(iss.Image.best()); img != "" {
			rec.Pictures = append(rec.Pictures, metadata.Picture{Role: "cover", URL: img})
		}
		return rec, nil
	}

	var vol volumeDetail
	if err := c.get(ctx, "/volume/4050-"+num+"/", nil, &vol); err != nil {
		return metadata.Record{}, err
	}
	if vol.ID <= 0 || strings.TrimSpace(vol.Name) == "" {
		return metadata.Record{}, metadata.ErrNotFound
	}
	rec := metadata.Record{
		Ref:      metadata.Ref{Provider: "comicvine", Kind: ref.Kind, ID: "4050-" + strconv.Itoa(vol.ID)},
		Title:    strings.TrimSpace(vol.Name),
		Overview: cleanHTML(firstText(vol.Deck, vol.Description)),
		Year:     parseYear(vol.StartYear),
	}
	if vol.Publisher != nil && strings.TrimSpace(vol.Publisher.Name) != "" {
		rec.Studios = []string{strings.TrimSpace(vol.Publisher.Name)}
	}
	if img := c.picture(vol.Image.best()); img != "" {
		rec.Pictures = append(rec.Pictures, metadata.Picture{Role: "cover", URL: img})
	}
	return rec, nil
}

func (c *Client) Children(ctx context.Context, parent metadata.Ref, group int, _ metadata.Locale) ([]metadata.Record, error) {
	if parent.Kind != "comic_series" || group != 1 {
		return nil, metadata.ErrNotFound
	}
	resource, num, ok := parseComicVineID(parent.ID, "comic_series")
	if !ok || resource != "4050" {
		return nil, metadata.ErrNotFound
	}
	params := url.Values{
		"filter": {"volume:" + num},
		"sort":   {"issue_number:asc"},
		"limit":  {"100"},
	}
	var issues []issueDetail
	if err := c.get(ctx, "/issues/", params, &issues); err != nil {
		return nil, err
	}
	var out []metadata.Record
	for _, iss := range issues {
		idx, err := strconv.Atoi(strings.TrimSpace(iss.IssueNumber))
		if err != nil || idx <= 0 {
			continue
		}
		title := strings.TrimSpace(iss.Name)
		if title == "" {
			title = fmt.Sprintf("Issue #%d", idx)
		}
		rec := metadata.Record{
			Ref:         metadata.Ref{Provider: "comicvine", Kind: "issue", ID: "4000-" + strconv.Itoa(iss.ID)},
			Title:       title,
			Overview:    cleanHTML(firstText(iss.Deck, iss.Description)),
			Year:        parseYear(iss.CoverDate),
			ReleaseDate: parseDate(iss.CoverDate),
			Index:       idx,
		}
		if img := c.picture(iss.Image.best()); img != "" {
			rec.Pictures = append(rec.Pictures, metadata.Picture{Role: "cover", URL: img})
		}
		out = append(out, rec)
	}
	return out, nil
}

func parseComicVineID(raw, kind string) (resource, num string, ok bool) {
	raw = strings.TrimSpace(raw)
	if m := prefixedRe.FindStringSubmatch(raw); m != nil {
		return m[1], m[2], true
	}
	if numericRe.MatchString(raw) {
		if kind == "comic_series" {
			return "4050", raw, true
		}
		return "4000", raw, true
	}
	return "", "", false
}

func mapCreditRole(role string) string {
	lower := strings.ToLower(role)
	switch {
	case strings.Contains(lower, "writer"), strings.Contains(lower, "script"), strings.Contains(lower, "story"):
		return "author"
	case strings.Contains(lower, "pencil"), strings.Contains(lower, "ink"), strings.Contains(lower, "artist"),
		strings.Contains(lower, "color"), strings.Contains(lower, "cover"), strings.Contains(lower, "letter"):
		return "artist"
	default:
		return ""
	}
}

func (c *Client) picture(address string) string {
	address = strings.TrimSpace(address)
	if strings.HasPrefix(address, "https://comicvine.gamespot.com/") ||
		(c.origin != Origin && strings.HasPrefix(address, originBase(c.origin)+"/")) {
		return address
	}
	return ""
}

func originBase(raw string) string {
	if i := strings.Index(raw, "://"); i >= 0 {
		if j := strings.IndexByte(raw[i+3:], '/'); j >= 0 {
			return raw[:i+3+j]
		}
	}
	return strings.TrimRight(raw, "/")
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

func parseDate(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 10 {
		date := s[:10]
		if _, err := time.Parse("2006-01-02", date); err == nil {
			return date
		}
	}
	return ""
}

func parseYear(s string) int {
	s = strings.TrimSpace(s)
	if len(s) >= 4 {
		if y, err := strconv.Atoi(s[:4]); err == nil && y >= 1000 && y <= 9999 {
			return y
		}
	}
	return 0
}
