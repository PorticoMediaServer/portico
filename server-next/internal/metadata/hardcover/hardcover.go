// Package hardcover reads book metadata from Hardcover's GraphQL API using a personal API token.
package hardcover

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/fetch"
)

const (
	Origin = "https://api.hardcover.app/v1/graphql"
	Every  = 1100 * time.Millisecond
)

// Client talks to Hardcover's GraphQL endpoint with the owner's personal API token.
type Client struct {
	token  string
	origin string
	http   *fetch.Client
}

// New creates a Hardcover client authenticated with token and paced at every.
func New(token, origin string, every time.Duration) *Client {
	token = strings.TrimSpace(token)
	token = strings.TrimPrefix(token, "Bearer ")
	token = strings.TrimPrefix(token, "bearer ")
	return &Client{
		token:  strings.TrimSpace(token),
		origin: strings.TrimRight(origin, "/"),
		http:   fetch.New("hardcover", every, 30*time.Second),
	}
}

func (*Client) Name() string { return "hardcover" }

var isbnClean = regexp.MustCompile(`[^0-9Xx]`)

func (c *Client) query(ctx context.Context, gql string, variables map[string]any, out any) error {
	body, err := json.Marshal(map[string]any{"query": gql, "variables": variables})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.origin, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	raw, err := c.http.Do(req)
	if err != nil {
		return err
	}
	var env struct {
		Data   json.RawMessage `json:"data"`
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return err
	}
	if len(env.Errors) > 0 && (len(env.Data) == 0 || string(env.Data) == "null") {
		msg := strings.ToLower(env.Errors[0].Message)
		if strings.Contains(msg, "unauthorized") || strings.Contains(msg, "jwt") || strings.Contains(msg, "forbidden") {
			return metadata.StatusError{Provider: "hardcover", Status: http.StatusUnauthorized}
		}
		return metadata.StatusError{Provider: "hardcover", Status: http.StatusBadGateway}
	}
	if len(env.Data) == 0 || string(env.Data) == "null" {
		return metadata.ErrNotFound
	}
	return json.Unmarshal(env.Data, out)
}

