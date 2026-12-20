# Contributing

Thanks for wanting to help out with Portico. Before you put time into a pull request, here's how I run this repo so nobody's time gets wasted.

Portico is an opinionated project with a strong bar for product feel, design, and reliability. I'm the sole maintainer right now, and I make the final calls on scope, UI, architecture, releases, and branding.

I'm not opposed to external contributions — thoughtful bug fixes, platform fixes, and well-scoped improvements are genuinely appreciated. That said, review capacity is the real bottleneck here, not code volume. It usually takes more effort to review and maintain a PR than it does to write one, and a change can be well-written and still not fit where Portico is headed.

**The short version:** small, obvious bug fixes can go straight to a PR. For anything bigger — new features, UI changes, or architectural work — open an issue or start a discussion first so we can check in before you spend hours building it.

## What's welcome

- **Bug fixes:** crashes, regressions, playback bugs, library matching fixes, and real, measurable performance problems.
- **Platform and device fixes:** better handling for specific hardware, OS versions, codecs, containers, or TV/remote quirks.
- **Well-scoped improvements:** small, focused fixes that clearly make existing behavior better without changing the product direction.
- **Docs and translations:** fixing unclear or outdated docs, or improving translations.
- **Third-party ecosystem work:** tools, scripts, integrations, and companion apps built on Portico's MIT-licensed API. You don't need my approval for those — build whatever you want.

## Check in first (or expect a "no")

Please don't open a surprise PR for any of these without talking through it in an issue or discussion first:

- New features or changes to how existing features behave
- UI overhauls, themes, custom CSS, or new settings toggles (every option has a long-term UX and test cost)
- Architecture changes, plugin/extension systems, or new auth methods
- New dependencies
- Standalone cleanups, formatting passes, or refactors on their own
- Changes to Portico branding or how Portico Services works

## Helpful ways to contribute without a PR

Honestly, good triage helps a ton:

- Confirming bugs with real device/file details (`ffprobe` output, server/app versions, sanitized logs).
- Testing an open PR on your hardware and commenting with what actually happened.
- Flagging duplicates or confirming when an older issue is already fixed on the latest release.

Search existing issues and open PRs before starting something new. A comment with repro details on an existing issue or PR is almost always more useful than opening a second one.

## Rules for a pull request

- **One problem per PR.** Include the server, client, test, and doc updates that fix actually needs, and keep unrelated cleanups in a separate PR.
- **Link the issue** it fixes, or add a quick note explaining why the fix is obvious.
- **Show that it works.** Explain how you reproduced the problem, how you tested the fix, and what you saw before and after. "Tests pass" isn't enough on its own.
- **UI changes need visuals.** Upload before-and-after screenshots directly to the PR (or a short recording for motion/timing, and show focus movement for TV changes). Don't commit screenshots to the repository.
- **Follow the [engineering rules](docs/ENGINEERING-RULES.md) and [agent/contributor conventions](AGENTS.md).**
- **Record major tradeoffs in ADRs.** Architectural decisions belong in [docs/decisions/](docs/decisions/), not as inline appeals to authority in comments.
- **AI-assisted code is fine.** Just note which tool or model helped, and remember that you're still responsible for reading, testing, and standing behind every line in the PR. Also keep AI author/co-author trailers out of git commits (CI checks this).
- **Third-party code.** Call out any copied third-party code and its license.
- **File size limits.** CI warns on tracked files over 1 MiB, fails over 50 MiB, and rejects compiled binaries at any size.

## Local setup and checks

You'll need Go (version in `server-next/go.mod`), Node.js 24 (exact version in `.node-version`), Make, and FFmpeg/FFprobe.

```sh
npm ci
make build-web
GOFLAGS=-p=2 make build-server
mkdir -p .scratch/state
PORTICO_DATA_DIR="$PWD/.scratch/state" PORTICO_WEB_DIR="$PWD/web/dist" \
  PORTICO_BIND=127.0.0.1:32500 ./dist/portico-server
```

Always point development builds at a throwaway state folder like `.scratch/state`, never at a library or database you care about.

Run focused checks for the areas you touched:

```sh
(cd web && npx tsc --noEmit)
(cd server-next && GOFLAGS=-p=2 go test ./internal/api -run Test)
npm run check:web
npm run check:native
npm run check:vega
python3 ci/engineering_rules.py --base origin/main
```

See [BUILDING.md](BUILDING.md) for native/Vega/website installs, Go capability build tags, and full test runs.

## What happens next

I get to pull requests when I can, but there's no promised response time and no guarantee of a review or merge. I might close a PR that doesn't fit the direction, park it for later, or fix the same bug a different way — nothing personal.

PRs from forks run CI on GitHub's runners without access to secrets. AI tools may help me triage, but I make every merge decision myself.

## Forks and branding

Portico's source code is licensed under the [MIT License](LICENSE). If you want features, themes, plugins, or changes that don't fit here, you're completely free to fork it and take it wherever you want.

The MIT license covers the source code only — not the Portico name, wordmark, logos, or icons. Any public fork or modified build needs to use its own branding and make it clear that it's unofficial. See [TRADEMARKS.md](TRADEMARKS.md).

## Where things go

- **Bugs:** [Issues](https://github.com/PorticoMediaServer/portico/issues)
- **Feature ideas and questions:** [Discussions](https://github.com/PorticoMediaServer/portico/discussions)
- **Security problems:** privately, per [SECURITY.md](SECURITY.md)
- **Community standards:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
