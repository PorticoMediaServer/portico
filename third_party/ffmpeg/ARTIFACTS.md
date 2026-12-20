# Installer qualification inputs

Installers consume an engine artifact independently of the server commit. They
never compile FFmpeg. `artifacts.lock.json` contains accepted pins and rejected
candidate evidence. An empty `engines` object means native installer tests are
blocked; a successful planner or control test does not qualify an installer.

Only qualification inputs are supported here. No final installers are uploaded.
Real engine releases and Portico release entries require the maintainer's
separate approval. Existing release signatures and verifiers are unchanged.

An accepted entry is keyed by target (`windows-x64`, `windows-arm64`,
`macos-arm64`) and records:

- `target`, `kind: portico-engine`, `purpose: qualification`, `engineSourceSHA`;
- `name: ci-intermediate-ffmpeg-TARGET-ENGINE_SHA-NOT-FOR-USE`;
- `archiveSHA256`, `bundleManifestSHA256`, `sourceArchiveSHA256`,
  `licensesSHA256` (SHA-256 of the sorted compact JSON map of licence paths to hashes);
- UTC `createdAt` and `expiresAt`, no more than 14 days apart;
- `origin`: `kind: github-actions`, `repository: PorticoMediaServer/portico`,
  numeric `runId`, `runAttempt`, and `artifactId`.

The exact Actions ZIP contains `README.txt`, `engine-receipt.json` and `bundle/`.
README is exactly `Qualification engine intermediate; NOT-FOR-USE; not a Portico release.`
with a final newline. The receipt records `schemaVersion: 1`, `name`, `target`,
`engineSourceSHA`, and `release: false`. The normalized bundle contains its
unchanged `toolchain-manifest.json`, executables, corresponding source archive,
contracts, provenance and licence texts. The source archive retains dependency
snapshots, recipes, patches and build scripts, including the checked disc source.
Full corresponding source and licence review precedes accepting a pin; intake
checks the known provenance inventory and exact hashes. Intake is not native
engine or compiler qualification.

Windows source inventory follows the generated target Dockerfile: every selected
dependency recipe and its exact command-hash source snapshot must be present.
The complete builder tree, including scripts disabled for that target, remains
in corresponding source; disabled stages do not require unused source downloads.
Before using those mounts, intake checks `source-build-receipt.json`, which must
be hashed by the externally pinned bundle manifest. It records schema version 1,
`release: false`, the target and pinned engine source SHA, `dockerfileSHA256`,
`sourceArchiveSHA256`, `configureScripts` (source-archive paths to SHA-256s), and
`recipeTreeSHA256`. The latter hashes the sorted compact JSON map of all recipe
files (`kind: file`, `sha256`, permission `mode`) and symlinks (`kind: symlink`,
`target`, permission `mode`), relative to `recipe/`; directories are omitted.
All nine engine/configuration/source-preparation scripts listed in intake are
required. Removing a stage and its source, or changing a script, cannot rewrite
the manifest-sealed build history. Intake never executes bundled build scripts.

Local consumption uses a copy of the exact locked Actions ZIP, with no GitHub
environment variables. From a dedicated worktree, with on-disk scratch:

```sh
python3 scripts/plan-packaging.py --context local --evidence /absolute/scratch/evidence
python3 scripts/fetch-engine.py --target windows-x64 --purpose qualification --archive /absolute/engine.zip --output /absolute/scratch/engine
python3 scripts/ci-unsigned-payload.py windows-x64 --context local --engine /absolute/scratch/engine --work /absolute/scratch/payload --evidence /absolute/scratch/evidence
```

The final command requires matching native OS/architecture, performs the existing
feature/disc/recipe gates, then builds the actual server/web and pinned rclone,
NSIS/portable ZIP or app/PKG/DMG. A local run never pretends to be GitHub Actions.
On shared build hosts, use the project's heavy-job lock for builds and hold a
separate slot for the Windows VM's entire powered lifetime. No install is implied
by construction; the receipt lists installation, sealed startup and OS signing as
unexercised. A Windows x64 VM does not qualify ARM64 execution.


