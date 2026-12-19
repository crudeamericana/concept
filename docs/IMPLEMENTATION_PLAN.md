# v1 Implementation Plan: Free Loom Desktop

## 1. Proposed Monorepo Structure

Use `pnpm` workspaces + TypeScript end-to-end so shared API schemas, EDL types, and validation rules stay strictly in sync between the desktop app, Cloudflare Worker API, and web viewer.

```text
concept/
├── docs/
│   ├── PRODUCT_SPEC.md
│   ├── ARCHITECTURE.md
│   └── IMPLEMENTATION_PLAN.md
├── packages/
│   └── shared/                 # Zod schemas, API DTOs, EDL types, transcript & tier constants
├── apps/
│   ├── desktop/                # Electron + React + Vite + SQLite + FFmpeg/whisper.cpp sidecars
│   │   ├── src/main/           # Capture, FFmpeg export, SQLite library, AI runner, keychain, S3/R2 upload
│   │   ├── src/preload/        # Typed contextBridge IPC API
│   │   └── src/renderer/       # Recorder HUD, camera bubble window, editor, library, settings
│   ├── api/                    # Cloudflare Workers + D1 + R2 presigning + Stripe webhooks (Hono)
│   └── web/                    # Public viewer web app (React/Vite on Cloudflare Pages)
├── package.json
└── pnpm-workspace.yaml
```

---

## 2. Phased Delivery Roadmap

### Phase 0: Foundation & Technical Spikes (Week 1)
**Goal**: De-risk the hardest OS-specific desktop mechanics before building product UI.

- Initialize `pnpm` monorepo (`packages/shared`, `apps/desktop`, `apps/api`, `apps/web`).
- **Spike A — Cross-platform capture**: Verify Electron `desktopCapturer` + system audio loopback (`ScreenCaptureKit` on macOS 13+, `WASAPI` on Windows) + mic capture.
- **Spike B — Camera bubble & HUD isolation**: Verify `setContentProtection(true)` on floating HUD + preview bubble windows and unified real-time screen + webcam compositing across Full Display, Single Window, and Region modes on macOS Spaces and multi-monitor Windows setups.
- **Spike C — Bundled FFmpeg export**: Package platform-specific LGPL-compatible `ffmpeg` binaries (`darwin-arm64`, `darwin-x64`, `win32-x64`) and verify hardware H.264 encoding (`h264_videotoolbox` / `h264_mf` / `h264_nvenc` + `libopenh264` fallback) with `-movflags +faststart`.
- **Exit criteria**: A minimal Electron harness records 30s of screen + camera bubble + mic + system audio on both macOS and Windows without leaking the HUD and produces a faststart `.mp4` locally.

---

### Phase 1: Local Recording & Library MVP (Weeks 2–3)
**Goal**: Complete offline recording + local library workflow (zero cloud dependency).

- **Recorder HUD & Controls**:
  - Source picker: Full display, single application window, custom region selector overlay.
  - Camera bubble controls: toggle on/off, drag anywhere, small/medium/large size, mirror toggle.
  - Audio controls: mic selector, live level meter, mute toggle, optional system audio toggle.
  - Countdown (3-2-1), Pause / Resume (crash-safe segmented local write), Restart, Stop.
- **Local Library**:
  - SQLite (`better-sqlite3`) persistence + `<AppData>/FreeLoom/recordings/<id>/` storage layout.
  - Auto-generated thumbnail + local playback preview.
  - Library view with search, rename, reveal in Finder/Explorer, delete, and status badge (`Local only`).
- **Exit criteria**: User can record, pause/resume, stop, and immediately replay and manage recordings in the local library.

---

### Phase 2: Instant Sharing, Cloudflare Backend & Public Web Viewer (Weeks 4–5)
**Goal**: End-to-end "record → share → watch → comment/react" loop on the Free tier.

- **Cloudflare Workers API (`apps/api`)**:
  - D1 schema migrations (`users`, `videos`, `comments`, `reactions`).
  - `POST /api/v1/videos/init` (validates free-tier cap: <=1080p, <=500 MB; supports optional `existingVideoId` for link-preserving restores; returns instant `shareUrl` + R2 presigned multipart URLs + thumbnail/transcript PUT URLs).
  - `POST /api/v1/videos/:id/complete` (verifies object via R2 `HEAD` and enforces size cap, marks `active`, sets `expires_at = now + 45d`).
  - `DELETE /api/v1/videos/:id` (authenticated by `owner_device_hash` or user session; deletes R2 object + marks deleted).
  - `GET /api/v1/videos/:id` (returns playback metadata, expiry/uploading state, comments, reactions).
  - `POST /api/v1/videos/:id/comments` & `POST /api/v1/videos/:id/reactions` (with IP rate limiting and XSS sanitization).
  - R2 bucket `freeloom-free` configured with **45-day Object Lifecycle Rule** + **24-hour abort incomplete multipart uploads** rule + daily Worker cron to mark expired/abandoned rows in D1.
