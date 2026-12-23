-- Guide Mode public share storage (Build 2)

CREATE TABLE IF NOT EXISTS guides (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT,
  owner_device_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  step_count INTEGER NOT NULL DEFAULT 0,
  storage_tier TEXT NOT NULL,                 -- 'free' | 'paid' | 'byo'
  manifest_url TEXT NOT NULL,                 -- Public URL for redacted guide manifest JSON
  thumbnail_url TEXT,
  r2_prefix TEXT,                             -- NULL for BYO
  linked_video_id TEXT,
  status TEXT NOT NULL DEFAULT 'uploading',   -- 'uploading' | 'active' | 'expired' | 'deleted'
  expires_at INTEGER,                         -- Non-null for 'free' tier (created_at + 45d)
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guides_status_expires ON guides(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_guides_owner_device ON guides(owner_device_hash);

CREATE TABLE IF NOT EXISTS guide_comments (
  id TEXT PRIMARY KEY,
  guide_id TEXT NOT NULL REFERENCES guides(id) ON DELETE CASCADE,
  step_id TEXT,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guide_comments_guide ON guide_comments(guide_id, created_at);
