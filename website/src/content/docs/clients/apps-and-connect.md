---
title: Apps & connecting screens
description: Open Portico on TVs, phones, tablets, desktops, and browsers, and link screens cleanly.
category: clients
order: 1
audience: Everyone
updated: 2026-12-02
---

Portico runs across your living room TV, phones, tablets, desktop, and any modern browser. Every app connects directly to your server — no ads, no per-app fees.

## Available apps

- **Portico Web (available now):** Bundled directly inside every Portico Server (`http://<server-ip>:32500/`) and hosted at [web.getportico.tv](https://web.getportico.tv).
- **Phones & tablets:** Native iPhone, iPad, and Android apps (check [Download](/download/) for current store availability).
- **TV & streaming devices:** Apple TV, Android TV / Google TV, Fire TV (Fire OS and Vega OS), Roku, LG webOS, and Samsung Tizen.
- **Desktop:** Native desktop app with hardware-accelerated playback.

## Connecting to a server

### With a Portico Account

1. Open [web.getportico.tv](https://web.getportico.tv) or a Portico app.
2. Sign in with your Portico Account (or approve the short code shown on your TV from your phone).
3. Your servers appear automatically — Portico uses your fast local network address at home and switches to HTTPS when you leave home.

### With a local server (no Portico Account)

1. On your home network, Portico Server advertises itself over LAN discovery (`mDNS`), so native apps find it automatically.
2. You can also enter your server address directly (for example `http://192.168.1.10:32500` on LAN, or `https://media.example.com` if you run a reverse proxy).
3. Sign in with the local username and password created on that server.

> Apple devices restrict plain HTTP to local-network addresses. For remote access on iPhone, iPad, or Apple TV, use Portico Account remote access (free automatic HTTPS) or your own HTTPS reverse proxy.

## Signing in on a TV (device code)

Typing passwords with a TV remote is painful. Open Portico on your TV to display a short code, then approve it from any already signed-in phone or browser. Device-code linking works on **both** Portico Account servers and local-only servers.

## Profiles and Continue Watching

After signing in, choose your profile (and enter its PIN if one is set). Your Continue Watching row, playback position, watchlist, favorites, and ratings sync automatically across every screen you use.