- **Desktop Share Flow**:
  - One-click **Share** → exports faststart MP4 (capped at 1080p for Free) → uploads `thumbnail.jpg` first, then multipart MP4 with progress & retry.
  - Instant hash link copied to clipboard immediately + QR code modal.
  - Library status badges updated (`Uploading`, `Free hosted · 45d left`, `Expiring soon`, `Expired`).
- **Public Web Viewer (`apps/web`)**:
  - Edge Pages Function injecting OpenGraph tags (`og:title`, `og:image`, `og:description`) for rich Slack/Discord/GitHub unfurls + `X-Robots-Tag: noindex, nofollow`.
  - Zero-account video player (`0.75x`–`2x` speed, PiP, keyboard shortcuts) + live "uploading in progress" auto-polling state.
  - Timeline markers for comments and emoji reactions.
  - Timestamped comments (display name saved in `localStorage`) + emoji reaction bar.
  - Clean expired-video state & abuse report endpoint.
- **Exit criteria**: Recording shared from desktop unfurls cleanly in chat apps, opens immediately in any mobile or desktop browser, streams smoothly, and supports live comments/reactions.

---

### Phase 3: Local Editing (Trim, Cut, Speed) (Week 6)
**Goal**: Fast, non-destructive local editing before sharing.

- Non-destructive `project.json` Edit Decision List (EDL).
- Timeline UI with waveform preview:
  - Trim start / end handles.
  - Split & cut out middle segments.
  - Basic playback speed selector (`0.75x`, `1x`, `1.25x`, `1.5x`, `2x`).
  - Undo / redo history.
- Instant preview skipping cut segments in the renderer.
- FFmpeg filtergraph compiler using `-filter_complex_script` (with 15–25ms audio crossfades and batched concat for >40 segments) translating `keepSegments` + `speed` into a clean faststart `.mp4` on export/share.
- **Exit criteria**: User can trim ends, cut multiple mistakes in the middle, bump speed to `1.25x`, preview instantly, and export/share the edited video with clean A/V sync and zero audio clicks.

---

### Phase 4: Optional On-Device AI Pack (Weeks 7–8)
**Goal**: Fully local, zero-cloud-cost transcript, edit-by-transcript, filler/pause cleanup, audio cleanup, and auto title.

- **AI Model Manager UI**:
  - Opt-in downloads with size display, progress bar, pause/cancel, SHA-256 verification, and one-click uninstall.
- **Speech-to-Text (`whisper.cpp` sidecar)**:
  - Extract 16kHz mono WAV via FFmpeg → run `whisper.cpp` (`ggml-base.en` / `ggml-small`) with `--dtw` word-level timestamps → save `transcript.json`.
  - Upload `transcript.json` alongside video on share so the web viewer displays synced captions & clickable transcript.
- **Edit-by-Transcript + Filler/Pause Removal**:
  - Transcript editor synchronized with timeline: selecting and deleting words creates cut intervals in `project.json`.
  - Automatic detection of filler words (`um`, `uh`, etc.) and long pauses (`> 1.2s`) with one-click "Remove all" or per-item toggle.
- **Audio Cleanup**:
  - Toggleable RNNoise (`arnndn`) + `highpass` + `loudnorm` pass in the FFmpeg audio chain (applied to mic track).
- **Auto Title**:
  - Instant extractive heuristic title fallback + optional local `Qwen2.5-0.5B-Instruct` (`llama.cpp` sidecar) for smart concise titles.
- **Exit criteria**: With Wi-Fi turned off after downloading models, user can transcribe a recording, delete filler words/pauses via transcript, clean up mic noise, auto-title, and export cleanly.

---

### Phase 5: BYO Storage & $10/mo Paid Hosting (Week 9)
**Goal**: Complete the three-tier storage & monetization model.

