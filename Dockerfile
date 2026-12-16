# Portico server, containerised.
#
# Two things about this image are load-bearing and easy to get wrong, so they are
# both written down here rather than left to whoever deploys it.
#
# 1. PID 1. The server handles SIGTERM correctly — signal.NotifyContext in
#    cmd/portico-server/main.go — so running it as PID 1 shuts down cleanly. What it
#    cannot do as PID 1 is reap. The media pipeline runs ffmpeg and ffprobe as
#    children of the server and, on Unix, in their own process groups so a
#    cancelled request kills the whole group. If one of those children forks
#    again and the grandchild outlives its parent, the grandchild is reparented
#    to PID 1. A normal init reaps it; a Go program does not, and the process
#    table fills with zombies over days of use. So the image declares an init
#    process as its entrypoint, and a deployment that overrides the entrypoint
#    must pass `--init` (or run under a supervisor that reaps) instead.
#
# 2. ffmpeg and ffprobe. The server shells out to them for conversion, analysis
#    and subtitle rendering. They are installed here and named explicitly, rather
#    than left to PATH, so that a missing one is a build failure instead of a
#    runtime one that only appears when somebody presses play.
#
# 3. The decoder sandbox. bubblewrap is installed so FFmpeg and ffprobe run
#    sandboxed wherever the container may create user namespaces (Docker's
#    default seccomp and AppArmor profiles usually refuse them). Where it can't,
#    the server still plays, records and converts, with the baseline
#    restrictions, and Server › Logs & diagnostics says so and why
#    (server-next/internal/mediaexec). PORTICO_DECODER_SANDBOX=required
#    makes media jobs fail instead; =off skips the sandbox.

FROM node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0 AS web
WORKDIR /src
COPY package.json package-lock.json ./
COPY web ./web
COPY packages ./packages
COPY third_party/hls.js ./third_party/hls.js
# The subtitle renderer and its fonts: the web build copies them, unchanged, into the application.
COPY third_party/libass-wasm ./third_party/libass-wasm
COPY third_party/subtitle-fonts ./third_party/subtitle-fonts
COPY server-next ./server-next
COPY scripts/container-release.mjs ./scripts/container-release.mjs
COPY Dockerfile ./
ARG PORTICO_VERSION
ARG PORTICO_BUILT_AT
ARG PORTICO_RELEASE_PROOF=
RUN PORTICO_VERSION="$PORTICO_VERSION" PORTICO_BUILT_AT="$PORTICO_BUILT_AT" PORTICO_RELEASE_PROOF="$PORTICO_RELEASE_PROOF" node scripts/container-release.mjs
RUN npm ci --ignore-scripts --no-audit --no-fund
WORKDIR /src/web
# This is the server-hosted application: no VITE_* switch reaches the build, so
# the Portico Services entry (VITE_HOSTED_WEB with VITE_ACCOUNT_WORKSPACE) stays off.
RUN test -z "$(env | grep '^VITE_')" && test -z "$(find . -maxdepth 1 -name '.env*')" \
 && node --input-type=module -e "import {build} from 'vite'; await build({build:{outDir:'/out/web',sourcemap:false}})" \
 && test -f /out/web/vendor/libass-wasm-4.2.4/subtitles-octopus-worker.js && test -d /out/web/vendor/subtitle-fonts-1
RUN cp /out/portico-build.json /out/web/portico-build.json