type searchDoc struct {
	ID          any      `json:"id"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	ReleaseYear int      `json:"release_year"`
	AuthorNames []string `json:"author_names"`
	UsersCount  float64  `json:"users_count"`
	Image       struct {
		URL string `json:"url"`
	} `json:"image"`
}

func docID(v any) string {
	switch x := v.(type) {
	case string:
		if n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil && n > 0 {
			return strconv.FormatInt(n, 10)
		}
	case float64:
		if x > 0 {
			return strconv.FormatInt(int64(x), 10)
		}
	}
	return ""
}

func (c *Client) Search(ctx context.Context, q metadata.Query) ([]metadata.Candidate, error) {
	if q.Kind != "book" {
		return nil, nil
	}
	for _, id := range q.IDs {
		if id.Provider != "isbn" {
			continue
		}
		isbn := isbnClean.ReplaceAllString(id.ID, "")
		if len(isbn) != 10 && len(isbn) != 13 {
			continue
		}
		const isbnGQL = `query($isbn:String!){editions(where:{_or:[{isbn_13:{_eq:$isbn}},{isbn_10:{_eq:$isbn}}]},limit:1){
			book{id title description release_year image{url}}}}`
		var resp struct {
			Editions []struct {
				Book struct {
					ID          int64  `json:"id"`
					Title       string `json:"title"`
					Description string `json:"description"`
					ReleaseYear int    `json:"release_year"`
					Image       struct {
						URL string `json:"url"`
					} `json:"image"`
				} `json:"book"`
			} `json:"editions"`
		}
		if err := c.query(ctx, isbnGQL, map[string]any{"isbn": isbn}, &resp); err != nil {
			return nil, err
		}
		if len(resp.Editions) > 0 && resp.Editions[0].Book.ID > 0 {
			b := resp.Editions[0].Book
			return []metadata.Candidate{{
				Ref:       metadata.Ref{Provider: "hardcover", Kind: "book", ID: strconv.FormatInt(b.ID, 10)},
				Title:     strings.TrimSpace(b.Title),
				Year:      b.ReleaseYear,
				Overview:  strings.TrimSpace(b.Description),
				PosterURL: c.picture(b.Image.URL),
				Exact:     true,
			}}, nil
		}
	}
	searchText := strings.TrimSpace(q.Title)
	if searchText == "" {
		return nil, nil
	}
	if author := strings.TrimSpace(q.Creator); author != "" {
		searchText = searchText + " " + author
	}
	const searchGQL = `query($q:String!){search(query:$q,query_type:"Book",per_page:10,page:1){results}}`
	var resp struct {
		Search struct {
			Results struct {
				Hits []struct {
					Document searchDoc `json:"document"`
				} `json:"hits"`
			} `json:"results"`
		} `json:"search"`
	}
	if err := c.query(ctx, searchGQL, map[string]any{"q": searchText}, &resp); err != nil {
		return nil, err
	}
	var out []metadata.Candidate
	for _, h := range resp.Search.Results.Hits[:min(len(resp.Search.Results.Hits), 10)] {
		id := docID(h.Document.ID)
		if id == "" || strings.TrimSpace(h.Document.Title) == "" {
			continue
		}
		out = append(out, metadata.Candidate{
			Ref:        metadata.Ref{Provider: "hardcover", Kind: "book", ID: id},
			Title:      strings.TrimSpace(h.Document.Title),
			Year:       h.Document.ReleaseYear,
			Overview:   strings.TrimSpace(h.Document.Description),
			PosterURL:  c.picture(h.Document.Image.URL),
			Popularity: h.Document.UsersCount,
		})
	}
	return out, nil
}

func (c *Client) Details(ctx context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
	id, err := strconv.ParseInt(ref.ID, 10, 64)
	if err != nil || id <= 0 || ref.Kind != "book" {
		return metadata.Record{}, metadata.ErrNotFound
	}
	const detailGQL = `query($id:Int!){books_by_pk(id:$id){
		id title description release_date release_year rating
		image{url}
		contributions(limit:15){author{id name}}
		book_series(limit:1){position series{name}}
		taggings(limit:15){tag{tag}}
		editions(limit:1){isbn_13 isbn_10 publisher{name}}
	}}`
	var resp struct {
		Book *struct {
			ID          int64   `json:"id"`
			Title       string  `json:"title"`
			Description string  `json:"description"`
			ReleaseDate string  `json:"release_date"`
			ReleaseYear int     `json:"release_year"`
			Rating      float64 `json:"rating"`
			Image       struct {
				URL string `json:"url"`
			} `json:"image"`
			Contributions []struct {
				Author struct {
					ID   int64  `json:"id"`
					Name string `json:"name"`
				} `json:"author"`
			} `json:"contributions"`
			BookSeries []struct {
				Position float64 `json:"position"`
				Series   struct {
					Name string `json:"name"`
				} `json:"series"`
			} `json:"book_series"`
			Taggings []struct {
				Tag struct {
					Tag string `json:"tag"`
				} `json:"tag"`
			} `json:"taggings"`
			Editions []struct {
				ISBN13    string `json:"isbn_13"`
				ISBN10    string `json:"isbn_10"`
				Publisher struct {
					Name string `json:"name"`
				} `json:"publisher"`
			} `json:"editions"`
		} `json:"books_by_pk"`
	}
	if err := c.query(ctx, detailGQL, map[string]any{"id": id}, &resp); err != nil {
		return metadata.Record{}, err
	}
	b := resp.Book
	if b == nil || b.ID != id || strings.TrimSpace(b.Title) == "" {
		return metadata.Record{}, metadata.ErrNotFound
	}
	rec := metadata.Record{
		Ref:      metadata.Ref{Provider: "hardcover", Kind: "book", ID: strconv.FormatInt(b.ID, 10)},
		Title:    strings.TrimSpace(b.Title),
		Overview: strings.TrimSpace(b.Description),
		Year:     b.ReleaseYear,
	}
	if b.Rating > 0 && b.Rating <= 5 {
		rec.Rating = math.Round(b.Rating*20) / 10
	}
	if len(b.ReleaseDate) >= 10 {
		date := b.ReleaseDate[:10]
		if _, err := time.Parse("2006-01-02", date); err == nil {
			rec.ReleaseDate = date
			if rec.Year == 0 {
				rec.Year, _ = strconv.Atoi(date[:4])
			}
		}
	}
	seenAuthors := map[string]bool{}
	for _, contrib := range b.Contributions {
		name := strings.TrimSpace(contrib.Author.Name)
		if name == "" || seenAuthors[strings.ToLower(name)] {
			continue
		}
		seenAuthors[strings.ToLower(name)] = true
		var person metadata.Ref
		if contrib.Author.ID > 0 {
			person = metadata.Ref{Provider: "hardcover", Kind: "person", ID: strconv.FormatInt(contrib.Author.ID, 10)}
		}
		rec.Credits = append(rec.Credits, metadata.Credit{Person: person, Name: name, Role: "author"})
	}
	if len(b.BookSeries) > 0 && strings.TrimSpace(b.BookSeries[0].Series.Name) != "" {
		rec.SeriesName = strings.TrimSpace(b.BookSeries[0].Series.Name)
		if pos := int(b.BookSeries[0].Position); pos > 0 {
			rec.SeriesPosition = pos
		}
	}
	seenGenres := map[string]bool{}
	for _, tg := range b.Taggings {
		tag := strings.TrimSpace(tg.Tag.Tag)
		if tag == "" || seenGenres[strings.ToLower(tag)] {
			continue
		}
		seenGenres[strings.ToLower(tag)] = true
		rec.Genres = append(rec.Genres, tag)
		if len(rec.Genres) >= 8 {
			break
		}
	}
	if len(b.Editions) > 0 {
		ed := b.Editions[0]
		if pub := strings.TrimSpace(ed.Publisher.Name); pub != "" {
			rec.Studios = []string{pub}
		}
		if isbn := strings.TrimSpace(ed.ISBN13); isbn != "" {
			rec.OtherIDs = append(rec.OtherIDs, metadata.Ref{Provider: "isbn", Kind: "book", ID: isbn})
		} else if isbn := strings.TrimSpace(ed.ISBN10); isbn != "" {
			rec.OtherIDs = append(rec.OtherIDs, metadata.Ref{Provider: "isbn", Kind: "book", ID: isbn})
		}
	}
	if cover := c.picture(b.Image.URL); cover != "" {
		rec.Pictures = append(rec.Pictures, metadata.Picture{Role: "cover", URL: cover})
	}
	return rec, nil
}

func (*Client) Children(_ context.Context, _ metadata.Ref, _ int, _ metadata.Locale) ([]metadata.Record, error) {
	return nil, metadata.ErrNotFound
}

func (c *Client) picture(address string) string {
	address = strings.TrimSpace(address)
	if strings.HasPrefix(address, "https://assets.hardcover.app/") ||
		strings.HasPrefix(address, "https://hardcover.app/") ||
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
