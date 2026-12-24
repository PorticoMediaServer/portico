package opds

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

func (s *Server) serveRoot(w http.ResponseWriter, r *http.Request, viewer db.Viewer) {
	libs, err := s.readingLibraries(r.Context(), viewer)
	if err != nil {
		s.logError("opds root libraries failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	now := s.now()
	entries := make([]Entry, 0, len(libs)+1)
	entries = append(entries, Entry{
		Title:   "Recently Added",
		ID:      s.urn("recent"),
		Updated: now.Format(time.RFC3339),
		Content: &Text{Type: "text", Body: "Recently added books and comics"},
		Links: []Link{{
			Rel:  RelSortNew,
			Href: Prefix + "/recent",
			Type: AcquisitionType,
		}},
	})
	var latestMS int64
	for _, lib := range libs {
		if lib.UpdatedAt > latestMS {
			latestMS = lib.UpdatedAt
		}
		desc := "Books"
		if lib.Kind == db.LibraryComics {
			desc = "Comics"
		}
		entries = append(entries, Entry{
			Title:   lib.Name,
			ID:      s.urn("library", lib.PublicID),
			Updated: formatTime(lib.UpdatedAt, now),
			Content: &Text{Type: "text", Body: desc},
			Links: []Link{{
				Rel:  RelSubsection,
				Href: Prefix + "/libraries/" + url.PathEscape(lib.PublicID),
				Type: AcquisitionType,
			}},
		})
	}
	feed := Feed{
		Xmlns:     AtomNS,
		XmlnsDC:   DCNS,
		XmlnsOPDS: OPDSNS,
		ID:        s.urn("root"),
		Title:     s.serverName(),
		Updated:   formatTime(latestMS, now),
		Author:    &Author{Name: s.serverName()},
		Links:     s.baseLinks(Prefix, NavigationType),
		Entries:   entries,
	}
	s.writeXML(w, r, NavigationType, feed)
}

func (s *Server) serveOpenSearch(w http.ResponseWriter, r *http.Request) {
	name := s.serverName()
	doc := OpenSearchDescription{
		Xmlns:          OpenSearchNS,
		ShortName:      name,
		Description:    "Search books and comics on " + name,
		InputEncoding:  "UTF-8",
		OutputEncoding: "UTF-8",
		URLs: []OpenSearchURL{{
			Type:     AcquisitionType,
			Template: Prefix + "/search?q={searchTerms}",
		}},
	}
	s.writeXML(w, r, OpenSearchType, doc)
}

func (s *Server) libraryFacets(libID, active string) []Link {
	base := Prefix + "/libraries/" + url.PathEscape(libID)
	return []Link{
		{
			Rel: RelFacet, Href: base, Title: "All Titles",
			Type: AcquisitionType, FacetGroup: "Browse", ActiveFacet: active == "all",
		},
		{
			Rel: RelFacet, Href: base + "/authors", Title: "By Author",
			Type: NavigationType, FacetGroup: "Browse", ActiveFacet: active == "authors",
		},
		{
			Rel: RelFacet, Href: base + "/series", Title: "By Series",
			Type: NavigationType, FacetGroup: "Browse", ActiveFacet: active == "series",
		},
	}
}

func (s *Server) serveLibrary(w http.ResponseWriter, r *http.Request, viewer db.Viewer, libID string) {
	lib, err := s.readingLibrary(r.Context(), viewer, libID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds library lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	basePath := Prefix + "/libraries/" + url.PathEscape(lib.PublicID)
	s.servePagedAcquisition(w, r, viewer, s.urn("library", lib.PublicID), lib.Name, basePath,
		s.libraryFacets(lib.PublicID, "all"),
		db.ItemQuery{Library: lib.PublicID, Kinds: readingKinds, Sort: db.SortTitle})
}

func (s *Server) serveLibraryAuthors(w http.ResponseWriter, r *http.Request, viewer db.Viewer, libID string) {
	lib, err := s.readingLibrary(r.Context(), viewer, libID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds authors library lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	_, limit, ok := parsePageParams(r)
	if !ok {
		http.Error(w, "Invalid pagination parameters.", http.StatusBadRequest)
		return
	}
	cursor := r.URL.Query().Get("cursor")
	people, err := s.DB.People(r.Context(), viewer, lib.PublicID, "author", cursor, limit, false)
	if errors.Is(err, db.ErrCursorExpired) {
		http.Error(w, "Cursor expired.", http.StatusBadRequest)
		return
	}
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds authors query failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	now := s.now()
	basePath := Prefix + "/libraries/" + url.PathEscape(lib.PublicID) + "/authors"
	selfHref := cursorHref(basePath, cursor, limit)
	links := append(s.baseLinks(selfHref, NavigationType), s.libraryFacets(lib.PublicID, "authors")...)
	if people.NextCursor != "" {
		links = append(links, Link{Rel: RelNext, Href: cursorHref(basePath, people.NextCursor, limit), Type: NavigationType})
	}
	entries := make([]Entry, 0, len(people.People))
	for _, p := range people.People {
		entries = append(entries, Entry{
			Title:   p.Name,
			ID:      s.urn("library", lib.PublicID, "author", p.PublicID),
			Updated: now.Format(time.RFC3339),
			Content: &Text{Type: "text", Body: fmt.Sprintf("%d titles", p.Titles)},
			Links: []Link{{
				Rel:  RelSubsection,
				Href: basePath + "/" + url.PathEscape(p.PublicID),
				Type: AcquisitionType,
			}},
		})
	}
	feed := Feed{
		Xmlns:     AtomNS,
		XmlnsDC:   DCNS,
		XmlnsOPDS: OPDSNS,
		ID:        s.urn("library", lib.PublicID, "authors"),
		Title:     lib.Name + " — By Author",
		Updated:   now.Format(time.RFC3339),
		Author:    &Author{Name: s.serverName()},
		Links:     links,
		Entries:   entries,
	}
	s.writeXML(w, r, NavigationType, feed)
}

func (s *Server) serveLibraryAuthorBooks(w http.ResponseWriter, r *http.Request, viewer db.Viewer, libID, personID string) {
	lib, err := s.readingLibrary(r.Context(), viewer, libID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds author library lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	person, err := s.DB.Person(r.Context(), viewer, personID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds author lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	basePath := Prefix + "/libraries/" + url.PathEscape(lib.PublicID) + "/authors/" + url.PathEscape(person.PublicID)
	s.servePagedAcquisition(w, r, viewer, s.urn("library", lib.PublicID, "author", person.PublicID),
		person.Name, basePath, s.libraryFacets(lib.PublicID, "authors"),
		db.ItemQuery{
			Library:    lib.PublicID,
			Person:     person.PublicID,
			PersonRole: db.RoleAuthor,
			Kinds:      readingKinds,
			Sort:       db.SortTitle,
		})
}

func (s *Server) serveLibrarySeries(w http.ResponseWriter, r *http.Request, viewer db.Viewer, libID string) {
	lib, err := s.readingLibrary(r.Context(), viewer, libID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds series library lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	page, limit, ok := parsePageParams(r)
	if !ok {
		http.Error(w, "Invalid pagination parameters.", http.StatusBadRequest)
		return
	}
	offset := (page - 1) * limit
	if offset > db.MaxAtOffset {
		http.Error(w, "Page offset exceeds limit.", http.StatusBadRequest)
		return
	}
	res, err := s.DB.Items(r.Context(), viewer, db.ItemQuery{
		Library: lib.PublicID,
		Kinds:   []db.ItemKind{db.KindSeries},
		Sort:    db.SortTitle,
		At:      offset,
		Limit:   limit,
	})
	if err != nil {
		s.logError("opds series query failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	now := s.now()
	basePath := Prefix + "/libraries/" + url.PathEscape(lib.PublicID) + "/series"
	links := append(s.baseLinks(pageHref(basePath, page, limit), NavigationType), s.libraryFacets(lib.PublicID, "series")...)
	links = appendPaginationLinks(links, basePath, NavigationType, page, limit, res.NextCursor != "")
	entries := make([]Entry, 0, len(res.Items))
	var latestMS int64
	for _, it := range res.Items {
		if it.AddedAt > latestMS {
			latestMS = it.AddedAt
		}
		entries = append(entries, Entry{
			Title:   it.Title,
			ID:      s.urn("library", lib.PublicID, "series", it.PublicID),
			Updated: formatTime(it.AddedAt, now),
			Links: []Link{{
				Rel:  RelSubsection,
				Href: basePath + "/" + url.PathEscape(it.PublicID),
				Type: AcquisitionType,
			}},
		})
	}
	feed := Feed{
		Xmlns:     AtomNS,
		XmlnsDC:   DCNS,
		XmlnsOPDS: OPDSNS,
		ID:        s.urn("library", lib.PublicID, "series"),
		Title:     lib.Name + " — By Series",
		Updated:   formatTime(latestMS, now),
		Author:    &Author{Name: s.serverName()},
		Links:     links,
		Entries:   entries,
	}
	s.writeXML(w, r, NavigationType, feed)
}

func (s *Server) serveLibrarySeriesBooks(w http.ResponseWriter, r *http.Request, viewer db.Viewer, libID, seriesID string) {
	lib, err := s.readingLibrary(r.Context(), viewer, libID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds series library lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	series, err := s.DB.Item(r.Context(), viewer, seriesID)
	if errors.Is(err, db.ErrNotFound) || (err == nil && (series.Kind != db.KindSeries || series.LibraryID != lib.PublicID)) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds series item lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	basePath := Prefix + "/libraries/" + url.PathEscape(lib.PublicID) + "/series/" + url.PathEscape(series.PublicID)
	s.servePagedAcquisition(w, r, viewer, s.urn("library", lib.PublicID, "series", series.PublicID),
		series.Title, basePath, s.libraryFacets(lib.PublicID, "series"),
		db.ItemQuery{
			Library: lib.PublicID,
			Series:  series.PublicID,
			Kinds:   readingKinds,
			Sort:    db.SortOrder,
		})
}

func (s *Server) serveRecent(w http.ResponseWriter, r *http.Request, viewer db.Viewer) {
	libs, err := s.readingLibraries(r.Context(), viewer)
	if err != nil {
		s.logError("opds recent libraries failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	if len(libs) == 0 {
		now := s.now()
		feed := Feed{
			Xmlns:     AtomNS,
			XmlnsDC:   DCNS,
			XmlnsOPDS: OPDSNS,
			ID:        s.urn("recent"),
			Title:     "Recently Added",
			Updated:   now.Format(time.RFC3339),
			Author:    &Author{Name: s.serverName()},
			Links:     s.baseLinks(Prefix+"/recent", AcquisitionType),
		}
		s.writeXML(w, r, AcquisitionType, feed)
		return
	}
	var scope string
	if len(libs) == 1 {
		scope = libs[0].PublicID
	} else {
		ids := make([]string, 0, min(len(libs), db.MaxConditionValues))
		for i := 0; i < len(libs) && i < db.MaxConditionValues; i++ {
			ids = append(ids, libs[i].PublicID)
		}
		scope = "any:" + strings.Join(ids, ",")
	}
	s.servePagedAcquisition(w, r, viewer, s.urn("recent"), "Recently Added", Prefix+"/recent", nil,
		db.ItemQuery{Library: scope, Kinds: readingKinds, Sort: db.SortAdded, Desc: true})
}

func (s *Server) serveSearch(w http.ResponseWriter, r *http.Request, viewer db.Viewer) {
	queryText := strings.TrimSpace(r.URL.Query().Get("q"))
	_, limit, ok := parsePageParams(r)
	if !ok {
		http.Error(w, "Invalid pagination parameters.", http.StatusBadRequest)
		return
	}
	cursor := r.URL.Query().Get("cursor")
	now := s.now()
	if queryText == "" {
		feed := Feed{
			Xmlns:     AtomNS,
			XmlnsDC:   DCNS,
			XmlnsOPDS: OPDSNS,
			ID:        s.urn("search"),
			Title:     "Search",
			Updated:   now.Format(time.RFC3339),
			Author:    &Author{Name: s.serverName()},
			Links:     s.baseLinks(Prefix+"/search", AcquisitionType),
		}
		s.writeXML(w, r, AcquisitionType, feed)
		return
	}
	found, err := s.DB.Search(r.Context(), viewer, db.SearchQuery{
		Text:   queryText,
		Kind:   "book",
		Cursor: cursor,
		Limit:  limit,
	})
	switch {
	case errors.Is(err, db.ErrSearchUnavailable):
		w.Header().Set("Retry-After", "2")
		http.Error(w, "Search index is building. Try again shortly.", http.StatusServiceUnavailable)
		return
	case errors.Is(err, db.ErrInvalid):
		http.Error(w, "Invalid search query.", http.StatusBadRequest)
		return
	case err != nil:
		s.logError("opds search failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	var items []db.Item
	var nextCursor string
	for _, g := range found.Groups {
		if g.Kind == "book" {
			items, nextCursor = g.Items, g.NextCursor
			break
		}
	}
	entries, latestMS, err := s.buildAcquisitionEntries(r.Context(), viewer, items, now)
	if err != nil {
		s.logError("opds search metadata failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	links := s.baseLinks(searchHref(queryText, cursor, limit), AcquisitionType)
	if nextCursor != "" {
		links = append(links, Link{Rel: RelNext, Href: searchHref(queryText, nextCursor, limit), Type: AcquisitionType})
	}
	feed := Feed{
		Xmlns:     AtomNS,
		XmlnsDC:   DCNS,
		XmlnsOPDS: OPDSNS,
		ID:        s.urn("search", queryText),
		Title:     "Search: " + queryText,
		Updated:   formatTime(latestMS, now),
		Author:    &Author{Name: s.serverName()},
		Links:     links,
		Entries:   entries,
	}
	s.writeXML(w, r, AcquisitionType, feed)
}

func (s *Server) servePagedAcquisition(w http.ResponseWriter, r *http.Request, viewer db.Viewer,
	feedID, title, basePath string, extraLinks []Link, q db.ItemQuery) {
	page, limit, ok := parsePageParams(r)
	if !ok {
		http.Error(w, "Invalid pagination parameters.", http.StatusBadRequest)
		return
	}
	offset := (page - 1) * limit
	if offset > db.MaxAtOffset {
		http.Error(w, "Page offset exceeds limit.", http.StatusBadRequest)
		return
	}
	q.At = offset
	q.Limit = limit
	res, err := s.DB.Items(r.Context(), viewer, q)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds items query failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	now := s.now()
	entries, latestMS, err := s.buildAcquisitionEntries(r.Context(), viewer, res.Items, now)
	if err != nil {
		s.logError("opds item metadata failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	links := append(s.baseLinks(pageHref(basePath, page, limit), AcquisitionType), extraLinks...)
	links = appendPaginationLinks(links, basePath, AcquisitionType, page, limit, res.NextCursor != "")
	feed := Feed{
		Xmlns:     AtomNS,
		XmlnsDC:   DCNS,
		XmlnsOPDS: OPDSNS,
		ID:        feedID,
		Title:     title,
		Updated:   formatTime(latestMS, now),
		Author:    &Author{Name: s.serverName()},
		Links:     links,
		Entries:   entries,
	}
	s.writeXML(w, r, AcquisitionType, feed)
}

func itemCoverHash(images []db.Image) string {
	best := ""
	bestRank := 3
	for _, im := range images {
		if im.FileHash == "" {
			continue
		}
		var rank int
		switch im.Role {
		case db.ImageCover:
			rank = 0
		case db.ImagePoster:
			rank = 1
		case db.ImageThumb:
			rank = 2
		default:
			continue
		}
		if rank < bestRank {
			best, bestRank = im.FileHash, rank
		}
	}
	return best
}

func (s *Server) buildAcquisitionEntries(ctx context.Context, viewer db.Viewer, items []db.Item, now time.Time) ([]Entry, int64, error) {
	if len(items) == 0 {
		return nil, 0, nil
	}
	ids := make([]int64, len(items))
	for i, it := range items {
		ids[i] = it.ID
	}
	metaByID, err := s.DB.OPDSItemMetadata(ctx, viewer, ids)
	if err != nil {
		return nil, 0, err
	}
	entries := make([]Entry, 0, len(items))
	var latestMS int64
	for _, it := range items {
		meta := metaByID[it.ID]
		updatedMS := meta.UpdatedAt
		if updatedMS == 0 {
			updatedMS = it.AddedAt
		}
		if updatedMS > latestMS {
			latestMS = updatedMS
		}
		entry := Entry{
			Title:    it.Title,
			ID:       s.urn("item", it.PublicID),
			Updated:  formatTime(updatedMS, now),
			Language: meta.Language,
		}
		if it.ReleaseDate != "" {
			entry.Issued = it.ReleaseDate
		} else if it.Year > 0 {
			entry.Issued = strconv.Itoa(it.Year)
		}
		if len(meta.Authors) > 0 {
			entry.Authors = make([]Author, len(meta.Authors))
			for i, name := range meta.Authors {
				entry.Authors[i] = Author{Name: name}
			}
		} else if it.Author != "" {
			entry.Authors = []Author{{Name: it.Author}}
		}
		if meta.Summary != "" {
			entry.Summary = &Text{Type: "text", Body: meta.Summary}
		}
		itemEsc := url.PathEscape(it.PublicID)
		if itemCoverHash(it.Images) != "" {
			coverHref := Prefix + "/items/" + itemEsc + "/cover"
			entry.Links = append(entry.Links,
				Link{Rel: RelImage, Href: coverHref, Type: "image/jpeg"},
				Link{Rel: RelThumbnail, Href: coverHref + "?size=small", Type: "image/jpeg"},
			)
		}
		versions := OrderDownloadVersions(meta.Versions)
		for i, ver := range versions {
			dlHref := Prefix + "/items/" + itemEsc + "/download"
			if i > 0 {
				dlHref += "?version=" + url.QueryEscape(ver.PublicID)
			}
			entry.Links = append(entry.Links, Link{
				Rel:    RelAcquisition,
				Href:   dlHref,
				Type:   MIMEType(ver.FileName),
				Length: ver.Size,
			})
		}
		entries = append(entries, entry)
	}
	return entries, latestMS, nil
}
