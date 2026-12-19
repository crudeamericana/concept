import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { nanoid } from 'nanoid';
import {
  CompleteVideoRequestSchema,
  CreateCommentRequestSchema,
  CreateReactionRequestSchema,
  CreateReportRequestSchema,
  FREE_DEFAULT_EXPIRY_DAYS,
  FREE_MAX_EXPIRY_DAYS,
  FREE_MIN_EXPIRY_DAYS,
  InitVideoRequestSchema,
  RegisterByoRequestSchema,
  TIER_LIMITS,
  type AllowedReaction,
  type InitVideoResponse,
  type PublicVideoPayload,
  type UploadTarget,
} from '@freeloom/shared';
import {
  createR2PresignedPutUrl,
  signWorkerUploadToken,
  verifyWorkerUploadToken,
} from './r2Presign.js';
import { MemoryRateLimiter } from './rateLimit.js';
import type { CommentRow, ReactionRow, VideoRow, WorkerEnv } from './types.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEV_UPLOAD_SECRET_FALLBACK = 'freeloom-dev-upload-secret-change-in-prod';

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

function getClientIp(reqHeader: (name: string) => string | undefined): string {
  return (
    reqHeader('cf-connecting-ip') ??
    reqHeader('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local-dev'
  );
}

function getDerivedCompanionKey(videoObjectKey: string, kind: 'video' | 'thumbnail' | 'transcript'): string {
  if (kind === 'video') return videoObjectKey;
  if (kind === 'thumbnail') return videoObjectKey.replace(/\.mp4$/, '.jpg');
  return videoObjectKey.replace(/\.mp4$/, '.json');
}

function getBucketForTier(env: WorkerEnv, tier: 'free' | 'paid'): R2Bucket {
  return tier === 'paid' ? env.PAID_BUCKET : env.FREE_BUCKET;
}

async function buildUploadTarget(params: {
  env: WorkerEnv;
  requestOrigin: string;
  videoId: string;
  tier: 'free' | 'paid';
  objectKey: string;
  kind: 'video' | 'thumbnail' | 'transcript';
  contentType: string;
}): Promise<UploadTarget> {
  const { env, requestOrigin, videoId, tier, objectKey, kind, contentType } = params;
  const bucketName =
    tier === 'paid'
      ? (env.PAID_BUCKET_NAME ?? 'freeloom-paid')
      : (env.FREE_BUCKET_NAME ?? 'freeloom-free');

  if (env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) {
    const presigned = await createR2PresignedPutUrl({
      accountId: env.R2_ACCOUNT_ID,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucketName,
      objectKey,
      contentType,
      expiresInSeconds: 1800,
    });
    return {
      url: presigned,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
    };
  }

  // Local wrangler dev / Worker-proxied R2 upload fallback using short-lived HMAC token
  const secret = env.UPLOAD_SIGNING_SECRET ?? DEV_UPLOAD_SECRET_FALLBACK;
  const token = await signWorkerUploadToken(secret, videoId, kind, Date.now() + 30 * 60 * 1000);
  return {
    url: `${requestOrigin.replace(/\/$/, '')}/api/v1/uploads/${videoId}/${kind}`,
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'x-upload-token': token,
    },
  };
}