FROM golang:1.26.10-bookworm@sha256:632dff7351799a5a9954a48dc06670ade72ee44e8c351cdc0e5a57af2fea21af AS build
WORKDIR /src/server-next
# Official Go build tags, from scripts/release-build-tags.py. The default is the
# release argument for the same list; a CI guard (scripts/test-official-build-tags.py)
# fails when this default and the helper disagree or when a build drops the tag.
ARG PORTICO_GO_TAGS=release,portico_rar7z,portico_cb7
COPY trust/hosted-root-public-key.pem /identity/root-public-key.pem
COPY scripts/inspect-hosted-root.go /identity/inspect-hosted-root.go
COPY server-next/go.mod server-next/go.sum ./
RUN test "$(go env GOVERSION)" = "go$(sed -n 's/^go //p' go.mod)" && go mod download
COPY server-next ./
COPY --from=web /out/build.env /identity/build.env
ARG PORTICO_CAST_APPLICATION_ID=
ENV CGO_ENABLED=0 GOWORK=off
RUN case "$PORTICO_CAST_APPLICATION_ID" in ""|????????) ;; *) echo "Invalid Cast application id" >&2; exit 1;; esac && case "$PORTICO_CAST_APPLICATION_ID" in *[!0-9A-Fa-f]*) exit 1;; esac && ROOT_KEY=$(go run /identity/inspect-hosted-root.go /identity/root-public-key.pem) && test -n "$ROOT_KEY" && . /identity/build.env && go build -tags "$PORTICO_GO_TAGS" -buildvcs=false -mod=readonly -trimpath -ldflags "-s -w -X github.com/PorticoMediaServer/portico/server-next/internal/hosted.OfficialRoot=$ROOT_KEY -X github.com/PorticoMediaServer/portico/server-next/internal/buildinfo.Version=$VERSION -X github.com/PorticoMediaServer/portico/server-next/internal/buildinfo.BuildID=$BUILD_ID -X github.com/PorticoMediaServer/portico/server-next/internal/buildinfo.SourceDigest=$SOURCE_DIGEST -X github.com/PorticoMediaServer/portico/server-next/internal/buildinfo.BuiltAt=$BUILT_AT -X github.com/PorticoMediaServer/portico/server-next/internal/buildinfo.Proof=PORTICO_RELEASE_V2:$SOURCE_DIGEST:$BUILD_ID:$VERSION:$ROOT_KEY:END -X github.com/PorticoMediaServer/portico/server-next/receiver.ApplicationID=$PORTICO_CAST_APPLICATION_ID" -o /out/portico-server ./cmd/portico-server