Portico follows pinned Jellyfin8.1.3-1's SVT-AV1 choice instead of rav1e.
Every BtbN target removes the exact pinned rav1e stage before graph generation
and explicitly disables librav1e; SVT-AV1 and required libdovi remain enabled.
The old rav1e Cargo resolution, vendor builder and committed lock are removed.
Mac already skips rav1e. Corresponding source still keeps every other enabled
stage and its exact snapshot; the sealed graph/recipe/script receipt checks
remain in force. Hosted controls generate all four BtbN targets and inspect
both Mac final configure option sets, without claiming actual compilation.


## Preserved compiler inputs

`compiler-images.lock.json` records exact upstream and Portico mirror OCI indexes
for Linux x64, Windows x64 and Linux ARM64, including every platform descriptor,
BtbN's producing source commit and the job that published the exact digests.
The Linux x64 source builder pulls only its recorded Portico mirror; it has no
upstream/latest fallback. Windows and Linux ARM64 mirror entries are retained
for their corresponding hosted compiler adapters; their current cold source
builds are not silently changed by adding these entries.

The separate compiler-custody workflow inspects installed metadata without
compiling media. Only its main-branch manual preservation job can write packages.
Skopeo copies all manifests with preserve-digests, and the receiver rechecks the
index and each child manifest. Existing differently hashed destination tags are
refused. If registry preservation fails, an exact, checked OCI-layout archive is
retained as NOT-FOR-USE evidence for attachment to the engine release and a
reviewed transport pin; the code never substitutes another image. Copying an
index does not grant corresponding-source, compiler or engine qualification.
The copy utility's actual version is recorded; it cannot change accepted bytes.

The local Windows x64 producer is separate from installer consumption:

```sh
python3 scripts/build-engine.py windows-x64 --state /absolute/owned/on-disk-state
python3 scripts/assemble-engine.py windows-x64 --raw /absolute/owned/on-disk-state/raw-ID/engine.zip --recipe /absolute/owned/on-disk-state/recipe --build-report /absolute/owned/on-disk-state/report.json --output /absolute/fresh/engine-construction
```

Run from a clean committed checkout; assembly must use that same source commit.
The producer acquires `portico-heavy D-engine` itself. Run long jobs in a
transient user service so a terminal restart cannot cancel them. State retains
source archives, incremental reports and an owned bounded BuildKit cache.
Independent dependency failures aggregate; failed prerequisites block their
descendants. The final compile uses the pinned recipe's exact expanded payload
inside that graph, with a fresh output export and unchanged GPLv3 configuration.
For a repeat-build control, `--rebuild-ffmpeg` forces the final engine stage to
compile again while retaining dependency caches. Each invocation retains a fresh
raw archive and report; compare the actual executable hashes from two fresh
compiles. A cache hit alone is not repeat-build acceptance.

The hosted Windows producer requests --repeat-compiles: both terminal FFmpeg
and portico-disc compiles force BuildKit's portico-ffmpeg stage to execute,
while compiler/dependency layers remain reusable. Two fresh export directories
must have the same actual three executable hashes and sealed source archive;
the first export and source are rechecked after round two. repeat-build.json
survives the raw package and bundle seal, and the producer retains the exact
compiler image, consumed Dockerfile and both compile-log hashes. This does not
grant compiler/runtime-source, native, installer or release acceptance. Source
controls are transport/refusal fixtures; actual repeated compilation must be
proved by the next naturally required hosted Windows build, without restarting
an otherwise usable development run solely for this receipt.

The Linux ARM hosted producer also requests two terminal compiles. It records
the actual completed native ARM dependency image ID once, then passes that
immutable digest to both fresh BtbN build containers. Fresh raw archives and
separate exports must match all three executable/source hashes; source and
first-round bytes are rechecked after the second. The sealed repeat record
contains the image ID and both raw-archive/compile-log hashes. Compiler source,
native runtime and release acceptance remain separate holds. Source controls
use declared inert archives and producer fixtures; real ARM compilation is
proved only by the next naturally required engine run, without restarting an
existing development build for metadata.

