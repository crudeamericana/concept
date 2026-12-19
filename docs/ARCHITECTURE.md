# Technical Architecture: Free Loom Desktop

## 1. Architectural Principles

1. **Local-first by default**: Recording, editing, library storage, and AI processing happen entirely on the user's machine. Zero cloud compute for transcoding or AI.
2. **$0-egress media delivery**: Video bytes go directly from the desktop client to Cloudflare R2 (or the user's own S3/R2 bucket for BYO) via presigned URLs, and directly from R2 to viewers over HTTP range requests.
3. **Zero server-side transcoding**: The desktop app encodes H.264/AAC `.mp4` with `-movflags +faststart` (moov atom at the start of the file) so browsers start streaming immediately with zero cloud transcoding cost.
4. **Hard cost bounds on the free tier**: Automatic expiration (30–60 days), client-enforced + server-verified file size/resolution caps, and lightweight edge metadata keep per-user free cost predictable and tiny.

---

## 2. High-Level System Diagram

```mermaid
flowchart LR
    subgraph Desktop["Desktop App (macOS & Windows)"]
        CAP["Capture Engine\n(Screen + Cam Bubble + Mic + Sys Audio)"]
        EDIT["Local Editor & FFmpeg\n(Trim, Cut, Speed, Faststart MP4)"]
        AI["Optional On-Device AI\n(whisper.cpp, RNNoise, Tiny LLM)"]
        DB["Local Library\n(SQLite + Local Media Dir)"]
        UPLOAD["Direct Uploader\n(Multipart + Resumable)"]

        CAP --> DB
        DB --> EDIT
        AI --> EDIT
        EDIT --> UPLOAD
    end

    subgraph Cloud["Hosted Infrastructure (Cloudflare)"]
        API["Lightweight API\n(Cloudflare Workers + D1)"]
        R2_FREE["R2 Bucket: Free Tier\n(30-60d Lifecycle Expiry)"]
        R2_PAID["R2 Bucket: Paid Tier\n(Permanent, up to 2K)"]
        WEB["Public Web Viewer\n(Cloudflare Pages)"]
        STRIPE["Stripe\n($10/mo Paid Hosting)"]
    end

    subgraph BYO["User BYO Storage ($0 to Operator)"]
        USER_S3["User's Own R2 / S3 / B2\n(Credentials stay in OS Keychain)"]
    end

    VIEWER["Viewer Browser\n(No Account Required)"]

    UPLOAD -- "1. Request presigned URL\n& save metadata/transcript" --> API
    UPLOAD -- "2a. Free upload" --> R2_FREE
    UPLOAD -- "2b. Paid upload" --> R2_PAID
    UPLOAD -- "2c. Direct BYO upload" --> USER_S3

    API <--> STRIPE
    VIEWER -- "Open https://v.domain/<id>" --> WEB
    WEB -- "Metadata, transcript,\ncomments, reactions" --> API
    WEB -- "Stream MP4 (HTTP Range)" --> R2_FREE
    WEB -- "Stream MP4 (HTTP Range)" --> R2_PAID
    WEB -- "Stream MP4 (Public/Custom URL)" --> USER_S3
```

---

## 3. Desktop Stack Decision

### Recommended v1 Stack: **Electron + React/TypeScript + Bundled FFmpeg + Native AI Sidecars**

| Criterion | Electron (Recommended for v1) | Tauri v2 (Rust + WebView) |
|-----------|-------------------------------|---------------------------|
| **Screen + system audio capture** | Built-in `desktopCapturer` + native macOS `ScreenCaptureKit` & Windows `WASAPI` audio loopback (`audio: 'loopback'` in modern Electron) | Requires building/maintaining custom Rust FFI wrappers for macOS `ScreenCaptureKit` and Windows `Windows.Graphics.Capture` + WASAPI |
| **Draggable camera bubble** | Mature frameless, transparent, always-on-top `BrowserWindow` across macOS Spaces & Windows monitors | Viable, but transparent click-through/always-on-top quirks differ between WebKit (macOS) and WebView2 (Windows) |
| **Hardware video encoding** | Bundled `ffmpeg` (VideoToolbox on macOS, NVENC/QSV/AMF on Windows) or Chromium WebCodecs/MediaRecorder + FFmpeg remux | Same (`ffmpeg` sidecar or custom Rust encoder bindings) |
| **Installer / RAM footprint** | ~110–150 MB installer, ~180–250 MB idle RAM | ~15–25 MB installer, ~50–80 MB idle RAM |
| **Time to reliable Windows + Mac v1** | **Fastest** (single Chromium rendering/WebRTC/WebCodecs behavior across OSes) | Slower due to platform-specific capture & webview media differences |

**Architectural safeguard**: Keep all capture, FFmpeg export, SQLite library, OS keychain, and AI inference behind clean IPC service interfaces (`packages/core-types` + Electron main-process workers). That keeps the UI portable if a native/Tauri rewrite is ever justified post-v1.

---

## 4. Desktop Subsystems

### 4.1 Recording Pipeline
- **Display / Window / Region selection**:
  - Enumerate sources via Electron `desktopCapturer.getSources`.
  - For **Region** mode, render a transparent frameless selection frame window on the target display, capture that display/surface, and crop during encoding (or via `RegionCapture` / FFmpeg `crop` filter).
- **Draggable Camera Bubble & HUD Isolation**:
  - Dedicated transparent, always-on-top, frameless `BrowserWindow` for both the **Recorder HUD** (pause/stop/timer) and the live **Camera Bubble** preview so the presenter can see and drag the bubble freely.
  - **Capture isolation & unified compositing**: Enable `win.setContentProtection(true)` on both the Recorder HUD and the live Camera Bubble preview window so macOS/Windows OS capture never leaks the HUD or double-records the bubble. Composite the screen track + live webcam track into the recorded video stream using real-time canvas/WebCodecs compositing guided by the bubble's normalized `(x, y, radius)` coordinates. This guarantees identical circular bubble behavior across **Full Display**, **Single Window**, and **Custom Region** modes.
  - Store webcam bubble shape/size/position preferences locally.
- **Audio Capture**:
  - Mic stream captured via `getUserMedia` with selectable input device, live VU meter, and mute toggle.
  - Optional system audio captured via Electron's `setDisplayMediaRequestHandler` using native loopback (`ScreenCaptureKit` on macOS 13+, `WASAPI` loopback on Windows).
  - Record mic and system audio into separate tracks so **Audio Cleanup** can denoise the microphone track without distorting system audio.
- **Pause/Resume & Crash Safety**:
  - Write recording chunks sequentially to disk in a crash-safe container (`.mkv` or fragmented `.mp4`) under `<AppData>/FreeLoom/recordings/<recording_id>/raw/`.
  - Pausing cleanly finalizes segment `N` and resuming starts segment `N+1`; on stop, segments are concatenated losslessly into the master local recording.
  - On startup, a recovery check detects incomplete raw segments from any prior crash and offers one-click recovery.

### 4.2 Local Library & Non-Destructive Project Model
Each recording lives in its own local directory:

```text
<AppData>/FreeLoom/recordings/<recording_id>/
  ├── raw/                  # Original capture file(s) (never overwritten)
  ├── project.json          # Non-destructive Edit Decision List (EDL): trims, cuts, speed
  ├── transcript.json       # Word-level timestamps + filler/pause markers (if run)
  ├── thumbnail.jpg         # Generated preview frame (also uploaded for link unfurls)
  └── export.mp4            # Cached final H.264/AAC faststart MP4 ready for upload
```

Local metadata index uses **SQLite (`better-sqlite3`)**:
- `recordings`: `id`, `title`, `created_at`, `updated_at`, `duration_ms`, `width`, `height`, `fps`, `local_path`, `size_bytes`, `has_transcript`, `edl_hash`
- `shares`: `recording_id`, `share_id` (public short hash), `storage_tier` (`free` | `paid` | `byo`), `status` (`uploading` | `active` | `expiring_soon` | `expired` | `deleted`), `share_url`, `media_url`, `expires_at`, `uploaded_at`, `remote_key`
- `ai_models`: `model_id`, `kind` (`stt` | `denoise` | `title`), `version`, `sha256`, `local_path`, `size_bytes`, `installed_at`

### 4.3 Local Editing Pipeline (Trim, Cut, Speed, Edit-by-Transcript)
- **Non-destructive EDL (`project.json`)**:
  ```json
  {
    "version": 1,
    "speed": 1.0,
    "audioCleanup": true,
    "keepSegments": [
      { "startMs": 1200, "endMs": 18450 },
      { "startMs": 20100, "endMs": 64300 }
    ]
  }
  ```
- **Edit-by-Transcript**:
  - Transcript words carry `[startMs, endMs]` timestamps from `whisper.cpp` (with `--dtw` token-level alignment for tight word boundaries).
  - Deleting words/sentences or clicking "Remove fillers & long pauses" computes excluded intervals (padded by ~40–60ms margin), merges adjacent exclusions, and updates `keepSegments` in `project.json`.
  - Instant preview in the local player skips excluded ranges in real time without waiting for re-encoding.
- **Export via Bundled FFmpeg**:
  - Always pass cut/speed filtergraphs via `-filter_complex_script <temp_file>` (avoids Windows CLI length limits when filler removal produces dozens of segments) and apply short **15–25ms audio crossfades** (`acrossfade`) at cut boundaries to prevent audible clicks/pops. For very high segment counts (>40 cuts), batch-render intermediate segments before final concat to bound RAM.
  - **Encoder & licensing choice**: Prefer an **LGPL build of FFmpeg** using OS hardware encoders (`h264_videotoolbox` on macOS; `h264_mf` / `h264_nvenc` / `h264_qsv` / `h264_amf` on Windows) with Cisco `libopenh264` (BSD-2-Clause) as software fallback so the desktop app avoids GPL redistribution constraints (unless the desktop app itself is licensed under GPL, in which case `libx264` can be used directly).
  - Applies tier-appropriate resolution/bitrate ceiling during share export:
    - **Free hosted**: max `1080p` @ 30fps, target ~2.5–3.5 Mbps, AAC 128 kbps.
    - **Paid hosted**: max `1440p` (2K) @ 30/60fps, target ~5–8 Mbps, AAC 160 kbps.
    - **BYO**: user-configurable up to native capture resolution (including 4K).
  - Always writes `-movflags +faststart` so web playback starts on the first HTTP range request.

### 4.4 Optional On-Device AI Pipeline (100% Free/Open Models)
No AI models are bundled in the base installer (keeping initial download lean). Users opt in via an **AI Models** panel showing exact disk sizes and permissive licenses (MIT / Apache-2.0 / BSD), with SHA-256 verification and resumable downloads hosted on R2 / Hugging Face mirrors.

| Capability | Engine / Runtime | Recommended Open Model (v1) | Size | Notes |
|------------|------------------|-----------------------------|------|-------|
| **Transcript (word timestamps)** | `whisper.cpp` sidecar (Metal on macOS, Vulkan/CPU on Windows) | `ggml-base.en` (default) or `ggml-small` (multilingual) | ~140 MB / ~460 MB | MIT license; runs with `--dtw` + `--output-json-full` for accurate word-level boundaries |
| **Filler word & pause detection** | Deterministic JS/TS analyzer over transcript + audio RMS/Silero VAD | Silero VAD (ONNX, MIT, optional) + filler lexicon | ~2 MB | Detects `"um"`, `"uh"`, `"like"`, `"you know"`, and silences `> 1.2s`; surfaces as toggleable highlights in editor |
| **Basic audio cleanup** | FFmpeg `arnndn` (RNNoise, BSD-3-Clause) + `highpass` + `loudnorm` | RNNoise (`bd.rnnn` / `cb.rnnn`) | < 1 MB | Runs inline during FFmpeg audio filtergraph on the mic track; fast, zero-dependency, dramatic mic improvement |
| **Auto title** | `llama.cpp` sidecar (MIT, optional) with extractive fallback | `Qwen2.5-0.5B-Instruct` (Q4_K_M GGUF, Apache 2.0) | ~390 MB | Extractive fallback (first meaningful sentence / keyword summary) works instantly even without downloading the title LLM |

---

## 5. Backend, Storage & Web Viewer

### 5.1 Backend Stack: **Cloudflare Workers + D1 + R2**
Choosing Cloudflare Workers + D1 alongside R2 minimizes operational complexity and keeps fixed costs near zero:
- **Zero-egress R2**: Viewers stream video directly from an R2 Custom Domain (`media.<domain>`) over HTTP byte-range requests with **$0 egress fees** and unguessable object keys (`v/<video_id>/<random_token>.mp4`).
- **Two R2 buckets with strict lifecycle rules**:
  - `freeloom-free`: R2 Object Lifecycle Rule automatically deletes objects after **45 days** (configurable within the 30–60 day spec window) AND **aborts incomplete multipart uploads after 24 hours** (preventing orphaned upload storage charges).
  - `freeloom-paid`: Permanent retention while subscribed (plus a **30-day grace period** on cancellation), with the same **24-hour abort incomplete multipart upload** rule.
- **Cloudflare D1 (SQLite at the edge)**: Stores video metadata, share hashes, thumbnail/transcript URLs, comments, reactions, optional user accounts, and Stripe subscription state.

### 5.2 Core Data Model (D1)

```sql
-- Optional accounts: free users can publish with an anonymous device token;
-- signing in (email magic link) syncs management across devices and unlocks Paid Hosting.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',          -- 'free' | 'paid' | 'grace'
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  storage_used_bytes INTEGER NOT NULL DEFAULT 0, -- Maintained on upload/delete for O(1) fair-use checks
  plan_expires_at INTEGER,                    -- Unix epoch ms (end of billing or 30d grace window)
  created_at INTEGER NOT NULL
);

CREATE TABLE videos (
  id TEXT PRIMARY KEY,                        -- Short unguessable NanoID (10-12 chars)
  owner_user_id TEXT,                         -- Nullable for anonymous free shares
  owner_device_hash TEXT NOT NULL,            -- SHA-256 of desktop install secret (for delete/restore)
  title TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_tier TEXT NOT NULL,                 -- 'free' | 'paid' | 'byo'
  media_url TEXT NOT NULL,                    -- R2 custom domain URL or user's BYO public HTTPS URL
  thumbnail_url TEXT,                         -- Small ~40 KB JPG for Slack/Discord/GitHub OG unfurls
  r2_object_key TEXT,                         -- NULL for BYO
  transcript_url TEXT,                        -- Optional R2/BYO URL for synced transcript JSON
  status TEXT NOT NULL DEFAULT 'uploading',   -- 'uploading' | 'active' | 'expired' | 'deleted'
  expires_at INTEGER,                         -- Non-null for 'free' tier (created_at + 45d)
  created_at INTEGER NOT NULL
);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  parent_id TEXT,                             -- Optional 1-level replies
  author_name TEXT NOT NULL,
  timestamp_ms INTEGER,                       -- Video playback position
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE reactions (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,                        -- Restricted to allowlist (e.g. 👍🔥🎉❤️😂👀)
  timestamp_ms INTEGER NOT NULL,
  viewer_fingerprint TEXT NOT NULL,           -- Rate-limiting / de-dup token
  created_at INTEGER NOT NULL
);
```

### 5.3 Upload & Sharing Flows

#### A. Hosted Upload (Free & Paid)
1. Desktop calls `POST /api/v1/videos/init` with `{ title, durationMs, width, height, sizeBytes, storageTier, hasTranscript, existingVideoId? }`.
   - Passing an owned `existingVideoId` lets a user **restore an expired free video** or **upgrade Free → Paid** while preserving the exact same short URL.
2. Worker validates:
   - **Free tier**: `height <= 1080`, `sizeBytes <= 500 MB` (configurable), device/IP daily quota, optional Cloudflare Turnstile check under anomalous load.
   - **Paid tier**: valid auth token + active `$10/mo` subscription, `height <= 1440` (2K), fair-use single-file cap (`2 GB`) and account fair-use ceiling (`storage_used_bytes <= 250 GB` soft cap).
3. Worker creates (or reactivates) the `videos` row (`status = 'uploading'`), assigns a 10–12 char URL-safe NanoID (~60–72 bits of entropy), and returns:
   - `shareUrl`: `https://v.<domain>/<id>` (available immediately so link + QR can be copied while upload finishes).
   - Presigned multipart upload URLs directly to `freeloom-free` or `freeloom-paid` R2 bucket, plus presigned PUTs for `thumbnail.jpg` (~40 KB) and optional `transcript.json`.
4. Desktop uploads `thumbnail.jpg` first (fast, enables instant unfurls), then streams MP4 parts directly to R2 with progress bar & retry.
5. Desktop calls `POST /api/v1/videos/<id>/complete` → Worker verifies the R2 object via `HEAD`, checks actual byte size against the tier cap (deleting oversized objects immediately), updates `storage_used_bytes` for paid accounts, and flips `status = 'active'`.

#### B. BYO Storage Upload ($0 Operator Cost)
1. User configures BYO in desktop settings:
   - Provider presets: **Cloudflare R2**, **AWS S3**, **Backblaze B2**, or **Custom S3-compatible**.
   - Fields: `Endpoint URL`, `Bucket Name`, `Region`, `Access Key ID`, `Secret Access Key`, and `Public Base URL` (e.g., `https://videos.mybrand.com`).
2. **Credential isolation**: Access keys are stored exclusively in the local OS Keychain via Electron `safeStorage` (macOS Keychain / Windows DPAPI). **They are never transmitted to our backend.**
3. **Pre-flight validation**: Built-in "Test Connection" button writes a tiny probe file, verifies public HTTPS `HEAD` + `Range: bytes=0-0` (`206 Partial Content`) + `GET` CORS headers (needed for fetching `transcript.json`), and deletes the probe. Settings displays a copy-paste CORS JSON snippet for R2/S3.
4. On Share (or when migrating an existing Paid/Free link to BYO):
   - Desktop uploads `export.mp4`, `thumbnail.jpg`, and optional `transcript.json` directly to the user's bucket via AWS SDK v3 S3 client.
   - Desktop calls `POST /api/v1/videos/register-byo` with metadata + public HTTPS `mediaUrl` / `thumbnailUrl` / `transcriptUrl` (optionally passing an owned `existingVideoId` to migrate an existing link without breaking URLs).
   - Backend validates the URLs (HTTPS public hostname only; rejects private IPs/localhost/non-HTTPS), records `storage_tier = 'byo'` and `expires_at = NULL`, and returns `https://v.<domain>/<id>` with full comments/reactions/viewer support.

### 5.4 Public Web Viewer
- Lightweight app deployed on **Cloudflare Pages** (`https://v.<domain>/<id>`) with an edge Pages Function injecting OpenGraph tags (`og:title`, `og:image`, `og:description`) for rich Slack/Discord/GitHub unfurls while sending `X-Robots-Tag: noindex, nofollow`.
- **No login required** to watch, react, or comment.
- Features:
  - HTML5 `<video>` player with custom timeline showing reaction heat-dots and comment markers, playback speed (`0.75x`–`2x`), picture-in-picture, keyboard shortcuts, and closed captions (`.vtt` generated client-side from `transcript.json`).
  - **Uploading state**: If opened seconds after the creator clicks Share while `status = 'uploading'`, shows a live progress/waiting card and polls every 3–5s, auto-loading the player the moment `status = 'active'`.
  - Interactive searchable transcript panel (click any word to seek).
  - Timestamped comment drawer (viewer picks a display name persisted in `localStorage`; clicking a timestamp seeks the player).
  - Emoji reaction bar (anchored to current playback second).
  - Expired state screen: cleanly informs viewer that the free-tier recording has expired and prompts the creator to restore or upgrade in the desktop app.

---

## 6. Security, Privacy & Abuse Prevention

1. **Unguessable Links**: 10–12 character cryptographically random NanoIDs (~60–72 bits), unguessable R2 object keys, and `X-Robots-Tag: noindex, nofollow` on all viewer pages so shared videos are never indexed by search engines.
2. **Delete / Restore / Unpublish Ownership**: Every desktop install generates a local 256-bit device secret (stored in OS keychain). Anonymous free uploads store `SHA-256(device_secret)` in D1 so the creator's desktop app can delete, unpublish, restore, or migrate their videos without requiring an account. Signing in optionally binds shares to a user account for multi-device management.
3. **Free-Tier Cost & Abuse Controls**:
   - Hard R2 lifecycle expiry (45 days) + 24-hour incomplete multipart upload abort rule — objects cannot linger even if a cron fails.
   - Server-verified upload size ceiling (`HEAD` check on `/complete`; oversized objects rejected and deleted immediately).
   - Per-IP and per-device daily upload quotas + Cloudflare Turnstile challenge if anomalous upload volume is detected.
   - DMCA / abuse report button on viewer page allowing immediate quarantine of a `video_id`.
4. **Comment Spam Mitigation**: Rate limiting per IP on `POST /comments` and `POST /reactions`, length caps, strict XSS-safe plain-text rendering, and creator moderation (delete comment from desktop app).
5. **BYO Security**: Bucket credentials never leave the user's machine; API enforces HTTPS-only public hostnames on `register-byo` (preventing SSRF/scheme injection); web viewer serves strict CSP headers (`media-src https:; frame-ancestors 'self'`).

---

## 7. Unit Economics & Cost Model

Why this pricing model works sustainably:

### Infrastructure Cost Drivers (Cloudflare R2 + Workers + D1)
- **Cloudflare R2 storage**: **$0.015 / GB-month** (first 10 GB/mo free)
- **Cloudflare R2 egress**: **$0.00 / GB** (eliminates bandwidth shock when a video goes viral)
- **Cloudflare R2 operations**: 1M Class A writes & 10M Class B reads/month free, then $4.50/M Class A and $0.36/M Class B (serving directly from an R2 Custom Domain stays cleanly within Cloudflare's Terms of Service with negligible read-op cost)
- **Workers + D1**: Free tier covers early MVP; Workers Paid ($5/mo base) handles millions of metadata, OG unfurl, and comment requests.

### Typical Video Size Math
- 5-minute 1080p screen + camera bubble @ ~2.5 Mbps ≈ **~95 MB** (~0.095 GB).
- 5-minute 2K (1440p) recording @ ~5.5 Mbps ≈ **~205 MB** (~0.205 GB).

### Per-User Monthly Economics
| User Segment | Typical Active Stored Data | R2 Storage Cost / mo | Stripe Fees | Gross Margin |
|--------------|----------------------------|----------------------|-------------|--------------|
| **Free user** (5 videos/mo, 45d expiry, ~75–100 MB avg) | ~0.7 GB rolling active | **~$0.011 / mo** | $0 | Capped & tiny (~1¢/active free user/mo) |
| **BYO user** (unlimited videos, any quality) | 0 GB on our R2 | **$0.00 / mo** | $0 | $0 media cost |
| **Paid user ($10/mo)** — typical (50 videos/yr, ~150 MB avg) | ~7.5 GB Year 1 → ~22.5 GB Year 3 | **$0.11 → $0.34 / mo** | ~$0.59 / mo | **> $9.00 / mo (~90%+)** |
| **Paid user ($10/mo)** — heavy (200 GB stored) | 200 GB | **$3.00 / mo** | ~$0.59 / mo | **~$6.41 / mo (~64%)** |

**Key takeaway**: Even a heavy paid user storing 200 GB of permanent 2K videos costs only ~$3.00/mo in R2 storage, leaving comfortable margin on the $10/mo plan — while every 1 paid subscriber easily subsidizes **~500+ active free-tier users**.

*(Fair-use protection: Enforce a generous, transparent soft cap of 250 GB per $10/mo account and 2 GB/video, with an effortless one-click escape hatch to BYO storage for archival/4K workloads.)*
