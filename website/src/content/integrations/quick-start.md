---
title: Your first integration
description: A key, a server address and a few small requests.
kind: guide
order: 1
---

## Get an API key

As the owner, open **Settings → Server → Integrations** and create a named API key. Give each tool its own key and only the scopes it needs:

| Task | Scope |
| --- | --- |
| Libraries and recently added | `read` |
| Notify changed file paths and run scans | `library`, with owner authority |
| Update own-account watch state and playlists | `read` and `playback` |
| Server-wide active sessions and webhook management | `admin`, with the required owner or administrator authority |

Scopes do not replace account or library permissions. `admin` includes `read`, `playback`, and `library`; the other scopes are independent. API key secrets are shown once on creation and can be revoked immediately at any time.

Set the server address and your key in your terminal. Use an address the script can reach; `127.0.0.1` works only on the server itself. Use HTTPS across untrusted networks.

```sh
export PORTICO_URL='http://127.0.0.1:32500'
read -r -s -p 'Portico API key: ' PORTICO_API_KEY; echo
export PORTICO_API_KEY
```

The examples use Bash and curl. Save Python examples as files and run them with Python 3; they need no extra packages. Native `/v1` requests work without turning on Integrations compatibility or contacting Portico Services.

## Notify a file or folder change

Send the absolute path **as Portico sees it**, including container mounts. Portico scans only the library folders holding those paths and ignores paths outside every library.

```sh
curl --fail-with-body -X POST "$PORTICO_URL/v1/libraries/changed" \
  -H "Authorization: Bearer $PORTICO_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"paths":["/media/Movies/Arrival (2016)"]}'
```

You can pass between 1 and 1,000 paths in a single request. The response reports how many library folders were queued (`{"folders": 1}`). If the server is busy, respect `Retry-After` and retry the same targeted request rather than triggering a full-library refresh.

For an import hook, save this as `notify.py`. It sends one exact file or folder and prints the server response:

```python
import json
import os
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

if len(sys.argv) != 2:
    raise SystemExit("Usage: python3 notify.py /absolute/server/path")
path = sys.argv[1]
if not path.startswith("/"):
    raise SystemExit("Use an absolute path as seen by Portico Server")
body = json.dumps({"paths": [path]}).encode()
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
    print("Retry-After:", error.headers.get("Retry-After", "not supplied"), file=sys.stderr)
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

Read the returned libraries array and pick the `id` of the library you want to query.

## Recently added

Choose a library ID from the previous response and query the unified `GET /v1/items` endpoint:

```sh
export PORTICO_LIBRARY_ID='replace-with-library-id'
curl --fail-with-body --get "$PORTICO_URL/v1/items" \
  -H "Authorization: Bearer $PORTICO_API_KEY" \
  --data-urlencode "library=$PORTICO_LIBRARY_ID" \
  --data-urlencode 'sort=added' --data-urlencode 'order=desc' \
  --data-urlencode 'limit=20'
```

The newest visible titles come first. When `nextCursor` is present, pass it back unchanged with the same filters to read the next page. Stop when `nextCursor` is absent or empty, and ignore unknown optional fields.

## Who’s watching

For server-wide active streams, use an owner or administrator key with `admin` scope:

```sh
curl --fail-with-body "$PORTICO_URL/v1/admin/sessions" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

Each active session includes the viewer, title (or live channel), playback state, and whether the stream is Direct Play or hardware-transcoded.

## Receive webhooks

Portico can send signed events straight to your endpoint. Follow the [webhook guide](/developers/api/integrations/webhooks/) to create one, verify its `Portico-Signature` header, and handle duplicate deliveries.

## Refresh subtitles

Inspect available subtitle tracks for an item, or notify Portico when a new sidecar subtitle file lands beside the media file:

```sh
export PORTICO_ITEM_ID='replace-with-item-id'
curl --fail-with-body "$PORTICO_URL/v1/items/$PORTICO_ITEM_ID/subtitles" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

After writing a `.srt` or `.vtt` sidecar file next to a movie or episode, call `POST /v1/libraries/changed` with that file's path so Portico picks it up immediately.

For parameters, models, and error codes, use the [native Integrations reference](/developers/api/integrations/).