The Dockerfile is hashed after final generation, copied to a content-addressed
read-only file outside the recipe tree, and re-hashed. Docker consumes that copy;
both the original and copy are checked around every build. Assembly seals its
captured hash, recipe tree,
configure-script hashes, source archive and engine commit. Compiler runtime
sources/notices come from the completed image used by the build and remain
required on cache hits. Normalization preserves the existing source-build
receipt in the manifest. Neither construction nor intake grants native engine,
ABI, repeat-build, installer or release acceptance; run the existing native gates
on matching hardware before proposing any accepted engine pin.

Notice collection by filename is a convenience and is not an exhaustive legal
inventory. The complete corresponding source ships alongside the collected texts.


## Hosted cold toolchain runs

`ffmpeg-toolchain.yml` starts Windows x64, Linux x64/ARM64 and native macOS
ARM64 builds in parallel. Mac uses macos-15. Windows ARM64 is deferred. The initial workflow deliberately
measures cold builds before adding cross-job checkpoint caching. Its branch-only
push trigger bootstrapped the first run and is now removed. New runs use manual dispatch.
There is no publisher or release pin in this slice.

The explicit GitHub context checks the repository, workflow, hosted runner,
branch, exact checkout SHA and run/attempt. It does not call portico-heavy or
claim a local host is GitHub. Retained NOT-FOR-USE artifacts include cold phase
and total timings, resource observations, source/compiler receipts, failure logs
and complete constructed bundles with corresponding source and licences. Native
jobs consume only their exact run/target transfer and execute existing gates on
matching Windows/Linux/Mac hardware. Construction and successful native checks
still do not grant compiler, repeat-build, installer or release acceptance.

A later reviewed slice adds a main-only manual publisher, immutable prerelease
assets with latest=false and an exact asset/hash release intake path. Its generated
intake-lock change receives separate review. Existing qualification expiry and
NOT-FOR-USE policy remain unchanged. Local hardware qualification runners remain
isolated per target platform so running engine builds are not interrupted.


All Meson-using engine targets share scripts/requirements-ffmpeg-meson.txt:
Meson1.12.1's universal wheel is installed with require-hashes, only-binary and
no-deps. BtbN base images consume that same file; the immutable Linux compiler
uses an isolated build-tool environment for dependency compilation. macOS uses
its existing private Python environment. Receipts record the requirement/wheel
hashes and actual installed version; wrong-version receipts refuse. Neither the
compiler mirror nor any engine is relabelled by the tool installation.

Cold retries sample filesystem disk pressure every five seconds (short spikes
may be missed) and retain dependency/stage timings. These measurements do not
exist retroactively for the first cold run. A separate read-only PR-context pull
probe checks access to every preserved compiler using the actual PR token and
reviewed main pins. It does not execute PR code with registry credentials.

Windows recipe construction takes its Rust and cargo-c versions from
`third_party/media-engine/sources.lock.json`, currently 1.99.0 and 0.10.26.
The base installs those exact versions, uses Cargo's locked tool resolution,
refuses a different installed version, and retains the resulting tool receipt
with compiler source custody. The rustup bootstrap itself remains a separate
acceptance hold; this version alignment is not a claim of fully pinned bootstrap
inputs. It applies to the next required build, without restarting a running one.
The toolchain's `controlsOnly` dispatch exercises source/refusal tests and skips
both construction and native qualification; it cannot produce an engine.

ARM64 Linux's BtbN recipe also builds the required libdovi from the existing
checked archive, both Cargo locks and complete offline vendor. It uses the
shared C ABI hash and crate/Rust notice collector, preserves its runtime receipt
and notice tree through the static packaging variant, and selects the same
repository Rust/cargo-c versions as Windows. The standalone Linux x64 builder
and Windows default selection remain separate. This functional dependency
addition does not establish complete ARM compiler-source or native media
acceptance; those remain explicit qualification gates.

The ARM Rockchip stages are explicit dependencies of BtbN's final image.
Their original Jellyfin source commits and required feature flags are unchanged;
source download alone cannot prove that a stage was compiled or merged into the
prefix. The hosted source-only control uses the real pinned recipe/generator,
checks both stage mounts and final-prefix copies, and removes the two roots as
a negative control. It compiles no dependency and grants no engine acceptance.


