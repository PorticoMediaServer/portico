#!/usr/bin/env bash
# Runs tests/rules.brs with the brs interpreter (fetched by npx at the version named here):
# the app's pure rules against what the other Portico apps and a reference QR library answer.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/rules.brs source/Address.brs source/Present.brs source/Qr.brs \
  source/Capabilities.brs source/Settings.brs source/Mdns.brs source/Server.brs source/ServerPages.brs source/AppLog.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED [0-9]* FAILED 0$'
# The renewal's server check: the refresh token goes only to the server whose id
# was kept at sign-in, and the scene keeps that id. Task and scene code with stand-ins; no network.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/serverid.brs components/tasks/ApiTask.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/scene.brs components/MainScene.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# kit/ListRow's own code with stand-in nodes: a row whose model leaves out a key it does not use lays out.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/listrow.brs components/kit/ListRow.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# The sign-in screen's own code with stand-in nodes: late answers from another server are dropped.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/signin.brs components/screens/SignInScreen.brs source/Address.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Live TV's rules (source/Live.brs) and ChannelMark monograms: the guide's time grid, now-line, filters, red dot and the rest.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/live.brs source/Live.brs source/Present.brs components/kit/ChannelMark.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED [0-9]* FAILED 0$'
# LiveScreen time-header clipping and Now pill width stability on re-entry and scroll.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/livescreen.brs components/screens/LiveScreen.brs source/Live.brs source/Present.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# MiniGuide focus handoff, dismissal, and hidden-state key guard.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/miniguide.brs components/screens/MiniGuide.brs components/kit/Hold.brs source/Theme.brs source/Present.brs source/Live.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# ButtonRow focus release on deactivate/hide and hidden-state key guard.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/buttonrow.brs components/kit/ButtonRow.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Watch Together's rules: codes, who may control, keeping in step, what a newer room changes.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/together.brs source/Together.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Every frame number, colour and type role the app reads is in source/Theme.brs. BrightScript only
# finds a missing one when the screen that reads it opens, and then the app stops.
python3 tools/theme-check.py
# Low-end Roku texture bounds, task-thread rendezvous discipline, scoped observers, cleanup & batching.
python3 tools/perf-check.py
# The open-source licences the app lists are made from the files the package holds (tools/licences.py).
python3 tools/licences.py --check
# roUrlTransfer cannot be made on the screen's thread (createObject gives invalid there, and the next
# call stops the app): only tasks may use it. Screens encode with String.encodeUriComponent().
if grep -rln 'roUrlTransfer' components source | grep -v '^components/tasks/'; then echo "roUrlTransfer outside components/tasks/"; exit 1; fi
# The Portico Account pages with stand-ins: each request goes to the service or server that issued
# its step, and late answers are dropped. Nothing calls Portico Services.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/account.brs components/screens/AccountPages.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# PlayerScreen: caption mode toggle/restore, error classification, lease recovery, audio track matching, sheet chrome hiding, trickplay scrub previews, overlay focus handoff.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/player.brs components/screens/PlayerScreen.brs components/kit/Hold.brs source/Present.brs source/Live.brs source/Together.brs source/Queue.brs source/Theme.brs source/Trickplay.brs source/Capabilities.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Trickplay scrub previews (source/Trickplay.brs): capability gating, ScrubPreviews validation, clamping & sheet math.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/trickplay.brs source/Trickplay.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# AudioScreen: HLS/ogg/opus/aac streamFormat, lease expiry, one-shot startAtMs, error notice, seek keys, title fitting.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/audio.brs components/screens/AudioScreen.brs source/Present.brs source/Queue.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Rail: unified ordering (Search -> Home -> Saved, Libraries + Live TV, Settings -> Profile) and dividers.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/rail.brs components/kit/Rail.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Hero: clearlogo loading, aspect-ratio bounds, fallback on failure or folded state.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/hero.brs components/kit/Hero.brs source/Theme.brs source/Api.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# HomeScreen: Back-to-origin, Customize Home hidden in library Discover, off-screen shelf recycling, pre-fetched landing, Back-to-Home dirty guard.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/home.brs components/screens/HomeScreen.brs source/Theme.brs source/Present.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# ShowScreen: 1-RTT ?include=seasons,episodes hydration, imageMeta.logo threading, and legacy fallback.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/show.brs components/screens/ShowScreen.brs source/Theme.brs source/Present.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# LibraryScreen: Discover default with zero wasted grid fetch, Save view Idempotency-Key preservation, list mode & toolbar non-overlap.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/library.brs components/screens/LibraryScreen.brs components/kit/PageFocus.brs components/kit/ListMoving.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# PageState: automatic title fit & wrapping so long error headings never truncate.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/pagestate.brs components/kit/PageState.brs components/kit/PageFocus.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# SearchScreen caret placement & clamping.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/search_caret.brs components/screens/SearchScreen.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Card texture-memory discipline: mosaic tile bounds, hidden art skip, recycling URI cleanup.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/card.brs components/kit/Card.brs source/Theme.brs source/Present.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Backdrop in-flight load cancellation & texture release.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/backdrop.brs components/kit/Backdrop.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# NowPlaying position-tick non-churn and stop-time texture release.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/nowplaying.brs components/kit/NowPlaying.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Mosaic tile loadWidth/loadHeight bounds and unused tile URI cleanup.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/mosaic.brs components/kit/Mosaic.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Networking: concurrent Happy Eyeballs probing, Retry-After + jitter, mid-session route failover.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/networking.brs components/tasks/ApiTask.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# AccountPages server-list watch check (/v1/server-list/{token}), Retry-After, jittered backoff, concurrent probes.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/account_network.brs components/screens/AccountPages.brs source/Servers.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# ServerScreen lazy active-tab fetching, brief in-memory caching, explicit refresh, and teardown cleanup.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/serverscreen.brs components/screens/ServerScreen.brs source/Server.brs source/ServerPages.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# ProfilesScreen wrong-PIN error text & clear-on-typing, plus PinPad typing signal.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/profiles.brs components/screens/ProfilesScreen.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/pinpad.brs components/kit/PinPad.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# SettingsScreen offline Switch server access.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/settings.brs components/screens/SettingsScreen.brs source/Theme.brs source/Settings.brs source/Servers.brs source/Address.brs source/Receiver.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Focus when a page's data arrives, and the row window long lists are drawn through.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/focus.brs components/kit/PageFocus.brs components/kit/RowWindow.brs components/screens/RecordingsScreen.brs source/Present.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Watch Together's room: only the group being gone, or saying it has ended, ends it here.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/togetherroom.brs components/TogetherRoom.brs source/Together.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Customize Home: a layout that was not read is never saved.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/customize.brs components/screens/HomeCustomize.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# SavedScreen: Back always has somewhere to go, the place kept on the way back, focus on a late answer.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/saved.brs components/screens/SavedScreen.brs components/kit/PageFocus.brs components/kit/ListMoving.brs components/kit/RowWindow.brs components/kit/Hold.brs source/Present.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# ListScreen: paging, the server's count, and a change made against an old revision.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/list.brs components/screens/ListScreen.brs components/kit/PageFocus.brs components/kit/RowWindow.brs components/kit/Hold.brs source/Present.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# BookScreen: an author's or a series' books are read as they come near, and once.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/book.brs components/screens/BookScreen.brs components/kit/PageFocus.brs components/kit/RowWindow.brs components/kit/Hold.brs source/Present.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Shelf: * pressed while a row is still sliding opens the menu of the card it stops on.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/shelf.brs components/kit/Shelf.brs components/kit/ListMoving.brs source/Theme.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# TogetherScreen: a page drawn before it is on the screen keeps listening to its group.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/togetherscreen.brs components/screens/TogetherScreen.brs source/Together.brs source/Present.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# Companion Fling / Remote Control Receiver: registration, renewal, 409, deregistration, trust, prompt, SSE parser, commands.
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/receiver.brs components/ReceiverHost.brs source/Receiver.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/receiver_prompt.brs components/kit/ReceiverPrompt.brs source/Theme.brs source/Receiver.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
# PlayerScreen handoff start and remote playback commands (play/pause/toggle/seek/next/previous/audio/subtitles/stop/stale guards).
out=$(npx --yes --package @rokucommunity/brs@0.47.6 brs tests/player_remote.brs components/screens/PlayerScreen.brs components/kit/Hold.brs source/Present.brs source/Live.brs source/Together.brs source/Queue.brs source/Theme.brs source/Trickplay.brs source/Capabilities.brs 2>&1) || true
echo "$out" | tail -20
echo "$out" | grep -q '^PASSED *[0-9]* FAILED *0$'
