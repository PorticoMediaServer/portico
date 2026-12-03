# Security

## Reporting a vulnerability

If you find a security issue, please report it privately instead of opening a public issue:

- [Open a private security advisory on GitHub](https://github.com/PorticoMediaServer/portico/security/advisories/new), or
- Email [admin@getportico.tv](mailto:admin@getportico.tv).

Please include:

- Your Portico version, OS, and install method
- Steps to reproduce it (or a minimal proof of concept)
- What an attacker could actually do with it

Before sending logs or screenshots, strip out passwords, access tokens, personal info, media filenames, and private addresses.

### Scope and what to expect

- Only test against servers and accounts you own.
- Give me reasonable time to look into the report and ship a fix before publishing details.
- Portico is a free, solo-maintained prerelease project. I'll respond and fix confirmed issues as soon as I can, but there's no guaranteed response SLA, patch date, or bug bounty (see [SUPPORT.md](SUPPORT.md)).
- Security fixes normally land in the latest build only, so stay up to date.

---

## How Portico handles security by design

The notes below explain how Portico behaves out of the box so you can deploy it safely and know what's intentional versus a bug.

### Network access

- **Remote access** can be set to **On**, **Private only**, or **Off**.
  - **Off:** home network only. Stops port mapping and removes the Portico address.
  - **Private only:** home network and your Tailscale tailnet (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), nothing from the public internet. Also stops port mapping.
  - **On:** accepts external connections using the **Remote security** mode below.
  - Note: for deciding which connections are answered, Tailscale's ranges count as home under **On** and **Private only** (public internet traffic can't arrive from them; `100.64.0.0/10` is also CGNAT). Sign-in rules and remote bitrate limits still treat tailnet clients as away from home unless you explicitly add your tailnet to your home networks.
- **Remote security** (when Remote access is **On**):
  - **Enhanced** (default): from outside, Portico answers HTTPS only, and only on its Portico addresses and the custom addresses you add. Everything else is dropped before Portico responds — TLS handshakes for unknown hostnames or raw IPs fail with `unrecognized_name`, and plain HTTP closes without sending a byte. Recently refused hostnames pointing at your server are listed so you can allow one in a click.
  - **Standard:** from outside, Portico answers on any address, with or without TLS.
