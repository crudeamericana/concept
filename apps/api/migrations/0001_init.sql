-- Initial D1 schema for Free Loom Desktop v1

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',          -- 'free' | 'paid' | 'grace'
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  storage_used_bytes INTEGER NOT NULL DEFAULT 0,
  plan_expires_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,                        -- Short unguessable NanoID (10-12 chars)
  owner_user_id TEXT,                         -- Nullable for anonymous free shares
  owner_device_hash TEXT NOT NULL,            -- SHA-256 of desktop install secret
  title TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_tier TEXT NOT NULL,                 -- 'free' | 'paid' | 'byo'
  media_url TEXT NOT NULL,                    -- R2 custom domain URL or user's BYO HTTPS URL
  thumbnail_url TEXT,                         -- Small ~40 KB JPG for OG unfurls
  r2_object_key TEXT,                         -- NULL for BYO
  transcript_url TEXT,                        -- Optional R2/BYO URL for synced transcript JSON
  status TEXT NOT NULL DEFAULT 'uploading',   -- 'uploading' | 'active' | 'expired' | 'deleted'
  expires_at INTEGER,                         -- Non-null for 'free' tier (created_at + 45d)
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_videos_status_expires ON videos(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_videos_owner_device ON videos(owner_device_hash);
CREATE INDEX IF NOT EXISTS idx_videos_owner_user ON videos(owner_user_id);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  parent_id TEXT,
  author_name TEXT NOT NULL,
  timestamp_ms INTEGER,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comments_video ON comments(video_id, created_at);

CREATE TABLE IF NOT EXISTS reactions (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  viewer_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reactions_video ON reactions(video_id, timestamp_ms);
