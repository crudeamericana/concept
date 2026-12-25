import {
  CreateGuideCommentRequestSchema,
  InitGuideRequestSchema,
} from '@yarn/shared';
import type { Hono } from 'hono';
import { nanoid } from 'nanoid';
import {
  getAffectedRowCount,
  parseExpiryDays,
  readBoundedUploadBody,
  resolvePublicWebBaseUrl,
} from './app.js';
import { authenticateBearerUser, sha256Hex } from './auth.js';
import type { MemoryRateLimiter } from './rateLimit.js';
import type { GuideCommentRow, GuideRow, WorkerEnv } from './types.js';

const GUIDE_ASSET_NAME_RE = /^[a-z0-9._-]{1,64}$/;
const MAX_ASSET_BYTES = 8 * 1024 * 1024; // 8 MB per step screenshot or manifest
const GUIDE_MAX_STEPS = 500; // Matches InitGuideRequestSchema.stepCount max
const MAX_GUIDE_ASSETS_HARD_CAP = GUIDE_MAX_STEPS + 10; // Allows manifest + thumbnails + extras
const MAX_GUIDE_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MB total per guide
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function getMaxAssetsForGuide(stepCount: number): number {
  return Math.min(MAX_GUIDE_ASSETS_HARD_CAP, Math.max(stepCount, 25) * 2 + 10);
}

const ALLOWED_ASSET_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const ALLOWED_IMAGE_EXTS = new Set(['.webp', '.png', '.jpg', '.jpeg']);

