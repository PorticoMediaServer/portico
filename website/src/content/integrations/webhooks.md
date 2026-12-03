---
title: Webhooks
description: Push playback, watched, library, scan, DVR, and backup events straight from your server with HMAC-SHA256 signatures.
kind: guide
order: 2
---

## Set up a webhook

Open **Settings → Server → Integrations → Webhooks** as the server owner, enter your destination URL, pick the events you want, and copy the signing secret.

Creating a webhook or replacing its signing secret requires a signed-in owner session (API keys can't redirect webhooks to new URLs). Once created, an owner key with `admin` scope can list webhooks, send test deliveries, inspect delivery logs, and delete webhooks.

These examples use `PORTICO_URL` and `PORTICO_API_KEY` from the [quick start](/developers/api/integrations/quick-start/#get-an-api-key):

```sh
curl --fail-with-body "$PORTICO_URL/v1/admin/webhooks" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

Portico sends deliveries directly from your server, so local and LAN URLs work fine. Redirects aren't followed. Save the signing secret privately when you create the webhook; it's shown once and can't be retrieved later. If you lose it, rotate the secret in Settings and update your receiver.

## Events and payloads

Each delivery is a JSON `POST` carrying `id`, `type`, `createdAt`, `server`, and `data`.

Event families include:

- **Playback & scrobbling:** `playback.started`, `playback.paused`, `playback.resumed`, `playback.stopped`, and `item.watched`. Payloads include `externalIds` (such as `tmdb`, `imdb`, `tvdb`, `anilist`, and `musicbrainz`), season and episode numbers, duration, and completion state so scrobblers can act in one hop without extra API lookups.
- **Library & scans:** `title.added`, `title.updated`, `title.removed`, `scan.started`, `scan.finished`.
- **DVR & operations:** `recording.finished`, `recording.failed`, `backup.succeeded`, `backup.failed`, `member.signed_in`, `storage.low`, `update.available`, `server.started`.

Every delivery sets three headers:

- `Portico-Event`: the event name (for example `playback.stopped`).
- `Portico-Signature`: `t=<unix seconds>,v1=<lowercase hex>`.
- `Portico-Delivery-Attempt`: starts at `1` and increments on retries.

Ignore event types and fields you don't recognize so future additions don't break your receiver.

## Verify signatures

Compute HMAC-SHA256 with your webhook secret over `<timestamp>.<raw request body bytes>` before parsing JSON:

```python
import hashlib
import hmac
import time


def verify(secret: str, signature: str, raw_body: bytes) -> bool:
    try:
        pairs = [part.strip().split("=", 1) for part in signature.split(",")]
        if len(pairs) != 2 or any(len(pair) != 2 for pair in pairs):
            return False
        fields = dict(pairs)
        if set(fields) != {"t", "v1"}:
            return False
        timestamp, given = fields["t"], fields["v1"]
        if not timestamp.isascii() or not timestamp.isdigit() or len(timestamp) > 20:
            return False
        if len(given) != 64 or any(c not in "0123456789abcdef" for c in given):
            return False
        if abs(time.time() - int(timestamp)) > 300:
            return False
        expected = hmac.new(
            secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(expected, given)
    except (AttributeError, TypeError, ValueError):
        return False
```

Reject invalid or stale signatures (the example above allows a 5-minute window). Deduplicate deliveries using the payload's `id` so retries don't double-scrobble or repeat notifications.

## Test and handle retries

Send a `webhook.test` delivery and inspect recent attempts:

```sh
export PORTICO_WEBHOOK_ID='replace-with-webhook-id'
curl --fail-with-body -X POST \
  "$PORTICO_URL/v1/admin/webhooks/$PORTICO_WEBHOOK_ID/test" \
  -H "Authorization: Bearer $PORTICO_API_KEY" \
  -H 'Content-Type: application/json' --data '{}'

curl --fail-with-body \
  "$PORTICO_URL/v1/admin/webhooks/$PORTICO_WEBHOOK_ID/deliveries" \
  -H "Authorization: Bearer $PORTICO_API_KEY"
```

Return any `2xx` status within 15 seconds. Failed deliveries back off automatically and keep retrying for up to 8 hours (surviving server restarts). Keep an eye on `waiting` and `dropped` counts in the webhook status if your receiver goes offline for a long stretch.
