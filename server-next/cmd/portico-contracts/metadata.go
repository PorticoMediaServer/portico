package main

import "github.com/PorticoMediaServer/portico/server-next/internal/db"

type paramSpec struct {
	name        string
	in          string
	typ         string
	required    bool
	description string
	maxLength   int
}

func (p paramSpec) openAPI() object {
	s := object{"type": p.typ}
	if p.maxLength > 0 {
		s["maxLength"] = p.maxLength
	}
	out := object{"name": p.name, "in": p.in, "required": p.required, "schema": s}
	if p.description != "" {
		out["description"] = p.description
	}
	return out
}

func qStr(name, desc string) paramSpec  { return paramSpec{name: name, in: "query", typ: "string", description: desc} }
func qInt(name, desc string) paramSpec  { return paramSpec{name: name, in: "query", typ: "integer", description: desc} }
func qBool(name, desc string) paramSpec { return paramSpec{name: name, in: "query", typ: "boolean", description: desc} }

var (
	pCursor      = qStr("cursor", "Opaque pagination cursor from a previous page.")
	pLimit       = qInt("limit", "Maximum items to return in one page.")
	pTotal       = qBool("total", "Include the matching total count in the response.")
	pMember      = qStr("member", "Target member account id when an owner or administrator manages another account.")
	pLibrary     = qStr("library", "Filter to one library id.")
	pSort        = qStr("sort", "Sort field.")
	pOrder       = qStr("order", "Sort direction: asc or desc.")
	pQuery       = qStr("q", "Search query text.")
	pIdempotency = paramSpec{
		name: "Idempotency-Key", in: "header", typ: "string", maxLength: 128,
		description: "Caller-chosen replay key (up to 128 visible ASCII characters; internal prefixes reserved).",
	}
	pIdempotencyRequired = paramSpec{
		name: "Idempotency-Key", in: "header", typ: "string", required: true, maxLength: 128,
		description: "Required caller-chosen replay key (up to 128 visible ASCII characters; internal prefixes reserved).",
	}
	pLastEventID = paramSpec{
		name: "Last-Event-ID", in: "header", typ: "string",
		description: "Last SSE event id received earlier, used to resume the event stream without missing changes.",
	}
	pIfMatchOptional = paramSpec{
		name: "If-Match", in: "header", typ: "string",
		description: "Optional ETag revision read earlier; returns 412 if the resource changed since.",
	}
	pIfMatchRequired = paramSpec{
		name: "If-Match", in: "header", typ: "string", required: true,
		description: "Required ETag revision read earlier; returns 428 if absent or 412 if stale.",
	}
)

func itemQueryParams() []paramSpec {
	out := []paramSpec{
		pLibrary,
		qStr("parent", "Parent item id."),
		pSort,
		pOrder,
		pCursor,
		pLimit,
		qInt("at", "Zero-based starting position in the sorted list."),
		pTotal,
		qStr("list", "Filter to entries of a list id."),
		qStr("collection", "Filter to members of a collection id."),
		qStr("series", "Filter to a book or comic series id."),
		qStr("publication", "Publication kind: book, magazine or newspaper."),
		qStr("kind", "Comma-separated item kinds."),
		qStr("role", "Credit role when filtering by one person."),
		qStr("creditGroup", "Credit group (acting or crew) when filtering by one person."),
		qBool("watched", "Filter by watched state."),
		qBool("favorite", "Filter by favorite state."),
		qBool("inList", "Filter by whether the item is in any list."),
		qStr("include", "Comma-separated optional fields to include on each item: externalIds."),
	}
	for _, field := range db.ConditionFields {
		out = append(out, qStr(field, "Condition filter on "+field+" (supports any:, all:, none: prefixes)."))
	}
	return out
}

func liveChannelFilterParams() []paramSpec {
	return []paramSpec{
		pSort,
		qBool("favorites", "Restrict to favorite channels."),
		qBool("hidden", "Include hidden channels."),
		qStr("group", "Filter by channel group."),
		qStr("source", "Filter by live source id."),
		qStr("around", "Center results around a channel id."),
		pCursor,
		pLimit,
	}
}

