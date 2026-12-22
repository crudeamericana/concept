# Yarn

A local-first desktop screen + camera recorder for **Windows and macOS** that delivers Loom's everyday workflow — recording, instant link + QR sharing, non-destructive local editing, 100% on-device open AI transcripts/cleanup, and zero-account viewer comments/reactions — **free forever**, under the [MIT License](./LICENSE). The only paid offering is optional **$10/month permanent 2K hosted storage**.

## Storage & Pricing Model

| Tier | What you get | Max Quality | User Cost | Operator Cost |
|------|--------------|-------------|-----------|---------------|
| **Free Hosted** | Instant link + QR, auto-expires in 45 days (30–60d window) | 720p / 1080p | **$0** | Low & capped (R2 lifecycle expiry + 24h multipart abort) |
| **BYO Storage** | Permanent links via your own R2 / S3 / B2 bucket (keychain-isolated) | Uncapped (incl. 4K) | **$0** | **$0** (direct desktop → user bucket upload) |
| **Paid Hosting** | Permanent links, no expiry, zero setup, 30-day grace + BYO migration | **2K (1440p)** | **$10/month** | Covered by subscription |

## Monorepo Layout

- `packages/shared` — Zod schemas, tier/expiry rules, non-destructive EDL math, filler/pause detector, extractive auto-title, EDL transcript remapper, BYO presets/SSRF validator, and typed desktop IPC contracts.
- `apps/desktop` — Electron + React/Vite desktop app:
  - Full Display / Single Window / Custom Region capture + native OS loopback system audio (`ScreenCaptureKit` / `WASAPI`).
  - Isolated draggable circular camera bubble & interactive floating HUD (`setContentProtection`).
  - Crash-safe pause/resume segmented recording + `node:sqlite` local library + startup crash recovery.
  - Non-destructive local editor (waveform timeline, trim, split/cut, playback speed, undo/redo, real-time cut-skipping, `-filter_complex_script` export).
  - Opt-in on-device AI pack (`whisper.cpp --dtw`, RNNoise `arnndn`, filler/pause removal, edit-by-transcript, extractive / optional `llama.cpp` Qwen2.5-0.5B auto-title).
  - 3-tier sharing (Free / BYO direct SigV4 / Paid 2K) with offline QR codes and link-preserving tier migration.
  - Guided macOS/Windows permissions onboarding, SemVer release updater, and `electron-builder` packaging config.
- `apps/api` — Cloudflare Workers + Hono + D1 + R2 backend (SigV4 R2 presigning, server-verified `HEAD` size caps, daily expiry cron, email magic-link auth, Stripe $10/mo Checkout/Portal/webhooks, comments, reactions, moderation, abuse reports).
- `apps/web` — Zero-account public viewer on Cloudflare Pages (edge OpenGraph unfurls + `noindex`, timeline comment/reaction markers, live comments & emoji reactions, synced searchable transcript + WebVTT captions, uploading & expired states).

## Quick Start

```bash
pnpm install
pnpm build && pnpm typecheck && pnpm test
```

## Documentation

- **[Product Spec](./docs/PRODUCT_SPEC.md)** — Vision, target users, core flow, v1 scope, storage tiers, and success criteria.
- **[Technical Architecture](./docs/ARCHITECTURE.md)** — System diagram, Electron vs. Tauri analysis, capture/editing pipeline, optional on-device AI models, Cloudflare Workers/D1/R2 + BYO design, security, and unit economics.
- **[v1 Implementation Plan](./docs/IMPLEMENTATION_PLAN.md)** — Phased 10-week roadmap, technical spikes, and risk mitigations.
- **[v1 Release & Deployment Checklist](./docs/RELEASE_CHECKLIST.md)** — Cloudflare R2/D1/Pages deploy guide, Stripe webhook setup, Apple/Windows code signing, and QA matrix.