Hosted dependency caches are optional build inputs, never qualification evidence.
The dedicated manual toolchain workflow writes BuildKit registry caches for the
Windows and Linux ARM64 dependency graphs (mode=max), and GHCR OCI artifacts
carrying content-addressed prefix deltas for native Linux/macOS plus the exact
Windows/ARM source snapshots. Production engine payloads never use Actions cache
save/restore; only the main-only migration reads old payloads, and tiny proof
fixtures may still use Actions caches.
Each stage binds its source pins, checked recipe and helpers, actual compiler/SDK,
flags and parent outputs. A rolling registry hint may supply unchanged layers;
BuildKit still validates the operation and input digests. Prefix deltas verify
all OCI blobs, restored file hashes and modes, contained links and the complete
resulting inventory before reuse. Original corresponding sources, licence files
and stage receipts travel with the cached outputs. Partial or failed stages are
never recorded as successful hits. Cache restoration does not accept an engine
or replace source, feature, architecture, native or repeat-build gates.

FFmpeg configure and packaging changes do not invalidate unrelated dependency
stages. Terminal FFmpeg compilation stays outside the registry/prefix cache;
each implemented repeat round executes fresh against the same checked dependency
outputs. Mac's second terminal compile remains a separate acceptance item. The
cache-only hosted controls compile tiny sentinel libraries, import caches on
independent builders/runners, test input invalidation and execute two fresh
terminal links. They measure cache transport rather than a full-engine speedup.

Cache readers and transport planning require an explicit development build context;
missing, qualified, release and publisher contexts refuse before cache I/O or
registry arguments. Only the development build/control jobs set this capability.
There is no publisher in this workflow; a later qualified/release producer cannot
consume these caches. Cache-enabled development output remains NOT-FOR-USE.

The native macOS libdovi stage uses the same checked source archive, both Cargo
locks, C ABI header hash and shared crate/Rust notice collector as the other
platforms. `native-rust-tools.lock.json`, sealed through the source lock, selects
Rust compiler/Cargo/standard-library components and matching library source
from one exact official distribution manifest, plus the exact cargo-c crate and
its Cargo.lock. Tools install in a private prefix outside the source recipe;
complete libdovi and cargo-c registry vendors, original archives/locks and Rust
library source stay in corresponding source. Both builds run locked and offline
after source preparation. The receipt records the actual native compiler/target,
tool executable hashes and linked-runtime archive inventory; these build records
do not themselves establish native media or final engine acceptance.

Mac's required ZVBI uses the same Git commit as the existing pinned BtbN ZVBI
stage. A private source-built GNU gettext0.26 supplies its autoreconf tools;
the exact official source archive SHA-256 is in the sealed Mac extras lock.
No gettext runtime is added to the engine, and ZVBI retains static/PIC builds
with X, DVB, BKTR, NLS and proxy support disabled as in the checked BtbN recipe.
The complete tool/library sources and actual tool receipt remain in the source
archive. The source lock's Meson version now matches the shared1.12.1 wheel and
media-engine pin; a producer control refuses drift among those inputs.
The real wheel installation control is explicitly enabled in hosted tool jobs;
the general Python fixture suite stays offline.

Linux x64 libdovi also uses this private pinned Rust/cargo-c implementation,
not the preserved C compiler image's nightly Cargo setup. Its complete cargo-c
vendor, original lock/archive and matching Rust library source are retained
with a checked per-file inventory. The preserved C compiler digest stays the
same. Cargo runs with a private home and explicit target; target-only RUSTFLAGS
select the cross-linker while host build scripts/proc-macros use native cc.
Before libdovi, a real locked/offline fixture builds a host build script, host
proc-macro and target executable, records both linker invocations and executes
the binary. This control and the actual compiler hashes are receipts, not final
engine, ABI, hardware or compiler-source qualification. The dependency-only
workflow proves this boundary without rebuilding FFmpeg for custody alone.

