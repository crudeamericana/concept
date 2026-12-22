import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AiModelKind,
  GuideShareInfo,
  InstalledAiModel,
  LocalGuideSummary,
  LocalRecording,
  LocalRecordingShare,
  ShareStatus,
  StorageTier,
} from '@yarn/shared';

interface GuideJoinedRow {
  id: string;
  title: string;
  summary: string;
  created_at: number;
  updated_at: number;
  step_count: number;
  redaction_count: number;
  local_dir: string;
  thumbnail_path: string | null;
  linked_recording_id: string | null;
  share_id: string | null;
  share_tier: string | null;
  share_status: string | null;
  share_url: string | null;
  share_expires_at: number | null;
  share_uploaded_at: number | null;
}

function mapGuideRow(row: GuideJoinedRow): LocalGuideSummary {
  const share: GuideShareInfo | null =
    row.share_id && row.share_tier && row.share_status && row.share_url
      ? {
          shareId: row.share_id,
          storageTier: row.share_tier as StorageTier,
          status: row.share_status as ShareStatus,
          shareUrl: row.share_url,
          expiresAt: row.share_expires_at,
          uploadedAt: row.share_uploaded_at ?? row.created_at,
        }
      : null;

  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stepCount: row.step_count,
    redactionCount: row.redaction_count,
    localDir: row.local_dir,
    thumbnailPath: row.thumbnail_path,
    linkedRecordingId: row.linked_recording_id,
    share,
  };
}

interface RecordingJoinedRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  duration_ms: number;
  width: number;
  height: number;
  fps: number;
  local_dir: string;
  media_path: string;
  thumbnail_path: string | null;
  size_bytes: number;
  has_transcript: number;
  edl_hash: string | null;
  share_id: string | null;
  share_tier: string | null;
  share_status: string | null;
  share_url: string | null;
  share_media_url: string | null;
  share_expires_at: number | null;
  share_uploaded_at: number | null;
}

export interface NewRecordingRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  sizeBytes: number;
  localDir: string;
  mediaPath: string;
  thumbnailPath: string | null;
  hasTranscript?: boolean;
  edlHash?: string | null;
}

function mapRow(row: RecordingJoinedRow): LocalRecording {
  const share: LocalRecordingShare | null =
    row.share_id && row.share_tier && row.share_status && row.share_url && row.share_media_url
      ? {
          shareId: row.share_id,
          storageTier: row.share_tier as StorageTier,
          status: row.share_status as ShareStatus,
          shareUrl: row.share_url,
          mediaUrl: row.share_media_url,
          expiresAt: row.share_expires_at,
          uploadedAt: row.share_uploaded_at ?? row.created_at,
        }
      : null;

  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    fps: row.fps,
    sizeBytes: row.size_bytes,
    localDir: row.local_dir,
    mediaPath: row.media_path,
    thumbnailPath: row.thumbnail_path,
    hasTranscript: Boolean(row.has_transcript),
    edlHash: row.edl_hash,
    share,
  };
}

const SELECT_WITH_SHARE_SQL = `
  SELECT
    r.id, r.title, r.created_at, r.updated_at, r.duration_ms,
    r.width, r.height, r.fps, r.local_dir, r.media_path, r.thumbnail_path,
    r.size_bytes, r.has_transcript, r.edl_hash,
    s.share_id, s.storage_tier AS share_tier, s.status AS share_status,
    s.share_url, s.media_url AS share_media_url,
    s.expires_at AS share_expires_at, s.uploaded_at AS share_uploaded_at
  FROM recordings r
  LEFT JOIN shares s ON s.recording_id = r.id AND s.status != 'deleted'
`;

/**
 * Local SQLite library store powered by built-in node:sqlite (DatabaseSync),
 * avoiding native C++ ABI rebuild issues between Node and Electron.
 */
export class LibraryDatabase {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS recordings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        fps INTEGER NOT NULL,
        local_dir TEXT NOT NULL,
        media_path TEXT NOT NULL,
        thumbnail_path TEXT,
        size_bytes INTEGER NOT NULL,
        has_transcript INTEGER NOT NULL DEFAULT 0,
        edl_hash TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_recordings_created_at ON recordings(created_at DESC);

