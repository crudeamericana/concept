export type StorageTier = 'free' | 'paid' | 'byo';

export type ShareStatus =
  | 'local_only'
  | 'uploading'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'deleted';

export const FREE_DEFAULT_EXPIRY_DAYS = 45;
export const FREE_MIN_EXPIRY_DAYS = 30;
export const FREE_MAX_EXPIRY_DAYS = 60;
export const EXPIRING_SOON_THRESHOLD_DAYS = 7;
export const PAID_CANCELLATION_GRACE_DAYS = 30;

export const TIER_LIMITS = {
  free: {
    maxHeight: 1080,
    maxFps: 30,
    targetVideoBitrateKbps: 3000,
    audioBitrateKbps: 128,
    maxFileSizeBytes: 500 * 1024 * 1024, // 500 MB
    expiryDays: FREE_DEFAULT_EXPIRY_DAYS,
  },
  paid: {
    maxHeight: 1440, // 2K
    maxFps: 60,
    targetVideoBitrateKbps: 6500,
    audioBitrateKbps: 160,
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024, // 2 GB per video
    accountSoftCapBytes: 250 * 1024 * 1024 * 1024, // 250 GB soft cap
    expiryDays: null,
  },
  byo: {
    maxHeight: null, // Uncapped (supports 4K+)
    maxFps: 60,
    targetVideoBitrateKbps: 10000,
    audioBitrateKbps: 192,
    maxFileSizeBytes: null,
    expiryDays: null,
  },
} as const;

export const ALLOWED_REACTIONS = ['👍', '🔥', '🎉', '❤️', '😂', '👀'] as const;
export type AllowedReaction = (typeof ALLOWED_REACTIONS)[number];

export const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

export const DEFAULT_FILLER_WORDS = [
  'um',
  'uh',
  'erm',
  'hmm',
  'ah',
  'like',
  'you know',
] as const;

export const DEFAULT_LONG_PAUSE_MS = 1200;