Mac normalization carries only the already-selected Vulkan loader, MoltenVK
and their ICD. Loader aliases are copied as regular bytes; all non-system
Mach-O loads resolve to the contained selected libraries and all architectures
must exactly match the target. Owned install names/rpaths and the ICD library
path become bundle-relative before hashes and the engine manifest are sealed.
macos-runtime-build.json records original and rewritten hashes/load commands;
the native verifier independently rechecks the resulting closure. A native
fixture deletes its original prefix and executes from an unrelated directory
with loader/Vulkan overrides unset. This proves relocation of real Mach-O
libraries, not a physical Vulkan device or automatic driver discovery in every
application layout. App signing/notarisation must follow these rewrites; a later
signature changes sealed bytes and belongs in the app's reviewed seal flow.
This engine stage uses no signing identity, account or credential.

The pinned MoltenVK generic Mac target can produce a universal arm64/x86_64
dylib. For that selected library only, the packer extracts exactly the engine
target's native slice before rewriting load paths and sealing. It records the
original universal hash/architecture set and the selected slice hash. A missing
target, unknown architecture, wrong-only library or mixed Vulkan loader still
refuses; the final verifier requires one exact native architecture everywhere.
A real two-slice native fixture executes the selected chain after deleting its
original prefix. This adds no source, feature, tool or signing identity.

The Mac shaderc stage selects the existing shaderc_combined pkg-config module,
as the pinned BtbN stage does, and includes its system libc++ link dependency.
It retains the original combined module unchanged, records both metadata hashes
and the actual pkg-config flags in corresponding source, and adds no shared
shaderc runtime. The real Mac runtime audit must still show no external shaderc
load; metadata controls alone are not a library compilation or engine proof.

Mac source checkout retains the exact reviewed Git object SHA. When that object
is an annotated tag, HEAD must equal the commit peeled from that exact object;
no floating tag name or fallback is used. Corresponding source records the
original object, object type, checked-out commit and repository. A different
existing checkout is refused. This changes no source pin or selected bytes.

Mac extras execute in an unconditional subshell: their strict options, build
directory and tool environment do not leak into Homebridge's remaining code,
and their nonzero status still stops the parent. The final FFmpeg download is
replaced with the already checked, post-series patched source archive, copied
read-only under its SHA-256 filename. Its receipt binds the archive to the exact
source lock; absence or mutation refuses before any upstream download. The
recipe, receipt, original prepared archive and checking script remain in full
corresponding source. A hosted control runs the actual pinned download function
against an inert prepared-source sentinel and proves there is no fallback.

Failed Mac packing can retain `engine-prepack-<target>-<sourceSHA>-NOT-FOR-USE`
for **one day**. This is an opaque tar of the compiled prefix and complete
corresponding-source archive, plus the checked contract inputs. Its separate
receipt records the exact run/source/target, original prefix, file inventory,
source/input hashes and tar hash/size. Contained file symlinks and contained framework directory aliases (including
Versions/Current and Resources) are stored relative without dereferencing. External
links, cycles, other directory aliases and special files are refused. Capture is atomic and rechecks
inputs after writing. It runs only after all three tools and corresponding source
exist; a capture failure never hides the original build failure. This recovery
input is unqualified, unreleased and not ready for publication. It is not an
engine intake artifact. A future repacker must verify the exact artifact and
receipt hashes and restore safely before running normal packing and native gates;
this slice does not add a repacker or waive those gates.

The working Mac recipe retries the **same URL** at most five times, with a
15-second limit per attempt and 5/10/15/20-second backoff (125 seconds maximum
network/backoff budget). It never substitutes a mirror or floating source.
Archive pins in the sealed Mac extras lock are checked before extraction for
both newly downloaded and cached files; zlib 1.3.1 is pinned for this retry.
The remaining legacy Homebridge archives are not yet all pinned. **All Mac
sources pinned** is a required publication condition: a qualified Mac engine
cannot be published until the complete archive table has upstream hash checks
where available, unpinned downloads refuse, and publication preflight enforces
that condition. Working build success does not satisfy it. Complete pinning and
source caching follow the first green engine set.
Read-only release receipt preflight uses one explicit source SHA/run/attempt,
the four required targets. It checks the actual
construction/native target receipts, fixed qualifier hashes/report bytes,
manifest contract/source digests and any retained repeat-build metadata. Compiler acceptance
must be explicit; the current native receipt's false value remains a hold.
Native evidence retains small sealed manifest/repeat metadata separately when
available; its absence does not stop app/media testing. Receipt inspection
always reports qualified=false, release=false and readyForPublication=false.
Exact artifact intake and complete binary/source/licence verification still
precede any separately reviewed main-only release writer.

