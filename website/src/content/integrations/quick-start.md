---
title: Your first integration
description: A scoped key, your server address, and a few clean requests against /v1.
kind: guide
order: 1
---

## Get an API key

As the server owner, open **Settings → Server → Integrations** and create a named API key. Members can also create their own personal access tokens under **Settings → Account → Profile & account** when the owner allows it.

Give each tool its own key and only the scopes it needs:

| Task | Scope |
| --- | --- |
| Read libraries, items, search, and live events | `read` |
| Control playback and update watch state or lists | `playback` |
| Trigger scans and report changed file paths | `library` (owner) |
| Server-wide active sessions and server administration | `admin` (owner or admin) |

Scopes never exceed the account's own role or library permissions. `admin` includes `read`, `playback`, and `library`; the other scopes are independent. Every API key and personal token starts with `pk_` and is shown once when you create it, so save it somewhere safe right away.

Set your server address and key in your terminal. `127.0.0.1` only works on the server itself; from another machine, use your server's LAN or HTTPS address.

```sh
export PORTICO_URL='http://127.0.0.1:32500'
read -r -s -p 'Portico API key: ' PORTICO_API_KEY; echo
export PORTICO_API_KEY
```

All native `/v1` requests run directly against your server with no Portico Account or compatibility toggle needed. Responses include standard `RateLimit-*` headers so scripts and sync tools can pace bulk work cleanly.

## Notify a file or folder change

After a download or import, tell Portico which file or folder changed using the absolute path **as the server sees it** (including Docker container mount paths). You can send between 1 and 1,000 paths in one call.

```sh
curl --fail-with-body -X POST "$PORTICO_URL/v1/libraries/changed" \
  -H "Authorization: Bearer $PORTICO_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"paths":["/media/Movies/Arrival (2016)"]}'
```

Portico scans only the library folders containing those paths and returns `{"folders": 1}` (paths outside every library are ignored). If a scan is already running on that library, the call still succeeds without duplicating work.

For an import hook, save this as `notify.py` and run it with Python 3 (no extra packages needed):

```python
import json
import os
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

paths = sys.argv[1:]
if not paths or any(not p.startswith("/") for p in paths):
    raise SystemExit("Usage: python3 notify.py /absolute/server/path [...]")

body = json.dumps({"paths": paths}).encode()
request = Request(
    os.environ["PORTICO_URL"].rstrip("/") + "/v1/libraries/changed",
    data=body,
    headers={
        "Authorization": "Bearer " + os.environ["PORTICO_API_KEY"],
        "Content-Type": "application/json",
    },
    method="POST",
)
try:
    with urlopen(request, timeout=30) as response:
        print(response.read().decode())
except HTTPError as error:
    print(error.read().decode(), file=sys.stderr)
    if retry := error.headers.get("Retry-After"):
        print("Retry-After:", retry, file=sys.stderr)
    raise SystemExit(1)
```

```sh
python3 notify.py '/media/Movies/Arrival (2016)'
```

## List libraries

```sh
curl --fail-with-body "$PORTICO_URL/v1/libraries" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

This returns every library your key is allowed to see, along with each library's `id`, `kind`, available views, sorts, and filters.

## Recently added

Grab a library ID from the response above and query `GET /v1/items`:

```sh
export PORTICO_LIBRARY_ID='replace-with-library-id'
curl --fail-with-body --get "$PORTICO_URL/v1/items" \
  -H "Authorization: Bearer $PORTICO_API_KEY" \
  --data-urlencode "library=$PORTICO_LIBRARY_ID" \
  --data-urlencode 'sort=added' --data-urlencode 'order=desc' \
  --data-urlencode 'limit=20'
```

`GET /v1/items` is Portico's unified list endpoint across movies, shows, episodes, anime, music, audiobooks, books, and comics. Pass `nextCursor` back unchanged with the same query to read the next page, and stop when `nextCursor` is absent. Never assume a short page means the end, and ignore unknown optional fields.

## Who's watching

To list every active stream across the server, call `GET /v1/admin/sessions` with an owner or administrator key that has `admin` scope:

```sh
curl --fail-with-body "$PORTICO_URL/v1/admin/sessions" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

Each active stream includes the item (with `showId`, `showTitle`, `seasonNumber`, and `episodeNumber` for episodes), playback state, and whether it's direct playing or converting.

## Watch live events

Portico streams real-time invalidation signals over Server-Sent Events at `GET /v1/events`:

```sh
curl -N "$PORTICO_URL/v1/events" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

Each `change` event tells you which topic and ID changed so your app or script can re-read just that resource. Send the last event ID back in `Last-Event-ID` (or `?cursor=`) when reconnecting. If your client was away too long or the server restarted, Portico sends a `resync` event so you know to refresh your view.

## Receive webhooks

If you want your server to push events to a scrobbler, Discord bot, or automation endpoint, follow the [webhooks guide](/developers/api/integrations/webhooks/) to subscribe, verify HMAC signatures, and handle retries.

For every route, schema, and error code, browse the [native Integrations reference](/developers/api/integrations/) or the [full client reference](/developers/api/clients/).