func routeMetadata() (map[string][]paramSpec, map[string]bool) {
	itemParams := itemQueryParams()
	liveParams := liveChannelFilterParams()

	params := map[string][]paramSpec{
		// System & identity
		"GET /v1/system/identity-proof": {
			paramSpec{
				name: "nonce", in: "query", typ: "string", required: true, maxLength: 43,
				description: "Fresh 43-character base64url random nonce signed into the proof payload.",
			},
			qStr("baseUrl", "Optional canonical origin the caller connected to; defaults to this request's origin."),
		},

		// Catalogue, browsing, search & home
		"GET /v1/items":           itemParams,
		"GET /v1/items/{id}": {
			qStr("include", "Comma-separated optional expansions for a show: seasons, episodes."),
		},
		"GET /v1/items/selection": itemParams,
		"GET /v1/facets":          append(append([]paramSpec{}, itemParams...), qStr("facet", "Facet field name to compute.")),
		"GET /v1/home": {
			qStr("hidden", `Set to "include" to return rows the profile hid.`),
			qInt("rowLimit", "Maximum items per row (clamped 1-40, default 40)."),
		},
		"GET /v1/home/rows/{id}":  itemParams,
		"GET /v1/items/{id}/credits": {
			pCursor, pLimit, qStr("part", "Credit partition such as cast or crew."),
		},
		"GET /v1/items/{id}/related": {
			qStr("relation", "Relationship kind to paginate."), pCursor,
		},
		"GET /v1/people": {
			pLibrary, qStr("role", "Credit role filter."), pCursor, pLimit, pTotal,
		},
		"GET /v1/genres": {pLibrary, qBool("counts", "Include per-genre item counts.")},
		"GET /v1/tags": {
			qStr("kind", "Tag kind."), qStr("ids", "Comma-separated tag ids."), pCursor, pLimit,
		},
		"GET /v1/search": {
			pQuery, pLibrary, qStr("kind", "Comma-separated item kinds."), pSort, pOrder, pCursor, pLimit,
			qBool("record", "Record this query in search history."),
		},
		"GET /v1/search/suggestions": {pQuery, pLimit},
		"DELETE /v1/search/history":  {qStr("query", "Remove only one query from history; omit to clear all.")},
		"GET /v1/history":                   {qStr("period", "Time window filter."), pCursor, pLimit},
		"POST /v1/me/recommendations:reset": {pIdempotency},
		"GET /v1/events":                    {pCursor, pLastEventID},

		// Images, artwork, reading & media
		"GET /v1/images/{id}": {
			qInt("w", "Target display width in pixels (1-10000)."),
			qInt("h", "Target display height in pixels (1-10000)."),
			qStr("size", "Named variant: small, large, ambient-v1 or ambient-v2."),
		},
		"GET /v1/items/{id}/book":          {qStr("version", "Specific version id to open.")},
		"GET /v1/items/{id}/scrub-previews": {qStr("version", "Version id."), qInt("sheet", "Sprite sheet index.")},
		"GET /v1/items/{id}/annotations":   {pCursor, pLimit},
		"GET /v1/items/{id}/subtitles/search": {
			qStr("languages", "Comma-separated language codes."),
		},

		// Profiles & avatars
		"GET /v1/profiles":             {pMember},
		"POST /v1/profiles":            {pMember, pIdempotency},
		"GET /v1/profiles/{id}":        {pMember},
		"PATCH /v1/profiles/{id}":      {pMember},
		"DELETE /v1/profiles/{id}":     {pMember},
		"PUT /v1/profiles/{id}/pin":    {pMember},
		"DELETE /v1/profiles/{id}/pin": {pMember},
		"PUT /v1/profiles/order":       {pMember},
		"GET /v1/profiles/{id}/avatar": {
			pMember, qStr("size", "Avatar size: small or large."),
		},
		"PUT /v1/profiles/{id}/avatar":    {pMember},
		"DELETE /v1/profiles/{id}/avatar": {pMember},
		"GET /v1/preferences":             {qStr("deviceClass", "Device class override.")},

		// Lists (shared concurrency + idempotency)
		"GET /v1/lists": {
			qStr("kind", "List kind: playlist, collection or view."),
			qStr("ids", "Comma-separated list ids."), pCursor, pLimit,
		},
		"POST /v1/lists":                     {pIdempotency},
		"PATCH /v1/lists/{id}":               {pIfMatchOptional},
		"POST /v1/lists/{id}/entries":        {pIfMatchOptional, pIdempotency},
		"PATCH /v1/lists/{id}/entries/{entryId}": {pIfMatchOptional},
		"DELETE /v1/lists/{id}/entries/{entryId}": {pIfMatchOptional},
		"PUT /v1/lists/{id}/shares":          {pIfMatchOptional},

		// Queues & playback
		"POST /v1/queues":                        {pIdempotency},
		"PATCH /v1/queues/{id}":                  {pIfMatchOptional},
		"GET /v1/queues/{id}/entries":            {qInt("around", "Center window around entry index."), pLimit},
		"POST /v1/queues/{id}/entries":           {pIfMatchRequired},
		"DELETE /v1/queues/{id}/entries/{entryId}": {pIfMatchRequired},
		"POST /v1/queues/{id}/entries/{entryId}/move": {pIfMatchRequired},
		"POST /v1/queues/{id}/advance":           {pIfMatchOptional},
		"POST /v1/queues/{id}/playlist":          {pIdempotency},
		"GET /v1/items/{id}/playback-options": {
			qStr("versionId", "Version id."), qStr("network", "Network class: local or remote."),
			qStr("audioId", "Audio track id."), qStr("subtitleId", "Subtitle track id."),
			qStr("quality", "Requested quality preset."), qStr("qualityId", "Requested quality id."),
		},
		"POST /v1/playback/sessions":      {pIdempotency},
		"PATCH /v1/playback/sessions/{id}": {pIdempotency},
		"POST /v1/groups":                 {pIdempotency},
		"POST /v1/receivers/{id}/requests": {pIdempotency},
		"POST /v1/music/mixes/{id}/playlist": {pIdempotency},

		// Downloads
		"GET /v1/items/{id}/download-options": {
			qStr("selection", "Selection mode: all, unwatched or next."),
			qInt("keepNext", "Count to keep when selection=next (1, 3 or 5)."),
			qStr("versionId", "Specific version id."),
		},
		"GET /v1/downloads":                 {qStr("scope", "Set to profile to list across all devices for this profile.")},
		"POST /v1/downloads":                {pIdempotency},
		"GET /v1/downloads/{id}/items/{itemId}": {qStr("save", "Set to 1 to include Content-Disposition attachment.")},

		// Live TV & DVR
		"GET /v1/live/channels": liveParams,
		"GET /v1/live/guide": append(append([]paramSpec{}, liveParams...),
			qStr("from", "Window start timestamp (RFC 3339)."),
			qStr("to", "Window end timestamp (RFC 3339)."),
			qStr("channelIds", "Comma-separated channel public ids (up to 50) for direct O(1) tile lookup."),
		),
		"GET /v1/live/now":             {qStr("at", "Target timestamp (RFC 3339)."), pCursor, pLimit},
		"GET /v1/live/streams/{grant}": {qStr("at", "Timeshift start timestamp (RFC 3339).")},
		"GET /v1/dvr/recordings": {
			qStr("state", "Recording state filter."), qStr("group", "Recording group id."),
			qStr("scope", "Set to everyone for owner view across profiles."),
			qBool("conflicts", "Set to true to return only conflicting upcoming recordings."), pCursor,
		},
		"DELETE /v1/dvr/recordings/{id}": {qStr("action", "Set to stop to stop an active recording.")},
		"GET /v1/dvr/groups":             {qStr("scope", "Set to everyone for owner view."), pSort, pCursor},
		"GET /v1/dvr/rules":              {qStr("scope", "Set to everyone for owner view.")},
		"POST /v1/dvr/rules":             {qBool("preview", "Preview matches without saving the rule.")},
		"PATCH /v1/dvr/rules/{id}":       {qBool("preview", "Preview matches without saving changes.")},
		"DELETE /v1/dvr/rules/{id}":      {qStr("bookings", "Set to cancel to also cancel upcoming bookings.")},

		// Jobs, keys, notifications & reports
		"POST /v1/jobs":             {pIdempotency},
		"GET /v1/jobs/{id}/failures": {pCursor, pLimit},
		"POST /v1/me/tokens":        {pIdempotency},
		"POST /v1/me/app-passwords": {pIdempotency},
		"GET /v1/notifications":     {qStr("view", "Filter view: unread, all or archived.")},
		"POST /v1/reports":          {pIdempotency},

		// Console API (/v1/admin/*)
		"POST /v1/admin/api-keys":              {pIdempotency},
		"GET /v1/admin/audit":                  {qStr("action", "Filter by audit action."), pCursor},
		"POST /v1/admin/backups":               {pIdempotency},
		"POST /v1/admin/restart":               {qBool("confirm", "Must be true to confirm restarting the server.")},
		"GET /v1/admin/devices":                {pCursor},
		"GET /v1/admin/jobs":                   {pCursor},
		"POST /v1/admin/jobs/{id}/retry":       {pIdempotency},
		"POST /v1/admin/invitations":           {pIdempotency},
		"POST /v1/admin/members":               {pIdempotency},
		"POST /v1/admin/notifications":         {pIdempotency},
		"POST /v1/admin/webhooks":              {pIdempotency},
		"GET /v1/admin/libraries/{id}/skipped": {pCursor},
		"GET /v1/admin/skipped":                {pCursor},
		"POST /v1/admin/libraries":             {pIdempotency},
		"PATCH /v1/admin/libraries/{id}":       {pIfMatchOptional},
		"POST /v1/admin/libraries/{id}/collections": {pIdempotency},
		"GET /v1/admin/filesystem": {
			qStr("path", "Directory path to list."), pCursor,
			qBool("hidden", "Include hidden entries."), qBool("writable", "Include writability checks."),
		},
		"GET /v1/admin/libraries/{id}/unmatched": {pCursor, pLimit},
		"GET /v1/admin/items/{id}/matches": {
			pQuery, qStr("year", "Release year hint."), qStr("ref", "External provider id reference."),
		},
		"PATCH /v1/admin/items/{id}/metadata":     {pIfMatchRequired},
		"GET /v1/admin/items/{id}/artwork":        {qStr("role", "Artwork role filter.")},
		"POST /v1/admin/items/{id}/artwork":       {qStr("role", "Artwork role for upload.")},
		"POST /v1/admin/items/{id}/artwork/find":  {qStr("role", "Artwork role to search.")},
		"POST /v1/admin/items/{id}/artwork/make":  {qStr("role", "Artwork role to generate.")},
		"POST /v1/admin/items/{id}/artwork/refetch": {qStr("role", "Artwork role to refetch.")},
		"GET /v1/admin/library-channels":          {pCursor},
		"POST /v1/admin/library-channels":         {pIdempotency},
		"PATCH /v1/admin/library-channels/{id}":   {pIfMatchOptional},
		"GET /v1/admin/block-presets":             {pCursor},
		"POST /v1/admin/block-presets":            {pIdempotency},
		"PATCH /v1/admin/block-presets/{id}":      {pIfMatchOptional},
		"POST /v1/admin/live/sources":             {pIdempotency},
		"PATCH /v1/admin/live/sources/{id}":       {pIfMatchOptional},
		"GET /v1/admin/live/sources/{id}/channels": {pQuery},
		"GET /v1/admin/load":                      {qStr("range", "Time range window.")},
		"GET /v1/admin/logs": {
			qStr("level", "Minimum log level."), qStr("kind", "Log kind filter."),
			qStr("text", "Substring search."), pCursor,
		},
		"GET /v1/admin/logs/events": {qStr("kind", "Log stream kind filter."), pLastEventID},
		"GET /v1/admin/play-history": {
			qStr("person", "Account or profile filter."), pLibrary,
			qStr("kind", "Item kind filter."), qStr("text", "Title search text."), pCursor,
		},
		"GET /v1/admin/play-history/summary": {
			qStr("person", "Account or profile filter."), pLibrary,
			qStr("kind", "Item kind filter."), qStr("text", "Title search text."),
		},
		"POST /v1/admin/remote-sources":            {pIdempotency},
		"GET /v1/admin/remote-sources/{id}/folders": {qStr("path", "Remote folder path to list.")},
		"GET /v1/admin/reports":                    {qStr("status", "Report status filter."), qStr("kind", "Report kind filter.")},
		"GET /v1/admin/segments/titles":            {qStr("libraryId", "Filter to one library id."), pCursor},
		"POST /v1/admin/items/{id}/markers":        {pIfMatchRequired, pIdempotencyRequired},
		"PUT /v1/admin/metadata/settings":          {pIfMatchOptional},
		"GET /v1/admin/statistics":                 {qStr("by", "Grouping dimension."), qStr("metric", "Metric to aggregate.")},
		"PUT /v1/admin/settings/{name}":            {pIfMatchOptional},
		"PUT /v1/admin/settings/network":           {pIfMatchOptional},
		"PUT /v1/admin/settings/remote-access":     {pIfMatchOptional},
		"PUT /v1/admin/settings/integrations":      {pIfMatchOptional},
	}

	rawETag := map[string]bool{
		"GET /v1/images/{id}":                   true,
		"GET /v1/openapi.json":                  true,
		"GET /v1/subtitle-fonts/cjk":            true,
		"GET /v1/downloads/{id}/items/{itemId}": true,
	}
	return params, rawETag
}
