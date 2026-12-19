# Free Loom Desktop (Concept)

A local-first desktop screen + camera recorder for **Windows and macOS** that gives users Loom's everyday workflow — recording, instant link + QR sharing, basic local editing, on-device AI transcripts/cleanup, and viewer comments/reactions — **free forever**. The only paid offering is optional **$10/month permanent 2K hosted storage**.

## Storage & Pricing Model

| Tier | What you get | Max Quality | User Cost | Operator Cost |
|------|--------------|-------------|-----------|---------------|
| **Free Hosted** | Instant link + QR, auto-expires in 30–60 days | 720p / 1080p | **$0** | Low & capped (R2 lifecycle expiry) |
| **BYO Storage** | Permanent links via your own R2 / S3 bucket | Uncapped (incl. 4K) | **$0** | **$0** (direct client upload) |
| **Paid Hosting** | Permanent links, no expiry, zero setup | **2K (1440p)** | **$10/month** | Covered by subscription |

## Documentation

- **[Product Spec](./docs/PRODUCT_SPEC.md)** — Vision, target users, core flow, v1 scope, storage tiers, and success criteria.
- **[Technical Architecture](./docs/ARCHITECTURE.md)** — System diagram, Electron vs. Tauri analysis, capture/editing pipeline, optional on-device AI models, Cloudflare Workers/D1/R2 + BYO design, security, and unit economics.
- **[v1 Implementation Plan](./docs/IMPLEMENTATION_PLAN.md)** — Monorepo blueprint, phased 10-week roadmap, technical spikes, and risk mitigations.

## Quick Start (Phase 0)

```bash
pnpm install
pnpm verify:phase0   # builds, typechecks, and runs unit + FFmpeg faststart tests across all workspaces
```