`stage-engine-release.py --locator FILE --output FRESH_DIRECTORY` performs only
read-only byte intake. The locator names repository, sourceSHA, runId,
runAttempt and targets; each of the four mandatory targets
has product/native entries containing exact artifactId and sha256. It requires
the completed successful main workflow-dispatch attempt of ffmpeg-toolchain.yml,
matching artifact metadata, SHA-256, attempt creation window and at most14-day
unexpired retention. It never discovers a latest run or falls back to another
artifact. Original ZIP/API responses survive under actions/, extracted files
under inputs/TARGET/product and inputs/TARGET/native, and an intake.json receipt
always says qualified=false, release=false, readyForPublication=false. Run the
separate receipt inspector with --inputs FRESH_DIRECTORY/inputs; full bundle,
corresponding-source, licences and compiler validation still remain necessary.
This script neither executes artifact contents nor grants write permissions.

The supported engine set is Linux x64/ARM64, Windows x64 and macOS ARM64.
Repeat compilation is a later goal, not a publication prerequisite. If present,
repeat evidence remains hash-sealed and checked. Compiler acceptance and complete
Mac archive pins remain publication holds.

Development BtbN runs retain the exact `.cache/downloads` snapshots in a separate
GHCR OCI artifact, including after failure. Restore checks every snapshot against its
retained SHA-256 inventory; the command-hash filename still selects the snapshot.
This preserves the original archive bytes rather than rebuilding nondeterministic
tars. Registry stages still hash those bytes and the actual compiler/recipe inputs.
Source download cache hits, dependency stage receipts and BuildKit logs remain in
evidence. Every branch reads the same main-produced registry payloads; branch
names never salt their content keys. Weekly runner image labels do not salt the cache;
actual compiler/SDK/tool hashes still do. No qualified/release path reads these
caches. The configure/graph controls precede any compiler job, and the actual
configure macro checks precede FFmpeg make. Failed-job reruns retain the original
producer attempt separately from the current native qualifier. Windows assembly
has a ten-minute floor and compiler execution reserves that time within its job.

The initial BtbN source caches are seeded from explicitly pinned, not-for-use
artifacts for their own target: Windows artifact 13105206141 and Linux ARM64
artifact 13092526098. Each retains its exact source snapshot bytes; even common
dependencies can have different tar metadata between the two original builds.
The seed checks the original Actions identity, ZIP digest, transfer, manifest
and corresponding-source archive hashes. It extracts only regular command-hash
named files immediately inside recipe/.cache/downloads; duplicates, links and
escapes refuse. It never executes or reuses a binary, never changes intake locks,
and records original producer and current seed identities separately. Both BtbN
targets may use matching source command names; absent or changed commands still
run their pinned downloader. This does not manufacture a Mac/Linux prefix cache.

New BtbN snapshots are packed deterministically at their original tar boundary:
name order, locked SOURCE_DATE_EPOCH, numeric owner/group zero, GNU tar format
and single-thread xz. This avoids an extra unpack/repack pass. Already seeded
snapshots remain byte-identical to their original producer and registry keys;
they are never silently rewritten for metadata normalization. A real archive
control varies file order/timestamps and checks equal output hashes, original
file bytes, executable modes and symlink targets.