- **BYO Storage (R2 / S3 / B2 / Custom S3)**:
  - Settings wizard with provider presets + copyable CORS snippet.
  - Store credentials strictly in OS keychain (`safeStorage`); never send secrets to backend.
  - "Test Connection" validator (writes tiny probe object, verifies public HTTPS `HEAD`, `Range: bytes=0-0` `206`, and `GET` CORS headers, then deletes probe).
  - Direct-to-user-bucket multipart upload + `POST /api/v1/videos/register-byo` (strict HTTPS public-host validation; supports `existingVideoId` for link-preserving migration) so BYO videos get the exact same short link, QR code, web viewer, transcript, comments, and reactions at $0 operator media cost.
- **Paid Hosting ($10/month)**:
  - Lightweight account sign-in (email magic link via Workers + Resend/Postmark) — optional for Free/BYO, used for Paid Hosting.
  - Stripe Checkout ($10/month recurring) + Stripe Customer Portal + webhook syncing `users.plan` (`paid` / 30-day `grace` / `free`) and `storage_used_bytes` in D1.
  - Unlock `freeloom-paid` permanent R2 bucket (with 24h incomplete-multipart abort rule) and **2K (1440p)** export profile.
  - Upgrade & exit paths: one-click "Move to Permanent (Paid or BYO)" for existing local/free videos, plus zero-breakage Paid → BYO migration during the 30-day cancellation grace period.
- **Exit criteria**: User can configure their own R2/S3 bucket and publish a permanent link with $0 hitting our R2; another user can subscribe to the $10/mo plan and publish a permanent 2K video.

---

### Phase 6: Packaging, Signing & v1 Launch Readiness (Week 10)
**Goal**: Ship trustworthy, auto-updating installers for macOS and Windows.

- **Installers & Auto-Updates**:
  - `electron-builder` packaging for macOS (`.dmg` universal or `arm64`/`x64`) and Windows (NSIS `.exe`).
  - Apple Developer ID signing + notarization (required for smooth macOS screen/camera/mic permission prompts).
  - Windows Authenticode code signing (avoids SmartScreen warnings).
  - Auto-updater wired to GitHub Releases or Cloudflare R2 release bucket.
- **Permissions UX**:
  - Guided first-run permission onboarding for macOS Screen Recording, Camera, and Microphone (with direct deep links to System Settings).
- **QA & Release Verification Matrix**:
  - macOS Apple Silicon (macOS 14/15) & Windows 11 x64.
  - Multi-monitor DPI scaling (Retina + 1080p mixed setups).
  - Long recording reliability test (30-minute capture + pause/resume + kill/recovery test).
  - Expired link handling, uploading-in-progress link test, offline AI test, BYO CORS failure recovery, Stripe webhook cancellation grace period.

---

## 3. Key Technical Risks & Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| **macOS & Windows system audio quirks** | Users expect system audio to "just work" without installing virtual audio drivers (BlackHole / VB-Cable) | Rely on native macOS 13+ `ScreenCaptureKit` & Windows `WASAPI` loopback in modern Electron; validate in Phase 0 before writing UI. |
| **FFmpeg GPL redistribution constraints** | Bundling a GPL `libx264` FFmpeg build imposes GPL obligations on the desktop app | Bundle an **LGPL FFmpeg build** using OS hardware encoders (`h264_videotoolbox`, `h264_mf`/`nvenc`/`qsv`) + BSD `libopenh264` fallback (or adopt a GPL-compatible desktop license). |
| **A/V drift or audio clicks on multi-cut edits** | Audio slips out of sync or pops after removing 30+ filler words/pauses | Normalize timestamps (`setpts`/`asetpts`), pass filtergraphs via `-filter_complex_script` with 15–25ms `acrossfade`, batch >40 cuts, and validate with automated sync checks. |
| **Free-tier storage & orphaned upload abuse** | Bots or abandoned multipart uploads inflate R2 storage | Enforce 45-day R2 lifecycle expiry + 24-hour abort-incomplete-multipart rule, 1080p/500 MB server-verified cap, per-device/IP quotas, optional Turnstile challenge, and fast takedown. |
| **Large desktop download size** | Bloated installer hurts adoption | Keep base app lean (~120 MB) by excluding AI models from the installer and downloading optional open models on demand. |
| **BYO user misconfiguration (CORS / private bucket)** | Uploaded BYO video or transcript fails to load in web viewer | Provide provider presets (R2/S3/B2), a one-click "Test Connection" validator checking `HEAD`, byte-range `206`, and CORS, plus copy-paste CORS JSON. |