# The qualified FFmpeg bundle for the architecture this image is being built
# for. A multi-architecture build supplies one bundle per architecture, in
# third_party/ffmpeg/bundle/linux-amd64 and .../linux-arm64, and each image
# takes its own. A single-architecture build may instead place the native
# bundle directly in third_party/ffmpeg/bundle. Either way the final stage
# verifies what it was given before the image is finished.
FROM debian:bookworm-slim@sha256:7c7b2c966bc9ee8cedfeef67e0e279108992c77681fa595db4a9d65c06ccc587 AS ffmpeg
RUN apt-get update && apt-get install --yes --no-install-recommends python3 bash binutils && rm -rf /var/lib/apt/lists/*
ARG TARGETOS
ARG TARGETARCH
COPY third_party/ffmpeg/bundle/ /bundle/
RUN if [ -d "/bundle/${TARGETOS}-${TARGETARCH}" ]; then mv "/bundle/${TARGETOS}-${TARGETARCH}" /ffmpeg; else mv /bundle /ffmpeg; fi

COPY scripts/verify-ffmpeg-*.py scripts/verify-disc-bundle.py scripts/verify-ffmpeg-bundle.sh /tmp/
COPY fixtures/discs/ /fixtures/discs/
COPY packages/reader-core/assets/Literata[[]opsz,wght].ttf /fixtures/Literata.ttf
ENV PORTICO_DISC_FIXTURES=/fixtures/discs/manifest.json \
    PORTICO_DISC_FIXTURES_SHA256=d531e2332adb16261add1fca78f3670be0b4ec2385453018a45fa96c6add77fa \
    PORTICO_FFMPEG_TEST_FONT=/fixtures/Literata.ttf \
    TMPDIR=/tmp/portico-verify
RUN mkdir -p "$TMPDIR" && bash /tmp/verify-ffmpeg-bundle.sh /ffmpeg full \
 && python3 -c 'import json, pathlib, sys; target = "linux-x64" if sys.argv[1] == "amd64" else "linux-arm64"; p = pathlib.Path("/ffmpeg/manifest.json") if pathlib.Path("/ffmpeg/manifest.json").is_file() and not pathlib.Path("/ffmpeg/toolchain-manifest.json").exists() else pathlib.Path("/ffmpeg/toolchain-manifest.json"); actual = json.loads(p.read_text()).get("target"); assert actual == target, f"FFmpeg bundle target {actual!r} != {target!r}"' "$TARGETARCH"

# The Sonic bundle is fetched for this architecture only and accepted only as the
# exact archive bytes pinned in runtime.lock.json. (Extraction needs Python 3.12's
# tarfile data filter, so it runs on trixie, not the bookworm FFmpeg stage.)
FROM debian:trixie-slim@sha256:62bd423aeee912639ca8ee681c2b762cb3e25137e0a92b20be455898a9f034ad AS sonic
RUN apt-get update && apt-get install --yes --no-install-recommends python3 binutils ca-certificates && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
COPY scripts/sonic-bundle.py /src/scripts/sonic-bundle.py
COPY third_party/portico-sonic/runtime.lock.json /src/third_party/portico-sonic/runtime.lock.json
COPY third_party/musicnn/model.lock.json /src/third_party/musicnn/model.lock.json
RUN if [ "$TARGETARCH" = amd64 ]; then target=linux-x64; else target=linux-arm64; fi \
 && python3 /src/scripts/sonic-bundle.py fetch /sonic-bundle --target "$target"

# Sonic is independently verified before composition. Keep the sealed FFmpeg
# inventory unchanged; the final installed union is checked by sonic-bundle.py.
FROM ffmpeg AS media-tools
ARG TARGETARCH
COPY scripts/sonic-bundle.py scripts/verify-ffmpeg-manifest.py /src/scripts/
COPY third_party/portico-sonic/runtime.lock.json /src/third_party/portico-sonic/runtime.lock.json
COPY third_party/musicnn/model.lock.json /src/third_party/musicnn/model.lock.json
COPY --from=sonic /sonic-bundle/ /sonic-bundle/
RUN if [ "$TARGETARCH" = amd64 ]; then target=linux-x64; else target=linux-arm64; fi \
 && python3 /src/scripts/sonic-bundle.py install /ffmpeg --bundle /sonic-bundle --target "$target"

# Fetch only the pinned architecture, verify the upstream signature and every payload byte.
FROM debian:bookworm-slim@sha256:7c7b2c966bc9ee8cedfeef67e0e279108992c77681fa595db4a9d65c06ccc587 AS rclone
RUN apt-get update && apt-get install --yes --no-install-recommends python3 curl gnupg ca-certificates && rm -rf /var/lib/apt/lists/*
ARG TARGETOS
ARG TARGETARCH
COPY scripts/rclone-bundle.py /src/scripts/rclone-bundle.py
COPY third_party/rclone/ /src/third_party/rclone/
RUN python3 /src/scripts/rclone-bundle.py prepare /rclone --target "${TARGETOS}-${TARGETARCH}" --execute-version

# Driver userspace is independent of the GPLv3 FFmpeg build. Intel's current
# OpenCL packages need the newer runtime; keep old and new Intel ICDs together.
FROM debian:trixie-slim@sha256:62bd423aeee912639ca8ee681c2b762cb3e25137e0a92b20be455898a9f034ad AS runtime-drivers
ARG TARGETARCH
ARG DEBIAN_FRONTEND=noninteractive
RUN set -eu; if [ "$TARGETARCH" = amd64 ]; then sed -i 's/Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources; fi \
 && apt-get update \
 && apt-get install --yes --no-install-recommends bubblewrap ca-certificates util-linux tini tzdata python3 libva2 libva-drm2 mesa-va-drivers mesa-vulkan-drivers mesa-opencl-icd libvulkan1 ocl-icd-libopencl1 vainfo clinfo vulkan-tools \
 && if [ "$TARGETARCH" = amd64 ]; then \
      apt-get install --yes --no-install-recommends intel-media-va-driver-non-free i965-va-driver libvpl2 libmfx-gen1.2; \
      mkdir -p /usr/share/doc/portico/licenses/runtime-drivers; \
      cp /usr/share/doc/intel-media-va-driver-non-free/copyright /usr/share/doc/portico/licenses/runtime-drivers/intel-media-va-driver-non-free.txt; \
    fi \
 && rm -rf /var/lib/apt/lists/*

COPY scripts/install-intel-opencl.py /tmp/install-intel-opencl.py
COPY third_party/ffmpeg/intel-drivers.lock.json /usr/share/doc/portico/intel-drivers.lock.json
RUN apt-get update \
 && python3 /tmp/install-intel-opencl.py /usr/share/doc/portico/intel-drivers.lock.json \
 && rm -rf /var/lib/apt/lists/* /tmp/install-intel-opencl.py

FROM runtime-drivers AS runtime-base

# Runtime writes use /config (data) and /transcode (conversions); see INSTALLING.md.
# No privileged mounts are needed.
# Numeric identities work with Unraid and TrueNAS without editing /etc/passwd.
RUN mkdir -p /config /transcode
COPY packaging/docker/entrypoint.sh /usr/local/bin/portico-entrypoint
COPY LICENSE THIRD-PARTY-NOTICES.md /usr/share/doc/portico/
COPY web/src/generated/licences.json /usr/share/doc/portico/licenses/dependencies.json
COPY server-next/internal/mediaexec/fonts/LICENSE /usr/share/doc/portico/licenses/decoder-fonts.txt
COPY server-next/internal/mediaexec/fonts/*-LICENSE /usr/share/doc/portico/licenses/decoder-fonts/
COPY third_party/hls.js/LICENSE /usr/share/doc/portico/licenses/hls-js.txt
COPY third_party/reader/*-LICENSE third_party/reader/provenance.json /usr/share/doc/portico/licenses/reader/
COPY packages/reader-core/assets/OFL.txt /usr/share/doc/portico/licenses/reader/literata-OFL.txt
COPY web/src/kit/fonts/OFL.txt /usr/share/doc/portico/licenses/manrope.txt
COPY packages/design/LICENSE-LUCIDE /usr/share/doc/portico/licenses/lucide.txt

ENV PORTICO_WEB_DIR=/opt/portico/web \
    PORTICO_DATA_DIR=/config \
    PORTICO_CONTAINER=1 \
    NVIDIA_DRIVER_CAPABILITIES=compute,video,utility \
    HOME=/config \
    TMPDIR=/config/Temp \
    PORTICO_BIND=:32500 \
    PORTICO_RCLONE=/opt/portico/third_party/rclone/rclone \
    PORTICO_FFMPEG=/opt/portico/third_party/ffmpeg/bin/ffmpeg \
    PORTICO_FFPROBE=/opt/portico/third_party/ffmpeg/bin/ffprobe
# Do not declare VOLUME ["/config"]: Docker would silently attach an anonymous
# volume and defeat portico-entrypoint's refusal to start without persistent storage.
EXPOSE 32500
WORKDIR /config

# tini forwards signals and reaps orphans. It is the whole of point 1 above; do
# not replace it with the binary directly unless the runtime supplies its own
# init (`docker run --init`, or a Kubernetes pod with shareProcessNamespace and
# a reaping PID 1).
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/portico-entrypoint"]
CMD ["/usr/local/bin/portico-server"]

# The readiness route needs no authentication and no database, by design, so it
# answers while the server is still opening its state directory — which is what
# makes it usable as a container health check rather than only as a liveness one.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["/usr/local/bin/portico-server", "--health-check"]

# Internal NOT-FOR-USE images (scripts/release-version.py; .github/workflows/release.yml): the
# release workflow's already-built, already-tested unsealed Linux payload for each architecture,
# with its media tools, from the build context `payload` (payload/linux-amd64,
# payload/linux-arm64). The qualified image is the final stage below; this one is never the default.
FROM runtime-base AS unsealed
ARG TARGETOS
ARG TARGETARCH
LABEL tv.getportico.release="NOT-FOR-USE: unsealed internal build"
COPY --from=payload ${TARGETOS}-${TARGETARCH}/portico-server /usr/local/bin/portico-server
COPY --from=payload ${TARGETOS}-${TARGETARCH}/manifest.json /opt/portico/manifest.json
COPY --from=payload ${TARGETOS}-${TARGETARCH}/web/ /opt/portico/web/
COPY --from=payload ${TARGETOS}-${TARGETARCH}/third_party/ /opt/portico/third_party/
COPY --from=payload ${TARGETOS}-${TARGETARCH}/licenses/ /usr/share/doc/portico/licenses/

# Sealed release images (scripts/release-version.py; .github/workflows/release.yml): the
# release workflow's already-built, Ed25519-sealed Linux payload for each architecture,
# with its signed manifest.sig and media tools (schemaVersion 2 manifest.json), from the
# build context `payload` (payload/linux-amd64, payload/linux-arm64).
FROM runtime-base AS sealed
ARG TARGETOS
ARG TARGETARCH
LABEL tv.getportico.release="sealed"
COPY --from=payload ${TARGETOS}-${TARGETARCH}/portico-server /usr/local/bin/portico-server
COPY --from=payload ${TARGETOS}-${TARGETARCH}/manifest.json /opt/portico/manifest.json
COPY --from=payload ${TARGETOS}-${TARGETARCH}/manifest.sig /opt/portico/manifest.sig
COPY --from=payload ${TARGETOS}-${TARGETARCH}/web/ /opt/portico/web/
COPY --from=payload ${TARGETOS}-${TARGETARCH}/third_party/ /opt/portico/third_party/
COPY --from=payload ${TARGETOS}-${TARGETARCH}/licenses/ /usr/share/doc/portico/licenses/
RUN python3 -c '\
import hashlib, json, pathlib, sys; \
tos, tarch = sys.argv[1], sys.argv[2]; \
expected_target = f"{tos}-{tarch}"; \
expected_media_target = f"{tos}-" + ("x64" if tarch == "amd64" else tarch); \
h = lambda p: hashlib.sha256(p.read_bytes()).hexdigest(); \
m = json.loads(pathlib.Path("/opt/portico/manifest.json").read_text()); \
assert m.get("sealed") is True and not m.get("engine", {}).get("development"), "sealed image requires a sealed non-development manifest"; \
actual_target = m.get("target"); \
assert actual_target == expected_target, f"target mismatch: {actual_target!r} != {expected_target!r}"; \
sig = pathlib.Path("/opt/portico/manifest.sig"); \
assert sig.is_file() and sig.stat().st_size == 64, "missing or invalid 64-byte manifest.sig"; \
assert h(pathlib.Path("/usr/local/bin/portico-server")) == m["artifact"]["sha256"], "server binary digest mismatch"; \
ff = pathlib.Path("/opt/portico/third_party/ffmpeg"); \
fmp = ff / "manifest.json"; \
assert fmp.is_file() and h(fmp) == m.get("toolchainManifestSha256"), "media tools manifest.json missing or digest mismatch"; \
fm = json.loads(fmp.read_text()); \
assert fm.get("schemaVersion") == 2 and fm.get("licence") == "GPL-3.0-or-later" and fm.get("target") == expected_media_target, "invalid media tools manifest.json"; \
assert all((not (ff / rel).is_symlink()) and (ff / rel).is_file() and h(ff / rel) == dig for rel, dig in fm["files"].items()), "media tools file digest mismatch"; \
assert (not m.get("sonicManifestSha256")) or h(ff / "bin/sonic-manifest.json") == m["sonicManifestSha256"], "sonic manifest digest mismatch"; \
assert h(pathlib.Path("/opt/portico/third_party/rclone/bundle-manifest.json")) == m.get("rcloneManifestSha256"), "rclone manifest digest mismatch"; \
pb = pathlib.Path("/opt/portico/web/portico-build.json"); \
meta = json.loads(pb.read_text()) if pb.is_file() else {}; \
identity = {"version": m["version"], "buildId": m["buildId"], "sourceDigest": m["sourceDigest"], "builtAt": m["builtAt"], "proof": "sealed"}; \
meta.update(identity); \
pb.write_text(json.dumps(meta, indent=2) + "\n"); \
pathlib.Path("/opt/portico/release.json").write_text(json.dumps(identity, indent=2) + "\n")' "$TARGETOS" "$TARGETARCH"

FROM runtime-base
COPY --from=rclone /rclone/LICENSE /usr/share/doc/portico/licenses/rclone.txt
COPY --from=rclone /rclone/DEPENDENCY-NOTICES.txt /usr/share/doc/portico/licenses/rclone-dependencies.txt
COPY --from=rclone /rclone/ /opt/portico/third_party/rclone/
COPY --from=build /out/portico-server /usr/local/bin/portico-server
COPY --from=web /out/web /opt/portico/web
COPY --from=web /out/release.json /opt/portico/release.json
# Supply the Portico media tools bundle (manifest.json schemaVersion 2) or legacy
# qualified toolchain bundle (see the ffmpeg stage above for where it goes).
COPY --from=media-tools /ffmpeg/ /opt/portico/third_party/ffmpeg/
