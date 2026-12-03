---
title: Request tools
description: Let family and friends see what's on your server and request new movies or shows.
kind: tool
order: 12
---

Request apps let people see what's already in your libraries and ask for new movies or shows. Connect them using a dedicated app password so nobody has to hand over a real account password.

## Create an app password

1. Turn on **Integrations compatibility** in **Settings → Server → Integrations**.
2. Create a named app password under your account settings (**Settings → Account → Profile & account**).

Sign in to the request tool with the username Portico shows and that app password. Account passwords, profile PINs, and regular API keys won't work for username-and-password sign-in here. If you revoke the app password later, every token minted from it stops working too.

## Connect the tool

1. In the request app's setup, choose a media server connection that signs in with a username and password.
2. Enter your Portico server address, username, and app password.
3. Pick the libraries it should sync, test the connection, and finish setup.

## Accounts for your users

Give people local accounts inside the request tool instead of asking for their Portico passwords. Test that existing library titles show as available and that a test request goes through before inviting everyone else.