export function createApp() {
  const app = new Hono<{ Bindings: WorkerEnv }>();
  const limiter = new MemoryRateLimiter();

  app.use('/api/*', cors());

  app.get('/health', (c) => {
    return c.json({ ok: true, service: 'freeloom-api' });
  });

  app.post('/api/v1/videos/init', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`init:${ip}:${deviceHash}`, 20, 60 * 60 * 1000)) {
      return c.json({ error: 'Upload rate limit exceeded. Try again later.' }, 429);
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
    const thumbKey = getDerivedCompanionKey(objectKey, 'thumbnail');
    const transcriptKey = getDerivedCompanionKey(objectKey, 'transcript');

    const requestOrigin = new URL(c.req.url).origin;
    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    const mediaBase = (
      c.env.FREE_MEDIA_BASE_URL ?? `${requestOrigin}/api/v1/media/free`
    ).replace(/\/$/, '');

    const mediaUrl = `${mediaBase}/${objectKey}`;
    const thumbnailUrl = `${mediaBase}/${thumbKey}`;
    const transcriptUrl = data.hasTranscript ? `${mediaBase}/${transcriptKey}` : null;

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

    const [videoTarget, thumbnailTarget, transcriptTarget] = await Promise.all([
      buildUploadTarget({
        env: c.env,
        requestOrigin,
        videoId,
        tier: data.storageTier,
        objectKey,
        kind: 'video',
        contentType: 'video/mp4',
      }),
      buildUploadTarget({
        env: c.env,
        requestOrigin,
        videoId,
        tier: data.storageTier,
        objectKey: thumbKey,
        kind: 'thumbnail',
        contentType: 'image/jpeg',
      }),
      data.hasTranscript
        ? buildUploadTarget({
            env: c.env,
            requestOrigin,
            videoId,
            tier: data.storageTier,
            objectKey: transcriptKey,
            kind: 'transcript',
            contentType: 'application/json',
          })
        : Promise.resolve(null),
    ]);

    const response: InitVideoResponse = {
      id: videoId,
      shareUrl: `${webBase}/${videoId}`,
      status: 'uploading',
      expiresAt,
      objectKey,
      mediaUrl,
      thumbnailUrl,
      transcriptUrl,
      uploadTargets: {
        video: videoTarget,
        thumbnail: thumbnailTarget,
        transcript: transcriptTarget,
      },
    };

    return c.json(response, 201);
  });

  // HMAC-authenticated direct Worker-to-R2 upload endpoint (local wrangler dev & fallback)
  app.put('/api/v1/uploads/:id/:kind', async (c) => {
    const id = c.req.param('id');
    const kind = c.req.param('kind');
    if (kind !== 'video' && kind !== 'thumbnail' && kind !== 'transcript') {
      return c.json({ error: 'Invalid upload kind' }, 400);
    }

    const secret = c.env.UPLOAD_SIGNING_SECRET ?? DEV_UPLOAD_SECRET_FALLBACK;
    const tokenOk = await verifyWorkerUploadToken(secret, id, kind, c.req.header('x-upload-token'));
    if (!tokenOk) {
      return c.json({ error: 'Invalid or expired upload token' }, 401);
    }

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();
    if (!row || !row.r2_object_key || (row.storage_tier !== 'free' && row.storage_tier !== 'paid')) {
      return c.json({ error: 'Upload session not found' }, 404);
    }

    const payload = await c.req.arrayBuffer();
    const maxBytes =
      kind === 'video'
        ? TIER_LIMITS[row.storage_tier].maxFileSizeBytes
        : kind === 'thumbnail'
          ? 2 * 1024 * 1024
          : 5 * 1024 * 1024;
    if (payload.byteLength === 0 || payload.byteLength > maxBytes) {
      return c.json({ error: 'Uploaded object size out of bounds' }, 413);
    }

    const bucket = getBucketForTier(c.env, row.storage_tier);
    const key = getDerivedCompanionKey(row.r2_object_key, kind);
    const contentType =
      kind === 'video' ? 'video/mp4' : kind === 'thumbnail' ? 'image/jpeg' : 'application/json';

    await bucket.put(key, payload, { httpMetadata: { contentType } });
    return c.json({ ok: true, key, sizeBytes: payload.byteLength });
  });

  app.post('/api/v1/videos/:id/complete', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = CompleteVideoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();
    if (!row || row.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }
    if (row.owner_device_hash !== deviceHash) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    if (row.storage_tier === 'byo' || !row.r2_object_key) {
      return c.json({ error: 'BYO videos do not use hosted R2 completion' }, 400);
    }

    const bucket = getBucketForTier(c.env, row.storage_tier);
    const head = await bucket.head(row.r2_object_key);
    if (!head) {
      return c.json({ error: 'Uploaded video object not found in R2' }, 400);
    }

    const tierMaxBytes = TIER_LIMITS[row.storage_tier].maxFileSizeBytes;
    if (head.size > tierMaxBytes) {
      // Immediately purge oversized object from R2 to enforce hard cost caps
      await bucket.delete(row.r2_object_key);
      await c.env.DB.prepare("UPDATE videos SET status = 'deleted' WHERE id = ?").bind(id).run();
      return c.json(
        {
          error: `Uploaded file (${head.size} bytes) exceeds ${row.storage_tier} tier limit (${tierMaxBytes} bytes) and was purged.`,
        },
        413
      );
    }

    const thumbUrl = parsed.data.hasThumbnail ? row.thumbnail_url : null;
    const transcriptUrl = parsed.data.hasTranscript ? row.transcript_url : null;

    await c.env.DB.prepare(
      `UPDATE videos
       SET status = 'active', size_bytes = ?, thumbnail_url = ?, transcript_url = ?
       WHERE id = ?`
    )
      .bind(head.size, thumbUrl, transcriptUrl, id)
      .run();

    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    return c.json({
      id,
      status: 'active',
      sizeBytes: head.size,
      shareUrl: `${webBase}/${id}`,
      mediaUrl: row.media_url,
      thumbnailUrl: thumbUrl,
      transcriptUrl,
      expiresAt: row.expires_at,
    });
  });

  app.delete('/api/v1/videos/:id', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const id = c.req.param('id');
    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();

    if (!row || row.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }
    if (row.owner_device_hash !== deviceHash) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    if ((row.storage_tier === 'free' || row.storage_tier === 'paid') && row.r2_object_key) {
      const bucket = getBucketForTier(c.env, row.storage_tier);
      const keys = [
        row.r2_object_key,
        getDerivedCompanionKey(row.r2_object_key, 'thumbnail'),
        getDerivedCompanionKey(row.r2_object_key, 'transcript'),
      ];
      await Promise.all(keys.map((k) => bucket.delete(k).catch(() => undefined)));
    }

    await c.env.DB.prepare("UPDATE videos SET status = 'deleted' WHERE id = ?").bind(id).run();
    return c.json({ ok: true, id, status: 'deleted' });
  });

  // Dev/fallback streaming route for R2 objects when custom media domain is not configured
  app.get('/api/v1/media/:tier/*', async (c) => {
    const tier = c.req.param('tier');
    if (tier !== 'free' && tier !== 'paid') {
      return c.json({ error: 'Invalid media tier' }, 400);
    }
    const prefix = `/api/v1/media/${tier}/`;
    const pathname = new URL(c.req.url).pathname;
    const objectKey = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
    if (!objectKey || objectKey.includes('..')) {
      return c.json({ error: 'Invalid object key' }, 400);
    }

    const bucket = getBucketForTier(c.env, tier);
    const obj = await bucket.get(objectKey);
    if (!obj) {
      return c.json({ error: 'Media object not found' }, 404);
    }

    const headers = new Headers();
    headers.set('Content-Type', obj.httpMetadata?.contentType ?? 'application/octet-stream');
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    return new Response(obj.body, { status: 200, headers });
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
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`comment:${ip}`, 30, 10 * 60 * 1000)) {
      return c.json({ error: 'Too many comments. Please wait a moment.' }, 429);
    }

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

  app.delete('/api/v1/videos/:id/comments/:commentId', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const id = c.req.param('id');
    const commentId = c.req.param('commentId');

    const video = await c.env.DB.prepare('SELECT id, owner_device_hash FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string; owner_device_hash: string }>();
    if (!video) return c.json({ error: 'Video not found' }, 404);
    if (video.owner_device_hash !== deviceHash) return c.json({ error: 'Forbidden' }, 403);

    await c.env.DB.prepare('DELETE FROM comments WHERE id = ? AND video_id = ?')
      .bind(commentId, id)
      .run();

    return c.json({ ok: true, id: commentId });
  });

  app.post('/api/v1/videos/:id/reactions', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`reaction:${ip}`, 60, 5 * 60 * 1000)) {
      return c.json({ error: 'Too many reactions. Please slow down.' }, 429);
    }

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

    await c.env.DB.prepare(
      `INSERT INTO reactions (id, video_id, emoji, timestamp_ms, viewer_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reactionId, id, parsed.data.emoji, parsed.data.timestampMs, ip, now)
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

  app.post('/api/v1/videos/:id/report', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`report:${ip}`, 10, 60 * 60 * 1000)) {
      return c.json({ error: 'Report rate limit exceeded.' }, 429);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateReportRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const video = await c.env.DB.prepare('SELECT id FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    if (!video) {
      return c.json({ error: 'Video not found' }, 404);
    }

    const reportId = nanoid(12);
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO reports (id, video_id, reason, details, reporter_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reportId, id, parsed.data.reason, parsed.data.details ?? null, ip, now)
      .run();

    return c.json({ ok: true, id: reportId }, 201);
  });

  return app;
}
