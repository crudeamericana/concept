import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { nanoid } from 'nanoid';
import {
  CreateCommentRequestSchema,
  CreateReactionRequestSchema,
  FREE_DEFAULT_EXPIRY_DAYS,
  FREE_MAX_EXPIRY_DAYS,
  FREE_MIN_EXPIRY_DAYS,
  InitVideoRequestSchema,
  RegisterByoRequestSchema,
  type AllowedReaction,
  type PublicVideoPayload,
} from '@freeloom/shared';
import type { CommentRow, ReactionRow, VideoRow, WorkerEnv } from './types.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseExpiryDays(raw?: string): number {
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= FREE_MIN_EXPIRY_DAYS && parsed <= FREE_MAX_EXPIRY_DAYS) {
    return Math.round(parsed);
  }
  return FREE_DEFAULT_EXPIRY_DAYS;
}

function getDeviceHash(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!/^[a-f0-9]{32,128}$/i.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function createApp() {
  const app = new Hono<{ Bindings: WorkerEnv }>();

  app.use('/api/*', cors());

  app.get('/health', (c) => {
    return c.json({ ok: true, service: 'freeloom-api' });
  });

  app.post('/api/v1/videos/init', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = InitVideoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    if (data.storageTier === 'paid') {
      // Paid subscription auth & Stripe validation wired in Phase 5
      return c.json({ error: 'Paid hosting requires an authenticated paid subscription' }, 401);
    }

    const now = Date.now();
    const expiryDays = parseExpiryDays(c.env.FREE_EXPIRY_DAYS);
    const expiresAt = now + expiryDays * MS_PER_DAY;
    const videoId = data.existingVideoId ?? nanoid(10);
    const randomToken = nanoid(12);
    const objectKey = `v/${videoId}/${randomToken}.mp4`;

    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    const mediaBase = (c.env.FREE_MEDIA_BASE_URL ?? 'https://free-media.freeloom.example').replace(/\/$/, '');
    const mediaUrl = `${mediaBase}/${objectKey}`;
    const thumbnailUrl = `${mediaBase}/v/${videoId}/${randomToken}.jpg`;
    const transcriptUrl = data.hasTranscript ? `${mediaBase}/v/${videoId}/${randomToken}.json` : null;

    if (data.existingVideoId) {
      const existing = await c.env.DB.prepare(
        'SELECT id, owner_device_hash FROM videos WHERE id = ?'
      )
        .bind(data.existingVideoId)
        .first<{ id: string; owner_device_hash: string }>();

      if (!existing || existing.owner_device_hash !== deviceHash) {
        return c.json({ error: 'Cannot restore video not owned by this device' }, 403);
      }

      await c.env.DB.prepare(
        `UPDATE videos
         SET title = ?, duration_ms = ?, width = ?, height = ?, size_bytes = ?,
             storage_tier = ?, media_url = ?, thumbnail_url = ?, r2_object_key = ?,
             transcript_url = ?, status = 'uploading', expires_at = ?
         WHERE id = ?`
      )
        .bind(
          data.title,
          data.durationMs,
          data.width,
          data.height,
          data.sizeBytes,
          data.storageTier,
          mediaUrl,
          thumbnailUrl,
          objectKey,
          transcriptUrl,
          expiresAt,
          videoId
        )
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO videos (
          id, owner_user_id, owner_device_hash, title, duration_ms, width, height, size_bytes,
          storage_tier, media_url, thumbnail_url, r2_object_key, transcript_url, status, expires_at, created_at
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?)`
      )
        .bind(
          videoId,
          deviceHash,
          data.title,
          data.durationMs,
          data.width,
          data.height,
          data.sizeBytes,
          data.storageTier,
          mediaUrl,
          thumbnailUrl,
          objectKey,
          transcriptUrl,
          expiresAt,
          now
        )
        .run();
    }

    return c.json(
      {
        id: videoId,
        shareUrl: `${webBase}/${videoId}`,
        status: 'uploading',
        expiresAt,
        objectKey,
        mediaUrl,
        thumbnailUrl,
        transcriptUrl,
      },
      201
    );
  });

  app.post('/api/v1/videos/register-byo', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = RegisterByoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    const now = Date.now();
    const videoId = data.existingVideoId ?? nanoid(10);
    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');

    await c.env.DB.prepare(
      `INSERT INTO videos (
        id, owner_user_id, owner_device_hash, title, duration_ms, width, height, size_bytes,
        storage_tier, media_url, thumbnail_url, r2_object_key, transcript_url, status, expires_at, created_at
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'byo', ?, ?, NULL, ?, 'active', NULL, ?)`
    )
      .bind(
        videoId,
        deviceHash,
        data.title,
        data.durationMs,
        data.width,
        data.height,
        data.sizeBytes,
        data.mediaUrl,
        data.thumbnailUrl ?? null,
        data.transcriptUrl ?? null,
        now
      )
      .run();

    return c.json(
      {
        id: videoId,
        shareUrl: `${webBase}/${videoId}`,
        status: 'active',
        storageTier: 'byo',
        expiresAt: null,
      },
      201
    );
  });

  app.get('/api/v1/videos/:id', async (c) => {
    c.header('X-Robots-Tag', 'noindex, nofollow');
    const id = c.req.param('id');

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();

    if (!row || row.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }

    const now = Date.now();
    const effectiveStatus =
      row.status === 'active' && row.expires_at !== null && row.expires_at <= now
        ? 'expired'
        : row.status;

    const commentsRes = await c.env.DB.prepare(
      'SELECT * FROM comments WHERE video_id = ? ORDER BY created_at ASC LIMIT 200'
    )
      .bind(id)
      .all<CommentRow>();

    const reactionsRes = await c.env.DB.prepare(
      'SELECT * FROM reactions WHERE video_id = ? ORDER BY timestamp_ms ASC LIMIT 500'
    )
      .bind(id)
      .all<ReactionRow>();

    const payload: PublicVideoPayload = {
      id: row.id,
      title: row.title,
      durationMs: row.duration_ms,
      width: row.width,
      height: row.height,
      sizeBytes: row.size_bytes,
      storageTier: row.storage_tier,
      mediaUrl: effectiveStatus === 'active' ? row.media_url : null,
      thumbnailUrl: effectiveStatus === 'expired' ? null : row.thumbnail_url,
      transcriptUrl: effectiveStatus === 'active' ? row.transcript_url : null,
      status: effectiveStatus,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      comments: (commentsRes.results ?? []).map((cm) => ({
        id: cm.id,
        videoId: cm.video_id,
        parentId: cm.parent_id,
        authorName: cm.author_name,
        timestampMs: cm.timestamp_ms,
        body: cm.body,
        createdAt: cm.created_at,
      })),
      reactions: (reactionsRes.results ?? []).map((rx) => ({
        id: rx.id,
        videoId: rx.video_id,
        emoji: rx.emoji as AllowedReaction,
        timestampMs: rx.timestamp_ms,
        createdAt: rx.created_at,
      })),
    };

    return c.json(payload);
  });

  app.post('/api/v1/videos/:id/comments', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateCommentRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const video = await c.env.DB.prepare('SELECT id, status FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string; status: string }>();

    if (!video || video.status === 'deleted' || video.status === 'expired') {
      return c.json({ error: 'Video unavailable for comments' }, 404);
    }

    const commentId = nanoid(12);
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO comments (id, video_id, parent_id, author_name, timestamp_ms, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        commentId,
        id,
        parsed.data.parentId ?? null,
        parsed.data.authorName,
        parsed.data.timestampMs ?? null,
        parsed.data.body,
        now
      )
      .run();

    return c.json(
      {
        id: commentId,
        videoId: id,
        parentId: parsed.data.parentId ?? null,
        authorName: parsed.data.authorName,
        timestampMs: parsed.data.timestampMs ?? null,
        body: parsed.data.body,
        createdAt: now,
      },
      201
    );
  });

  app.post('/api/v1/videos/:id/reactions', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateReactionRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const video = await c.env.DB.prepare('SELECT id, status FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string; status: string }>();

    if (!video || video.status === 'deleted' || video.status === 'expired') {
      return c.json({ error: 'Video unavailable for reactions' }, 404);
    }

    const reactionId = nanoid(12);
    const now = Date.now();
    const viewerFingerprint = c.req.header('cf-connecting-ip') ?? 'anonymous';

    await c.env.DB.prepare(
      `INSERT INTO reactions (id, video_id, emoji, timestamp_ms, viewer_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reactionId, id, parsed.data.emoji, parsed.data.timestampMs, viewerFingerprint, now)
      .run();

    return c.json(
      {
        id: reactionId,
        videoId: id,
        emoji: parsed.data.emoji,
        timestampMs: parsed.data.timestampMs,
        createdAt: now,
      },
      201
    );
  });

  return app;
}
