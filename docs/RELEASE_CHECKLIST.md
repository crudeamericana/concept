# v1 Release & Production Deployment Checklist

## 1. Cloudflare Infrastructure (`apps/api` + `apps/web`)

### R2 Buckets & Lifecycle Rules
Create two R2 buckets and connect custom domains (`free-media.<domain>`, `paid-media.<domain>`):
1. **`freeloom-free`**:
   - Object Lifecycle Rule #1: **Delete objects after 45 days** (configurable within 30–60d).
   - Object Lifecycle Rule #2: **Abort incomplete multipart uploads after 1 day (24 hours)**.
2. **`freeloom-paid`**:
   - Object Lifecycle Rule #1: **Abort incomplete multipart uploads after 1 day (24 hours)**.
   - No object expiry rule (permanent hosting while subscribed).

### D1 Database & Migrations
```bash
cd apps/api
wrangler d1 create freeloom-db
# Update database_id in apps/api/wrangler.toml
wrangler d1 migrations apply freeloom-db --remote
```
Migrations applied:
- `0001_init.sql` (`users`, `videos`, `comments`, `reactions`)
- `0002_reports.sql` (`reports`)
- `0003_auth_sessions.sql` (`magic_links`, `sessions`)

### Worker Secrets (`wrangler secret put`)
Set the following secrets on `freeloom-api`:
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (R2 S3 API token for direct client SigV4 presigned PUTs)
- `UPLOAD_SIGNING_SECRET` (random 64-char hex fallback secret)
- `RESEND_API_KEY` (optional: email magic-link delivery; set `ALLOW_DEV_MAGIC_LINK=false` in prod)
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID_PAID_10` (for the single **$10/month** Paid Hosting price)

### Stripe Webhook Setup
Point a Stripe webhook endpoint to `https://api.<domain>/api/v1/webhooks/stripe` subscribing to:
- `checkout.session.completed`
- `customer.subscription.updated`
- `customer.subscription.deleted`

### Public Web Viewer (`apps/web`)
Deploy `apps/web` to **Cloudflare Pages** (`https://v.<domain>`):
- Build command: `pnpm --filter @freeloom/shared build && pnpm --filter @freeloom/web build`
- Output directory: `apps/web/dist`
- Environment variables:
  - `VITE_API_BASE_URL=https://api.<domain>`
  - `API_BASE_URL=https://api.<domain>` (used by `functions/[id].ts` for edge OpenGraph unfurls + `X-Robots-Tag: noindex, nofollow`)

---

## 2. Desktop Installers, Code Signing & Sidecars (`apps/desktop`)

### Bundled Platform Sidecars (Optional Lean Layout)
Place platform-specific **LGPL FFmpeg** (and optional `whisper-cli` / `llama-cli`) binaries under:
- `apps/desktop/resources/bin/darwin-arm64/`
- `apps/desktop/resources/bin/darwin-x64/`
- `apps/desktop/resources/bin/win32-x64/`

*(AI model weights are NEVER placed in `resources/` — users download open-weight models on demand inside the **AI Models** tab.)*

### GitHub Actions Release Secrets
Configure these repository secrets before pushing a release tag (`git tag v1.0.0 && git push --tags`):
- **macOS**: `MAC_CSC_LINK` (base64 Developer ID Application `.p12`), `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`.
- **Windows**: `WIN_CSC_LINK` (base64 Authenticode `.pfx`), `WIN_CSC_KEY_PASSWORD`.

---

## 3. Pre-Launch QA Verification Matrix

- [ ] **macOS Apple Silicon (macOS 14/15)**: First-run guided Permissions Onboarding opens Screen Recording / Camera / Mic settings cleanly; ScreenCaptureKit loopback system audio works without virtual drivers; camera bubble & HUD remain hidden from captured video (`setContentProtection`).
- [ ] **Windows 11 x64**: Mixed-DPI multi-monitor capture (4K + 1080p); WASAPI loopback system audio; Authenticode-signed NSIS installer launches without SmartScreen blocks.
- [ ] **Long Recording & Crash Recovery**: 30-minute session with 3 pause/resume cycles produces synced master `.mp4`; killing the app mid-recording triggers the unsaved recovery banner on relaunch and recovers the video cleanly.
- [ ] **Local Editing & On-Device AI Offline**: With Wi-Fi disabled after downloading open models, transcribe locally, remove fillers + long pauses, edit-by-transcript, enable RNNoise Audio Cleanup, auto-title, and export faststart `.mp4` with verified `moov`-before-`mdat`.
- [ ] **Instant Sharing & Viewer**: Share a free recording → link copies immediately → Slack/Discord unfurls title + thumbnail → viewer opened seconds after clicking Share shows auto-polling uploading screen → zero-account comments, emoji reactions, speed controls, and synced captions work seamlessly.
- [ ] **BYO Storage ($0 Operator Cost)**: Configure personal R2/S3 bucket → "Test Connection" passes all 5 checks (Write, Public HEAD, Range 206, CORS, Cleanup) → 4K video uploads directly to user's bucket → link-preserving Free/Paid → BYO migration keeps the exact short URL intact.
- [ ] **Paid Hosting ($10/month)**: Magic-link sign-in → Stripe Checkout → 2K permanent upload increments `storage_used_bytes` → cancellation enters 30-day grace period with intact videos and one-click BYO migration.
- [ ] **Stage 5C-4 / Spike 1: Guide Mode Real Hardware Verification Gate (manual gate before tagging `v0.2.0`; cannot run in headless Linux CI)**: On real macOS and Windows hardware, exercise Guide Mode across **Chrome/Edge, Slack, Finder/Explorer, System Settings, and Figma** and confirm:
  - ≥85% accessible element label accuracy
  - ≥95% pre-click frame capture rate
  - 0 password / secure-field values written to `guide.json`
  - Zero perceptible input or UI lag during capture