function getExt(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

type GuideAuthResult = { ok: true } | { ok: false; status: 401 | 403; error: string };

function authorizeGuideOwner(
  guide: GuideRow,
  deviceHash: string | null,
  authUser: { id: string } | null,
  signInPrompt: string
): GuideAuthResult {
  if (guide.owner_user_id) {
    if (authUser) {
      return authUser.id === guide.owner_user_id
        ? { ok: true }
        : { ok: false, status: 403, error: 'Forbidden' };
    }
    if (!deviceHash || deviceHash === guide.owner_device_hash) {
      return { ok: false, status: 401, error: signInPrompt };
    }
    return { ok: false, status: 403, error: 'Forbidden' };
  }

  if (!deviceHash && !authUser) {
    return {
      ok: false,
      status: 401,
      error: 'Missing X-Yarn-Device-Secret or Authorization header.',
    };
  }
  if (deviceHash && guide.owner_device_hash === deviceHash) {
    return { ok: true };
  }
  return { ok: false, status: 403, error: 'Forbidden' };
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
    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL, apiOrigin);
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
    const authUser = c.req.header('authorization')
      ? await authenticateBearerUser(c.env.DB, c.req.header('authorization'))
      : null;
    if (!deviceHash && !authUser) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret or Authorization header.' }, 401);
    }
    const rateLimitKey = deviceHash ?? `user:${authUser!.id}`;
    if (!limiter.check(`guide-asset-put:dev:${rateLimitKey}`, 120, 60 * 60 * 1000)) {
      return c.json({ error: 'Asset upload rate limit exceeded.' }, 429);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    const authz = authorizeGuideOwner(
      guide,
      deviceHash,
      authUser,
      'Sign in to manage this account-owned guide.'
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    if (guide.status !== 'uploading') {
      return c.json({ error: 'Guide is not open for asset uploads' }, 409);
    }

    const uploadBody = await readBoundedUploadBody(c.req.raw, MAX_ASSET_BYTES);
    if (!uploadBody.ok) {
      return c.json({ error: uploadBody.error }, uploadBody.status);
    }
    const rawBytes = uploadBody.bytes;

    if (name === 'manifest.json') {
      let decoded: string;
      let parsedManifest: unknown;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
        parsedManifest = JSON.parse(decoded);
      } catch {
        return c.json({ error: 'Invalid manifest.json payload' }, 400);
      }
      if (!parsedManifest || typeof parsedManifest !== 'object' || Array.isArray(parsedManifest)) {
        return c.json({ error: 'Invalid manifest.json payload' }, 400);
      }
    }

    const bucket = guide.storage_tier === 'paid' ? c.env.PAID_BUCKET : c.env.FREE_BUCKET;
    const prefix = `${(guide.r2_prefix ?? `guides/${id}`).replace(/\/+$/, '')}/`;
    const key = `${prefix}${name}`;

    // Enforce per-guide asset count and total byte caps (overwriting an existing key does not grow count)
    const maxAssets = getMaxAssetsForGuide(guide.step_count);
    let existingCount = 0;
    let existingTotalBytes = 0;
    let existingKeySize: number | null = null;
    let cursor: string | undefined;
    while (true) {
      const listed = await bucket.list(cursor ? { prefix, cursor } : { prefix });
      for (const obj of listed.objects) {
        existingCount += 1;
        const sz = typeof obj.size === 'number' ? obj.size : 0;
        existingTotalBytes += sz;
        if (obj.key === key) {
          existingKeySize = sz;
        }
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }

    const nextCount = existingKeySize === null ? existingCount + 1 : existingCount;
    const nextTotalBytes = existingTotalBytes - (existingKeySize ?? 0) + rawBytes.byteLength;
    if (nextCount > maxAssets) {
      return c.json({ error: `Guide asset limit exceeded (max ${maxAssets} files).` }, 413);
    }
    if (nextTotalBytes > MAX_GUIDE_TOTAL_BYTES) {
      return c.json({ error: 'Guide total storage limit exceeded (max 128 MB).' }, 413);
    }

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
    const authUser = c.req.header('authorization')
      ? await authenticateBearerUser(c.env.DB, c.req.header('authorization'))
      : null;
    if (!deviceHash && !authUser) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret or Authorization header.' }, 401);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    const authz = authorizeGuideOwner(
      guide,
      deviceHash,
      authUser,
      'Sign in to manage this account-owned guide.'
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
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
      ALLOWED_IMAGE_EXTS.has(getExt(body.thumbnailName))
    ) {
      const thumbKey = `${guide.r2_prefix ?? `guides/${id}`}/${body.thumbnailName}`;
      const thumbObj = await bucket.head(thumbKey);
      if (thumbObj && thumbObj.size > 0) {
        const apiOrigin = new URL(c.req.url).origin;
        thumbnailUrl = `${apiOrigin}/api/v1/guides/${id}/assets/${body.thumbnailName}`;
      }
    }

    const updateRes = await c.env.DB.prepare(
      `UPDATE guides SET status = 'active', thumbnail_url = ? WHERE id = ? AND status = 'uploading'`
    )
      .bind(thumbnailUrl, id)
      .run();
    if (getAffectedRowCount(updateRes) === 0) {
      return c.json({ error: 'Guide is not in uploading state' }, 409);
    }

    const apiOrigin = new URL(c.req.url).origin;
    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL, apiOrigin);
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
  app.on(['GET', 'HEAD'], '/api/v1/guides/:id/assets/:name', async (c) => {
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
    const mime = ALLOWED_ASSET_MIME[getExt(name)] ?? 'application/octet-stream';

    if (c.req.method === 'HEAD') {
      const head = await bucket.head(key);
      if (!head) {
        return c.json({ error: 'Asset not found' }, 404);
      }
      const headers = new Headers({
        'content-type': mime,
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex, nofollow',
        'cache-control': 'public, max-age=300',
      });
      if (typeof head.size === 'number') {
        headers.set('content-length', String(head.size));
      }
      if (head.httpEtag) {
        headers.set('etag', head.httpEtag);
      }
      return new Response(null, { status: 200, headers });
    }

    const obj = await bucket.get(key);
    if (!obj) {
      return c.json({ error: 'Asset not found' }, 404);
    }

    const headers = new Headers({
      'content-type': mime,
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      'cache-control': 'public, max-age=300',
    });
    if (typeof obj.size === 'number') {
      headers.set('content-length', String(obj.size));
    }
    if (obj.httpEtag) {
      headers.set('etag', obj.httpEtag);
    }
    return new Response(obj.body, { status: 200, headers });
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

    let comments: GuideCommentRow[] = [];
    if (status === 'active') {
      const commentsRes = await c.env.DB.prepare(
        `SELECT id, guide_id, step_id, author_name, body, created_at
         FROM guide_comments
         WHERE guide_id = ?
         ORDER BY created_at ASC
         LIMIT 200`
      )
        .bind(id)
        .all<GuideCommentRow>();
      comments = commentsRes.results ?? [];
    }

    c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.json({
      id: guide.id,
      title: guide.title,
      summary: guide.summary,
      stepCount: guide.step_count,
      storageTier: guide.storage_tier,
      manifestUrl: status === 'active' ? guide.manifest_url : null,
      thumbnailUrl: status === 'active' ? guide.thumbnail_url : null,
      linkedVideoId: guide.linked_video_id,
      status,
      expiresAt: guide.expires_at,
      createdAt: guide.created_at,
      comments: comments.map((row) => ({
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
    const authUser = c.req.header('authorization')
      ? await authenticateBearerUser(c.env.DB, c.req.header('authorization'))
      : null;
    if (!deviceHash && !authUser) {
      return c.json({ error: 'Missing X-Yarn-Device-Secret or Authorization header.' }, 401);
    }

    const guide = await c.env.DB.prepare('SELECT * FROM guides WHERE id = ?')
      .bind(id)
      .first<GuideRow>();
    if (!guide || guide.status === 'deleted') {
      return c.json({ error: 'Guide not found' }, 404);
    }
    const authz = authorizeGuideOwner(
      guide,
      deviceHash,
      authUser,
      'Sign in to unpublish this account-owned guide.'
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const delRes = await c.env.DB.prepare(
      `UPDATE guides SET status = 'deleted' WHERE id = ? AND status != 'deleted'`
    )
      .bind(id)
      .run();
    if (getAffectedRowCount(delRes) === 0) {
      return c.json({ error: 'Guide not found' }, 404);
    }

    if (guide.storage_tier !== 'byo') {
      const bucket = guide.storage_tier === 'paid' ? c.env.PAID_BUCKET : c.env.FREE_BUCKET;
      await deleteR2Prefix(bucket, guide.r2_prefix ?? `guides/${id}`, 'guide_r2_delete_failed');
    }

    return c.json({ ok: true, id });
  });
}