Windows jobs set and print core.autocrlf=false and core.eol=lf before the fresh
checkout. replayRunId selects only the explicitly pinned producer run; it is a
development native-only mode and reports replay=true. Exact artifact/source
hashes, retention, source custody and checked-contract equality still apply.
The original Windows replay passed all native gates in41382965887; changed
contracts continue to refuse rather than bypassing a new requirement. Same-run
attempt retries separately retain their original producer and qualifier attempts.

Native gates require a successfully constructed artifact for their own target.
A failed target with no product is excluded by the exact-artifact planner; another
target's failure does not discard a successful target's native proof. The static
source/configure graph gate runs before dependency compilation. Actual effective
config.h checks run immediately after configure and before FFmpeg make; a cold
dependency prefix must exist before configure can probe its libraries.

Production dependency transport keys contain the target, actual compiler/SDK
identity and dependency pin/recipe hashes; save keys add the completed checkpoint
content hash. Branch names, run IDs, attempts and image-version labels are absent.
An unchanged checkpoint is not saved again. A partial failed build gets a new
content key only when another stage/source completed; incomplete captures are
excluded. A same-compiler fallback can recover unchanged stages after a pin edit,
while every individual stage still validates its exact inputs before reuse.
Source-snapshot save keys likewise use their exact inventory hash.

The initial shared seed ran on main. The main-only cacheMigrationOnly dispatch
moves its retained Actions payloads to ghcr.io/porticomediaserver/ffmpeg-payload-cache-<target>.
It selects the latest main entry per target, restores it on the matching runner,
checks all source inventories or stage OCI blobs, pushes with hash-pinned ORAS,
and re-downloads by resolved manifest digest. Only a successful full inventory/
bytes/modes round-trip permits deleting that target's obsolete engine Actions
entries. Unrelated CI caches are never selected. The final budget check requires
engine Actions usage below 1 GiB even if one migration target is missing; the
repository's fixed 10 GB budget is shared. A missing native checkpoint remains
an explicit failed migration target and never enables a cold compiler job.
If a source Actions entry was evicted, migration first checks GHCR, then uses
the existing exact-id/hash source-only artifact seeder. It never re-resolves or
rewrites the original snapshots. An evicted native prefix with no registry copy
refuses; migration cannot recreate it and never launches a compiler.

The cache-tools.lock.json pins ORAS 1.3.6 official Linux x64/ARM64 and macOS ARM64
archives by SHA-256, verified before extraction; its Apache-2.0 licence stays
with the tool. The tool and disposable registry credentials are outside engine
bundles. Credentials never enter cache payloads or evidence. Production payload
writes are main-only, with packages:write; the separately named tiny fixture
packages exercise actual push/pull from branch controls. All readers/writers
require the explicit development context and refuse qualified/release producers.

An immutable content tag binds the target/kind, compiler namespace, dependency
input key and checkpoint inventory. Mutable input/compiler tags are hints only:
a reader resolves one to a digest before pulling, checks the OCI manifest's exact
two-file inventory and both layer hashes, then validates bounded, link-free tar
members and original stage/source receipts. Restore is atomic; individual stage
input/output checks remain authoritative. Unchanged payloads skip save.
Descriptor annotations requesting ORAS automatic unpacking, external blob URLs,
named config files and subjects are refused before invoking pull; only the two
plain files reach the bounded tar reader.
Native Linux/Mac builds refuse a missing compatible checkpoint by default; an explicitly
approved cold population can set allowColdDependencies=true. A cache hit still
does not qualify or seal an engine, and final FFmpeg compilation stays fresh.

The immediate libplacebo workaround retries only its exact recursive submodule
update five times with total backoff 120 seconds, without remote-tracking updates
or alternate URLs. Its stage body alone changes; the preceding 61 Mac stages'
input contracts remain unchanged. Offline source preparation is tracked in
https://github.com/PorticoMediaServer/portico/issues/319.

Development native replays use only the exact reviewed run/target/artifact IDs,
ZIP hashes, source identities, contracts and <=14-day windows recorded in
development-native-replays.json (or the original Windows-only fixture pin).
Original producer and current qualifier stay separate, replay=true, release=false.
The native planner fetches paginated API JSON without combining gh --slurp and
--jq; a hosted control runs the actual fetch and planner CLI against its real run.
