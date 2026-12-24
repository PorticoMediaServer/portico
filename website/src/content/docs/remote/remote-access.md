---
title: Remote access & networking
description: Stream away from home with automatic HTTPS, configure port 32500, or place Portico behind Nginx, Caddy, or Tailscale.
category: remote
order: 1
audience: Server owners
updated: 2026-12-02
---

Portico listens on TCP **32500** for both HTTP and HTTPS on the same port. At home, it also uses mDNS (UDP 5353) so apps discover your server automatically, and optional SSDP (UDP 1900) if you enable DLNA.

All network controls live in **Settings → Server → Remote access**.

## Automatic remote access (Portico Account servers)

If your server is linked to a free Portico Account:

1. Open **Settings → Server → Remote access** and switch Remote access **On**.
2. Portico automatically requests a free TLS certificate for your server and publishes signed direct route information so apps connect straight to your home network over HTTPS.
3. If your router supports UPnP/NAT-PMP, **Port mapping** can open TCP 32500 automatically. Otherwise, forward external TCP **32500** to your server's LAN IP on TCP **32500** in your router settings.

Portico Services only coordinate route discovery and certificates — your actual media traffic flows directly between your device and your server.

> If your ISP uses Carrier-Grade NAT (CGNAT) and you cannot forward a port, use a mesh VPN like Tailscale or WireGuard today. We also plan one optional paid end-to-end encrypted relay in the future for networks that cannot accept direct connections.

## Home networks and VPNs (Tailscale, WireGuard)

Under **Settings → Server → Remote access → Home networks**, Portico automatically treats your server's local subnets as "home" (used for LAN playback quality and home-only account limits). Add your VPN subnet (such as `100.64.0.0/10` for Tailscale) if you want VPN clients treated as home connections.

## Reverse proxy (Nginx, Caddy, Traefik)

Portico requires its own hostname (for example `https://media.example.com`) — serving it under a subpath like `/portico` is not supported.

Example **Nginx** configuration on the same machine:

```nginx
server {
    listen 443 ssl;
    server_name media.example.com;
    ssl_certificate /etc/nginx/certs/media.crt;
    ssl_certificate_key /etc/nginx/certs/media.key;

    location / {
        proxy_pass http://127.0.0.1:32500;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

After setting up your reverse proxy, open **Settings → Server → Remote access → Advanced** and add:

1. Your proxy's IP (e.g. `127.0.0.1`) to **Trusted reverse proxies** — otherwise every remote viewer looks like the same IP address for rate limiting and home-network checks.
2. `https://media.example.com` to **Custom addresses** so apps know your public URL.

`proxy_buffering off` and a generous `proxy_read_timeout` ensure live SSE event streams (`/v1/events`) and long media streams stay responsive.

## Using your own certificate directly

If you expose Portico directly without a reverse proxy, choose **Use your own address** in **Settings → Server → Remote access** and supply your domain plus PEM certificate and private key files. Set `PORTICO_BIND` (for example `PORTICO_BIND=192.168.1.10:32500`) if you want Portico to bind to a specific interface or port.
