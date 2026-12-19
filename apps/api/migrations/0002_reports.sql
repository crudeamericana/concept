-- Phase 2: Abuse / DMCA reporting table

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  details TEXT,
  reporter_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reports_video ON reports(video_id, created_at);
