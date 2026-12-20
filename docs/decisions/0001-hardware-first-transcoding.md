# 0001: Hardware-first, display-capped live transcoding

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Portico competes with established self-hosted media servers such as Plex and Jellyfin. Real-world home servers commonly run on modest CPUs paired with hardware video encoders (Intel Quick Sync, VAAPI, NVENC, Apple VideoToolbox, MediaFoundation/AMF), serving libraries that mix 4K 10-bit HDR/Dolby Vision remuxes with 1080p/720p clients and mobile screens.

Earlier planner behavior could prefer a software 10-bit encoder (such as `libx265` or `libsvtav1`) over an available 8-bit hardware encoder, or transcode at full 4K source dimensions even when the requesting device reported a smaller display. On typical home hardware that caused real-time playback stalls, excessive CPU saturation, and unnecessary bandwidth consumption.

## Decision

1. **Zero unnecessary transcoding.** Direct Play and Copy Remux always take precedence when the client supports the stream. Display geometry never forces a transcode and never caps Direct Play or Copy Remux.
2. **Strict three-tier encoder selection for live transcoding** (`chooseVideoOutput` in `server-next/internal/streaming/conversion_targets.go`):
   - **Tier 0 — Qualified hardware encoders:** Any working hardware encoder that reaches the client always outranks software encoders.
   - **Tier 1 — Non-AV1 software encoders:** When no hardware encoder reaches the client, software H.264/HEVC (`libx264` / `libx265`) always outranks software AV1.
   - **Tier 2 — Software AV1:** `libsvtav1` / `libaom-av1` is a last resort used only when neither hardware nor software H.264/HEVC can reach the client.
3. **Orientation-matched display ceiling** (`displayConversionBox` and `conversionBox` in `server-next/internal/streaming/conversion_dimensions.go`):
   - When video is being transcoded and the client reports display geometry, output dimensions are capped to the display's orientation-matched bounds (matching portrait/landscape to the source's effective dimensions after rotation and pixel aspect ratio) in addition to codec and quality-target bounds.
   - Transcode target bitrates are sized from the display-capped output geometry rather than an uncapped 4K source.
4. **Accurate HDR and tone-mapping behavior:**
   - Within a tier, 10-bit HDR output is preserved whenever the display supports the source's HDR range (or HDR10 fallback for Dolby Vision) and HDR preservation is allowed.
   - When an 8-bit hardware encoder wins on an HDR source and tone mapping is enabled and available, Portico tone-maps cleanly to 8-bit SDR rather than falling back to CPU-bound software HDR encoding.
   - When tone mapping is disabled or unavailable on an HDR-capable display, an HDR-preserving pass runs across all tiers before any SDR fallback so the viewer never receives unmapped, washed-out PQ/HLG video while an HDR-capable encoder exists.

## Consequences

- **Positive:** Live transcoding stays real-time on typical home-server hardware, avoids multi-core software stalls when GPU acceleration is available, and avoids wasting encode work and bandwidth beyond what the client display can show.
- **Tradeoff:** On an HDR display served by an 8-bit-only hardware encoder with tone mapping enabled, Portico prefers real-time hardware SDR (tone-mapped) over stalling in software 10-bit HDR. Users who want HDR preserved over hardware speed can disable tone mapping or use hardware with 10-bit encode support.
- **Verification:** Enforced by `server-next/internal/streaming/plex_jellyfin_transcode_planner_test.go`, `conversion_targets_test.go`, and the golden table in `server-next/internal/streaming/testdata/conversion_choices.txt`.