      CREATE TABLE IF NOT EXISTS shares (
        recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        share_id TEXT NOT NULL,
        storage_tier TEXT NOT NULL,
        status TEXT NOT NULL,
        share_url TEXT NOT NULL,
        media_url TEXT NOT NULL,
        expires_at INTEGER,
        uploaded_at INTEGER NOT NULL,
        remote_key TEXT
      );

      CREATE TABLE IF NOT EXISTS ai_models (
        model_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        version TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        local_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        installed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS guides (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        step_count INTEGER NOT NULL DEFAULT 0,
        redaction_count INTEGER NOT NULL DEFAULT 0,
        local_dir TEXT NOT NULL,
        thumbnail_path TEXT,
        linked_recording_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_guides_updated_at ON guides(updated_at DESC);

      CREATE TABLE IF NOT EXISTS guide_shares (
        guide_id TEXT PRIMARY KEY REFERENCES guides(id) ON DELETE CASCADE,
        share_id TEXT NOT NULL,
        storage_tier TEXT NOT NULL,
        status TEXT NOT NULL,
        share_url TEXT NOT NULL,
        expires_at INTEGER,
        uploaded_at INTEGER NOT NULL,
        remote_prefix TEXT
      );
    `);
  }

  insertRecording(rec: NewRecordingRecord): LocalRecording {
    const stmt = this.db.prepare(`
      INSERT INTO recordings (
        id, title, created_at, updated_at, duration_ms, width, height, fps,
        local_dir, media_path, thumbnail_path, size_bytes, has_transcript, edl_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      rec.id,
      rec.title,
      rec.createdAt,
      rec.updatedAt,
      rec.durationMs,
      rec.width,
      rec.height,
      rec.fps,
      rec.localDir,
      rec.mediaPath,
      rec.thumbnailPath,
      rec.sizeBytes,
      rec.hasTranscript ? 1 : 0,
      rec.edlHash ?? null
    );

    const saved = this.getRecordingById(rec.id);
    if (!saved) {
      throw new Error(`Failed to reload inserted recording ${rec.id}`);
    }
    return saved;
  }

  hasRecording(id: string): boolean {
    const row = this.db.prepare('SELECT 1 AS found FROM recordings WHERE id = ?').get(id) as
      | { found: number }
      | undefined;
    return Boolean(row?.found);
  }

  getRecordingById(id: string): LocalRecording | null {
    const row = this.db
      .prepare(`${SELECT_WITH_SHARE_SQL} WHERE r.id = ?`)
      .get(id) as RecordingJoinedRow | undefined;
    return row ? mapRow(row) : null;
  }

  listRecordings(search?: string): LocalRecording[] {
    const trimmed = search?.trim();
    const escaped = trimmed ? trimmed.replace(/[\\%_]/g, '\\$&') : '';
    const rows = escaped
      ? (this.db
          .prepare(
            `${SELECT_WITH_SHARE_SQL} WHERE LOWER(r.title) LIKE LOWER(?) ESCAPE '\\' ORDER BY r.created_at DESC`
          )
          .all(`%${escaped}%`) as unknown as RecordingJoinedRow[])
      : (this.db
          .prepare(`${SELECT_WITH_SHARE_SQL} ORDER BY r.created_at DESC`)
          .all() as unknown as RecordingJoinedRow[]);
    return rows.map(mapRow);
  }

  renameRecording(id: string, title: string): LocalRecording | null {
    const clean = title.trim().slice(0, 160);
    if (!clean) return this.getRecordingById(id);
    const now = Date.now();
    this.db
      .prepare('UPDATE recordings SET title = ?, updated_at = ? WHERE id = ?')
      .run(clean, now, id);
    return this.getRecordingById(id);
  }

  updateEdlHash(id: string, edlHash: string): LocalRecording | null {
    const now = Date.now();
    this.db
      .prepare('UPDATE recordings SET edl_hash = ?, updated_at = ? WHERE id = ?')
      .run(edlHash, now, id);
    return this.getRecordingById(id);
  }

  deleteRecording(id: string): LocalRecording | null {
    const existing = this.getRecordingById(id);
    if (!existing) return null;
    this.db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
    return existing;
  }

  getShareRemoteKey(recordingId: string): string | null {
    const row = this.db
      .prepare('SELECT remote_key FROM shares WHERE recording_id = ?')
      .get(recordingId) as { remote_key: string | null } | undefined;
    return row?.remote_key ?? null;
  }

  deleteShare(recordingId: string): LocalRecording | null {
    this.db.prepare('DELETE FROM shares WHERE recording_id = ?').run(recordingId);
    return this.getRecordingById(recordingId);
  }

  upsertShare(
    recordingId: string,
    share: LocalRecordingShare & { remoteKey?: string | null }
  ): LocalRecording | null {
    this.db
      .prepare(`
        INSERT INTO shares (
          recording_id, share_id, storage_tier, status, share_url, media_url,
          expires_at, uploaded_at, remote_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(recording_id) DO UPDATE SET
          share_id = excluded.share_id,
          storage_tier = excluded.storage_tier,
          status = excluded.status,
          share_url = excluded.share_url,
          media_url = excluded.media_url,
          expires_at = excluded.expires_at,
          uploaded_at = excluded.uploaded_at,
          remote_key = excluded.remote_key
      `)
      .run(
        recordingId,
        share.shareId,
        share.storageTier,
        share.status,
        share.shareUrl,
        share.mediaUrl,
        share.expiresAt,
        share.uploadedAt,
        share.remoteKey ?? null
      );

    return this.getRecordingById(recordingId);
  }

  setHasTranscript(recordingId: string, hasTranscript: boolean): LocalRecording | null {
    const now = Date.now();
    this.db
      .prepare('UPDATE recordings SET has_transcript = ?, updated_at = ? WHERE id = ?')
      .run(hasTranscript ? 1 : 0, now, recordingId);
    return this.getRecordingById(recordingId);
  }

  listInstalledAiModels(): InstalledAiModel[] {
    const rows = this.db
      .prepare('SELECT * FROM ai_models ORDER BY installed_at DESC')
      .all() as unknown as {
      model_id: string;
      kind: string;
      version: string;
      sha256: string;
      local_path: string;
      size_bytes: number;
      installed_at: number;
    }[];

    return rows.map((r) => ({
      modelId: r.model_id,
      kind: r.kind as AiModelKind,
      version: r.version,
      sha256: r.sha256,
      localPath: r.local_path,
      sizeBytes: r.size_bytes,
      installedAt: r.installed_at,
    }));
  }

  getInstalledAiModel(modelId: string): InstalledAiModel | null {
    const row = this.db
      .prepare('SELECT * FROM ai_models WHERE model_id = ?')
      .get(modelId) as
      | {
          model_id: string;
          kind: string;
          version: string;
          sha256: string;
          local_path: string;
          size_bytes: number;
          installed_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      modelId: row.model_id,
      kind: row.kind as AiModelKind,
      version: row.version,
      sha256: row.sha256,
      localPath: row.local_path,
      sizeBytes: row.size_bytes,
      installedAt: row.installed_at,
    };
  }

  upsertAiModel(model: InstalledAiModel): InstalledAiModel {
    this.db
      .prepare(`
        INSERT INTO ai_models (
          model_id, kind, version, sha256, local_path, size_bytes, installed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(model_id) DO UPDATE SET
          kind = excluded.kind,
          version = excluded.version,
          sha256 = excluded.sha256,
          local_path = excluded.local_path,
          size_bytes = excluded.size_bytes,
          installed_at = excluded.installed_at
      `)
      .run(
        model.modelId,
        model.kind,
        model.version,
        model.sha256,
        model.localPath,
        model.sizeBytes,
        model.installedAt
      );
    return model;
  }

  deleteAiModel(modelId: string): boolean {
    const existing = this.getInstalledAiModel(modelId);
    if (!existing) return false;
    this.db.prepare('DELETE FROM ai_models WHERE model_id = ?').run(modelId);
    return true;
  }

  upsertGuide(guide: {
    id: string;
    title: string;
    summary: string;
    createdAt: number;
    updatedAt: number;
    stepCount: number;
    redactionCount: number;
    localDir: string;
    thumbnailPath: string | null;
    linkedRecordingId?: string | null;
  }): LocalGuideSummary {
    this.db
      .prepare(`
        INSERT INTO guides (
          id, title, summary, created_at, updated_at,
          step_count, redaction_count, local_dir, thumbnail_path, linked_recording_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          updated_at = excluded.updated_at,
          step_count = excluded.step_count,
          redaction_count = excluded.redaction_count,
          local_dir = excluded.local_dir,
          thumbnail_path = excluded.thumbnail_path,
          linked_recording_id = excluded.linked_recording_id
      `)
      .run(
        guide.id,
        guide.title,
        guide.summary,
        guide.createdAt,
        guide.updatedAt,
        guide.stepCount,
        guide.redactionCount,
        guide.localDir,
        guide.thumbnailPath,
        guide.linkedRecordingId ?? null
      );

    const saved = this.getGuideById(guide.id);
    if (!saved) {
      throw new Error(`Failed to reload saved guide ${guide.id}`);
    }
    return saved;
  }

  getGuideById(id: string): LocalGuideSummary | null {
    const row = this.db
      .prepare(`
        SELECT g.*,
               s.share_id,
               s.storage_tier AS share_tier,
               s.status AS share_status,
               s.share_url,
               s.expires_at AS share_expires_at,
               s.uploaded_at AS share_uploaded_at
        FROM guides g
        LEFT JOIN guide_shares s ON s.guide_id = g.id
        WHERE g.id = ?
      `)
      .get(id) as GuideJoinedRow | undefined;

    return row ? mapGuideRow(row) : null;
  }

  listGuides(search?: string): LocalGuideSummary[] {
    const trimmed = search?.trim();
    const baseSql = `
      SELECT g.*,
             s.share_id,
             s.storage_tier AS share_tier,
             s.status AS share_status,
             s.share_url,
             s.expires_at AS share_expires_at,
             s.uploaded_at AS share_uploaded_at
      FROM guides g
      LEFT JOIN guide_shares s ON s.guide_id = g.id
    `;

    const rows = trimmed
      ? (this.db
          .prepare(
            `${baseSql} WHERE lower(g.title) LIKE ? OR lower(g.summary) LIKE ? ORDER BY g.updated_at DESC`
          )
          .all(`%${trimmed.toLowerCase()}%`, `%${trimmed.toLowerCase()}%`) as unknown as GuideJoinedRow[])
      : (this.db
          .prepare(`${baseSql} ORDER BY g.updated_at DESC`)
          .all() as unknown as GuideJoinedRow[]);

    return rows.map(mapGuideRow);
  }

  deleteGuide(id: string): LocalGuideSummary | null {
    const existing = this.getGuideById(id);
    if (!existing) return null;
    this.db.prepare('DELETE FROM guides WHERE id = ?').run(id);
    return existing;
  }

  upsertGuideShare(
    guideId: string,
    share: GuideShareInfo & { remotePrefix?: string | null }
  ): LocalGuideSummary | null {
    const existing = this.getGuideById(guideId);
    if (!existing) return null;
    this.db
      .prepare(`
        INSERT INTO guide_shares (
          guide_id, share_id, storage_tier, status, share_url, expires_at, uploaded_at, remote_prefix
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guide_id) DO UPDATE SET
          share_id = excluded.share_id,
          storage_tier = excluded.storage_tier,
          status = excluded.status,
          share_url = excluded.share_url,
          expires_at = excluded.expires_at,
          uploaded_at = excluded.uploaded_at,
          remote_prefix = excluded.remote_prefix
      `)
      .run(
        guideId,
        share.shareId,
        share.storageTier,
        share.status,
        share.shareUrl,
        share.expiresAt,
        share.uploadedAt,
        share.remotePrefix ?? null
      );
    return this.getGuideById(guideId);
  }

  deleteGuideShare(guideId: string): LocalGuideSummary | null {
    this.db.prepare('DELETE FROM guide_shares WHERE guide_id = ?').run(guideId);
    return this.getGuideById(guideId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