- **At home:** the **Secure connections** setting controls whether plain HTTP is allowed on your LAN (**Preferred**, the default, allows it; **Required** refuses it). Routes advertised through Portico Services always use TLS.
- **Reverse proxies:** custom HTTPS addresses work via your own certificate or a trusted reverse proxy. Behind a trusted proxy, **Enhanced** expects the forwarded host to match a custom address and refuses requests explicitly marked `X-Forwarded-Proto: http`. Forwarded headers are only trusted from proxies you configure (see [INSTALLING.md](INSTALLING.md)).
- **Private ranges:** loopback, private, and link-local ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`) always count as home for deciding whether to answer a connection — so LAN devices work with Docker bridge networking and first-run setup without exposing the server to internet scanners. Sign-in rules, remote bitrate limits, and sign-in block exemptions still use only your detected and configured home networks.

### Common setups (Remote access On)

| Setup | Enhanced | Standard |
| --- | --- | --- |
| Portico apps at the server's Portico address | Works | Works |
| Portico Services reachability checks | Works | Works |
| Home device by IP over HTTP | Works | Works |
| Docker bridge mode, LAN device by IP over HTTP | Works (private ranges count as home) | Works |
| Home device by IP over HTTPS | Fails (no certificate matches an IP; use the Portico address or HTTP at home) | Fails |
| Tailscale by name or IP (On or Private only) | Works | Works |
| `cloudflared` or another local tunnel | Works (connects from localhost, so network sign-in blocks don't apply; per-account limits still do) | Works |
| Caddy, Traefik, or nginx as a trusted proxy for a custom address | Works (only explicit `X-Forwarded-Proto: http` is refused) | Works |
| Trusted proxy without `X-Forwarded-For` | Works for a custom address (treated as remote) | Works |
| Trusted proxy rewriting `Host` to its upstream address | Refused and shown under Refused addresses (pass `Host` or `X-Forwarded-Host`, or use Standard) | Works |
| Trusted proxy forwarding an unlisted hostname | Refused and shown under Refused addresses (**Allow this address** fixes it) | Works |
| Own domain with your own certificate | Works | Works |
| DDNS name without a certificate, over HTTP | Refused and shown under Refused addresses (switch to **Standard**, or add a certificate/proxy) | Works |
| DDNS name without a certificate, over HTTPS | Fails TLS handshake (shown under Refused addresses; needs a certificate or proxy) | Fails |
| External connection by raw IP | Refused and not listed (keeps scanner noise out) | Works over HTTP; HTTPS fails |

### What's visible before sign-in

Before sign-in, Portico only exposes what a client needs to identify the server and authenticate: server name and ID, sign-in methods, whether setup is complete, API version, and basic connection properties (secure/insecure, home/away). It doesn't expose the Portico version, OS, file paths, home networks, or IP addresses. Automated tests pin the response of every unauthenticated route.

Once signed in, users can see the server version in About, and apps learn the owner's configured home networks so VPN/Tailscale ranges behave as home. Clients using the Jellyfin/Emby compatibility endpoints always receive a fixed version (`10.10.0`), never the real server version.

### First-run setup

- Until setup finishes, Remote access and Remote security don't apply so you can reach the server to configure it.
- On your local network, setup requires no extra code.
- From outside your local network, setup requires a **setup code**. The server generates a fresh code on startup when unset and logs it as `Portico setup code: ...` (for Docker: `docker logs portico | grep "Portico setup code"`). Only a hash is stored. A code works once, admits only the browser or app that entered it from that address, and is rate-limited (10 tries per 10 minutes per IP; 30 per `/24` or `/48`).
- Browser setup enforces same-origin requests.
- Anyone authorized to start setup can **start over** until an owner account exists; once an owner exists, start-over is disabled.
- If you're completing setup over an address that Enhanced security would block once active, setup warns you and lets you allow that address or switch to Standard before locking in.

### Passwords, PINs, and sign-in

- Local passwords require at least 8 characters (up to bcrypt's 72-byte limit). There are no artificial complexity rules or permanent lockouts, but failed attempts are slowed down and rate-limited.
- Networks failing sign-in across multiple accounts get temporarily blocked (default: 30 failures from one IPv4 address or IPv6 `/64` triggers a 15-minute block, doubling on repeat blocks up to 24 hours; failures decay by half every 15 minutes). The threshold adjusts with the password-attempts setting (relaxed = 2x, strict = 0.5x).
- Your home network is never blocked this way. Behind a trusted proxy, Portico counts the forwarded client IP rather than the proxy's IP. Per-account limits apply everywhere.
- Owners get notified when a network is blocked (at most once per network per day), when failed sign-ins spike across the server (50 in 10 minutes, at most once an hour), and whenever someone signs in on a new device. Owners see blocked networks as ranges (`/24` or `/48`) and can lift blocks early.
- Profile PINs have their own attempt limits and don't replace account passwords.
- Local two-factor authentication (2FA) is supported.
- Approving a TV sign-in code signs that TV in with your account and role (including owner permissions if you're the owner). Verify the code on the physical TV before approving.
- Cast receivers only get playback access.

### Tokens, server identity, and clocks

- Access tokens act like bearer credentials for whatever scopes they hold. Refresh is bound to a device record and installation ID, and the server checks revocation and current permissions on requests.
- Before sending credentials, apps verify the server's identity using a fresh random nonce signed by the server's identity key (binding nonce, requested address, and server ID).
- Identity proofs don't depend on the client's clock, so devices with skewed clocks can still connect and play. Expiry is enforced on the server's clock, so keep the server's clock accurate.

### Data at rest and backups

- Passwords are stored as bcrypt hashes; API keys and personal token secrets are stored as digests.
- The database, settings, backups, 2FA seeds, server identity/TLS keys, webhook secrets, and mount credentials are **not encrypted at rest**. Protect Portico's data directory and backups with OS file permissions and disk encryption if you want at-rest encryption.
- Backups omit active sign-in sessions, so restoring a backup signs everyone out. Passwords, 2FA seeds, approved devices, API keys, and tokens restore to their state at backup time — review and revoke any keys you rotated after that backup. External certificates and your media files aren't included in Portico backups.

### Privacy between users on the same server

- The server owner can always see playback history (what played, who played it, and on which device). Pausing or clearing your own history doesn't hide it from the owner.
- Deleting a member removes their name while keeping play records.
- DVR recordings are private to each profile, though multiple profiles recording the same broadcast may share one underlying file on disk.

### Webhooks, MCP, and media decoding

- Webhooks deliver owner-selected events directly to configured HTTP/HTTPS endpoints (including private network targets) and may contain titles, usernames, device names, and sign-in addresses. Payloads are HMAC-signed, redirects are refused, and TLS checks and queue/size limits apply.
- AI assistants connected via MCP operate under the member's role and the exact scopes of the key or token they use.
- Portico caps memory, size, depth, and runtime when reading media files. On Linux, an optional decoder sandbox isolates media decoding where the host or container supports it; otherwise it falls back to basic process restrictions. Set `PORTICO_DECODER_SANDBOX=required` to enforce the sandbox or `off` to disable it. No parser makes untrusted media completely risk-free.

### Release signing

Release manifests and artifact inventories are signed. That's separate from OS code signing, notarization, and installer trust — prerelease packages may still be unsigned. See [RELEASING.md](RELEASING.md).
