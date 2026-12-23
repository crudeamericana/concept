import {
  CreateGuideCommentRequestSchema,
  InitGuideRequestSchema,
} from '@yarn/shared';
import type { Hono } from 'hono';
import { nanoid } from 'nanoid';
import { parseExpiryDays, readBoundedUploadBody } from './app.js';
import { authenticateBearerUser, sha256Hex } from './auth.js';
import type { MemoryRateLimiter } from './rateLimit.js';
import type { GuideCommentRow, GuideRow, WorkerEnv } from './types.js';

const GUIDE_ASSET_NAME_RE = /^[a-z0-9._-]{1,64}$/;
const MAX_ASSET_BYTES = 8 * 1024 * 1024; // 8 MB per step screenshot or manifest
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const ALLOWED_ASSET_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function getExt(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function getClientIp(getHeader: (name: string) => string | undefined): string {
  return (
    getHeader('cf-connecting-ip') ||
    getHeader('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

async function resolveDeviceHash(
  getHeader: (name: string) => string | undefined
): Promise<string | null> {
  const raw = getHeader('x-yarn-device-secret')?.trim();
  if (!raw || raw.length < 8) return null;
  return sha256Hex(raw);
}

export async function deleteR2Prefix(
  bucket: R2Bucket,
  rawPrefix: string,
  logEvent = 'r2_delete_failed'
): Promise<void> {
  const prefix = `${rawPrefix.replace(/\/+$/, '')}/`;
  let cursor: string | undefined;
  while (true) {
    const listed = await bucket.list(cursor ? { prefix, cursor } : { prefix });
    if (listed.objects.length > 0) {
      await Promise.all(
        listed.objects.map((o) =>
          bucket.delete(o.key).catch((err) => {
            console.error(JSON.stringify({ event: logEvent, key: o.key, err: String(err) }));
          })
        )
      );
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
}

export function registerGuideRoutes(
  app: Hono<{ Bindings: WorkerEnv }>,
  limiter: MemoryRateLimiter
): void {
  // Initialize a hosted guide share (returns share URL + asset upload base URL)
  app.post('/api/v1/guides/init', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`guide-init:ip:${ip}`, 20, 60 * 60 * 1000)) {
      return c.json({ error: 'Guide upload rate limit exceeded.' }, 429);
    }

    const deviceHash = await resolveDeviceHash((h) => c.req.header(h));
    if (!deviceHash) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret header.' }, 401);
    }
    if (!limiter.check(`guide-init:dev:${deviceHash}`, 20, 60 * 60 * 1000)) {
      return c.json({ error: 'Guide upload rate limit exceeded.' }, 429);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = InitGuideRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const authUser =
      parsed.data.storageTier === 'paid' || c.req.header('authorization')
        ? await authenticateBearerUser(c.env.DB, c.req.header('authorization'))
        : null;

    if (parsed.data.storageTier === 'paid') {
      if (!authUser) {
        return c.json({ error: 'Sign in to use Paid Hosting for guides.' }, 401);
      }
      if (authUser.plan !== 'paid') {
        return c.json(
          { error: 'An active Paid Hosting subscription is required for permanent guides.' },
          402
        );
      }
    }

    const id = nanoid(10);
    const now = Date.now();
    const expiryDays = parseExpiryDays(c.env.FREE_EXPIRY_DAYS);
    const expiresAt = parsed.data.storageTier === 'free' ? now + expiryDays * MS_PER_DAY : null;
    const r2Prefix = `guides/${id}`;
    const apiOrigin = new URL(c.req.url).origin;
    const webBase = (c.env.PUBLIC_WEB_BASE_URL || apiOrigin).replace(/\/+$/, '');
    const manifestUrl = `${apiOrigin}/api/v1/guides/${id}/assets/manifest.json`;

    await c.env.DB.prepare(
      `INSERT INTO guides (
        id, owner_user_id, owner_device_hash, title, summary, step_count,
        storage_tier, manifest_url, thumbnail_url, r2_prefix, linked_video_id,
        status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        authUser?.id ?? null,
        deviceHash,
        parsed.data.title,
        parsed.data.summary ?? '',
        parsed.data.stepCount,
        parsed.data.storageTier,
        manifestUrl,
        null,
        r2Prefix,
        parsed.data.linkedVideoId ?? null,
        'uploading',
        expiresAt,
        now
      )
      .run();

    return c.json(
      {
        id,
        shareUrl: `${webBase}/g/${id}`,
        manifestUrl,
        uploadBaseUrl: `${apiOrigin}/api/v1/guides/${id}/assets`,
        expiresAt,
      },
      201
    );
  });

  // Upload a redacted step screenshot or manifest.json to R2
  app.put('/api/v1/guides/:id/assets/:name', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`guide-asset-put:ip:${ip}`, 120, 60 * 60 * 1000)) {
      return c.json({ error: 'Asset upload rate limit exceeded.' }, 429);
    }

    const id = c.req.param('id');
    const name = c.req.param('name');
    if (!GUIDE_ASSET_NAME_RE.test(name) || name.includes('..')) {
      return c.json({ error: 'Invalid asset filename' }, 400);
    }

    const mime = ALLOWED_ASSET_MIME[getExt(name)];
    if (!mime) {
      return c.json({ error: 'Unsupported asset type' }, 415);
    }

    const deviceHash = await resolveDeviceHash((h) => c.req.header(h));
    if (!deviceHash) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret header.' }, 401);
    }
    if (!limiter.check(`guide-asset-put:dev:${deviceHash}`, 120, 60 * 60 * 1000)) {
      return c.json({ error: 'Asset upload rate limit exceeded.' }, 429);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    if (guide.owner_device_hash !== deviceHash) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    if (guide.status !== 'uploading') {
      return c.json({ error: 'Guide is not open for asset uploads' }, 409);
    }

    const uploadBody = await readBoundedUploadBody(c.req.raw, MAX_ASSET_BYTES);
    if (!uploadBody.ok) {
      return c.json({ error: uploadBody.error }, uploadBody.status);
    }
    const rawBytes = uploadBody.bytes;

    const bucket = guide.storage_tier === 'paid' ? c.env.PAID_BUCKET : c.env.FREE_BUCKET;
    const key = `${guide.r2_prefix ?? `guides/${id}`}/${name}`;
    await bucket.put(key, rawBytes, {
      httpMetadata: { contentType: mime },
    });

    const apiOrigin = new URL(c.req.url).origin;
    const url = `${apiOrigin}/api/v1/guides/${id}/assets/${name}`;
    return c.json({ ok: true, name, url, sizeBytes: rawBytes.byteLength });
  });

  // Finalize guide share once manifest.json is uploaded
  app.post('/api/v1/guides/:id/complete', async (c) => {
    const id = c.req.param('id');
    const deviceHash = await resolveDeviceHash((h) => c.req.header(h));
    if (!deviceHash) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret header.' }, 401);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    if (guide.owner_device_hash !== deviceHash) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    if (guide.status !== 'uploading') {
      return c.json({ error: 'Guide is not in uploading state' }, 409);
    }

    const bucket = guide.storage_tier === 'paid' ? c.env.PAID_BUCKET : c.env.FREE_BUCKET;
    const manifestKey = `${guide.r2_prefix ?? `guides/${id}`}/manifest.json`;
    const manifestObj = await bucket.head(manifestKey);
    if (!manifestObj) {
      return c.json({ error: 'manifest.json must be uploaded before completing share' }, 400);
    }

    const rawBody = await c.req.json().catch(() => null);
    const body =
      rawBody && typeof rawBody === 'object' ? (rawBody as { thumbnailName?: unknown }) : {};
    let thumbnailUrl: string | null = guide.thumbnail_url;
    if (
      typeof body.thumbnailName === 'string' &&
      GUIDE_ASSET_NAME_RE.test(body.thumbnailName) &&
      !body.thumbnailName.includes('..') &&
      Boolean(ALLOWED_ASSET_MIME[getExt(body.thumbnailName)])
    ) {
      const apiOrigin = new URL(c.req.url).origin;
      thumbnailUrl = `${apiOrigin}/api/v1/guides/${id}/assets/${body.thumbnailName}`;
    }

    await c.env.DB.prepare(
      `UPDATE guides SET status = 'active', thumbnail_url = ? WHERE id = ?`
    )
      .bind(thumbnailUrl, id)
      .run();

    const apiOrigin = new URL(c.req.url).origin;
    const webBase = (c.env.PUBLIC_WEB_BASE_URL || apiOrigin).replace(/\/+$/, '');
    return c.json({
      ok: true,
      id,
      status: 'active',
      shareUrl: `${webBase}/g/${id}`,
      manifestUrl: guide.manifest_url,
      thumbnailUrl,
      expiresAt: guide.expires_at,
    });
  });

  // Serve public redacted guide asset (manifest.json or step images)
  app.get('/api/v1/guides/:id/assets/:name', async (c) => {
    const id = c.req.param('id');
    const name = c.req.param('name');
    if (!GUIDE_ASSET_NAME_RE.test(name) || name.includes('..')) {
      return c.json({ error: 'Invalid asset filename' }, 400);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    if (guide.status === 'expired' || (guide.expires_at !== null && guide.expires_at <= Date.now())) {
      return c.json({ error: 'Guide expired' }, 410);
    }
    if (guide.status !== 'active') {
      return c.json({ error: 'Guide not found' }, 404);
    }

    const bucket = guide.storage_tier === 'paid' ? c.env.PAID_BUCKET : c.env.FREE_BUCKET;
    const key = `${guide.r2_prefix ?? `guides/${id}`}/${name}`;
    const obj = await bucket.get(key);
    if (!obj) {
      return c.json({ error: 'Asset not found' }, 404);
    }

    const mime = ALLOWED_ASSET_MIME[getExt(name)] ?? 'application/octet-stream';
    return new Response(obj.body, {
      status: 200,
      headers: {
        'content-type': mime,
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex, nofollow',
        'cache-control': 'public, max-age=300',
      },
    });
  });

  // Public guide metadata + comments
  app.get('/api/v1/guides/:id', async (c) => {
    const id = c.req.param('id');
    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }

    const expired = guide.expires_at !== null && guide.expires_at <= Date.now();
    const status = expired ? 'expired' : guide.status;

    const commentsRes = await c.env.DB.prepare(
      `SELECT id, guide_id, step_id, author_name, body, created_at
       FROM guide_comments
       WHERE guide_id = ?
       ORDER BY created_at ASC
       LIMIT 200`
    )
      .bind(id)
      .all<GuideCommentRow>();

    c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.json({
      id: guide.id,
      title: guide.title,
      summary: guide.summary,
      stepCount: guide.step_count,
      storageTier: guide.storage_tier,
      manifestUrl: status === 'active' ? guide.manifest_url : null,
      thumbnailUrl: guide.thumbnail_url,
      linkedVideoId: guide.linked_video_id,
      status,
      expiresAt: guide.expires_at,
      createdAt: guide.created_at,
      comments: (commentsRes.results ?? []).map((row) => ({
        id: row.id,
        guideId: row.guide_id,
        stepId: row.step_id,
        authorName: row.author_name,
        body: row.body,
        createdAt: row.created_at,
      })),
    });
  });

  // Step-anchored or guide-level public comment
  app.post('/api/v1/guides/:id/comments', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`guide-comment:${ip}`, 30, 60 * 1000)) {
      return c.json({ error: 'Too many comments. Please wait a moment.' }, 429);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateGuideCommentRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const guide = await c.env.DB.prepare('SELECT id, status, expires_at FROM guides WHERE id = ?')
      .bind(id)
      .first<{ id: string; status: string; expires_at: number | null }>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    if (guide.status === 'expired' || (guide.expires_at !== null && guide.expires_at <= Date.now())) {
      return c.json({ error: 'Cannot comment on an expired guide.' }, 410);
    }
    if (guide.status !== 'active') {
      return c.json({ error: 'Guide not found' }, 404);
    }

    const commentId = nanoid(12);
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO guide_comments (id, guide_id, step_id, author_name, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        commentId,
        id,
        parsed.data.stepId ?? null,
        parsed.data.authorName,
        parsed.data.body,
        now
      )
      .run();

    return c.json(
      {
        id: commentId,
        guideId: id,
        stepId: parsed.data.stepId ?? null,
        authorName: parsed.data.authorName,
        body: parsed.data.body,
        createdAt: now,
      },
      201
    );
  });

  // Delete / unpublish hosted guide
  app.delete('/api/v1/guides/:id', async (c) => {
    const id = c.req.param('id');
    const deviceHash = await resolveDeviceHash((h) => c.req.header(h));
    if (!deviceHash) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret header.' }, 401);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    if (guide.owner_device_hash !== deviceHash) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    if (guide.storage_tier !== 'byo') {
      const bucket = guide.storage_tier === 'paid' ? c.env.PAID_BUCKET : c.env.FREE_BUCKET;
      await deleteR2Prefix(bucket, guide.r2_prefix ?? `guides/${id}`, 'guide_r2_delete_failed');
    }

    await c.env.DB.prepare(`UPDATE guides SET status = 'deleted' WHERE id = ?`).bind(id).run();
    return c.json({ ok: true, id });
  });
}
